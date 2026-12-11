#!/usr/bin/env node
// boox2pdf: render BOOX notebooks from a copied .ksync folder to vector PDFs.
import { promises as fs } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { FileIndex, findBackgrounds } from "./backgrounds";
import { inspect } from "./inspect";
import { renderNotebook } from "./render";
import { openKsync, resolveKsync } from "./source";
import { pull } from "./pull";

const RENDERER_VERSION = 3; // bump when output changes, to re-render everything once
const STATE_FILE = ".boox2pdf-state.json";

const USAGE = `boox2pdf – BOOX notebooks to vector PDFs, from a copy of the tablet's .ksync folder

Usage:
  boox2pdf <ksync-folder> <output-folder> [options]
  boox2pdf pull <local-ksync-folder> [--remote /sdcard/.ksync]
  boox2pdf inspect <ksync-folder> [--only TEXT] [--report FILE]

Options:
  --only TEXT        only notebooks whose title contains TEXT (case-insensitive)
  --force            re-render everything, even unchanged notebooks
  --pdf-dir DIR      folder with original PDFs, to find imported-PDF backgrounds (repeatable)
  --no-backgrounds   skip templates and background files
  --no-memos         skip calendar memos
  --simplify PTS     drop points closer than PTS to the line (default 0.15, 0 = keep all)
  --verbose          print background findings and per-notebook details
  -h, --help         this help

"pull" copies only new or changed files from the tablet over adb (USB debugging on):
  boox2pdf pull ~/boox-copy/.ksync && boox2pdf ~/boox-copy/.ksync ~/Documents/Boox\ PDFs`;

interface State { version: number; items: Record<string, { sig: string; path: string }> }

async function main() {
  const { values: o, positionals: args } = parseArgs({
    allowPositionals: true,
    options: {
      only: { type: "string" }, force: { type: "boolean" }, "pdf-dir": { type: "string", multiple: true },
      "no-backgrounds": { type: "boolean" }, "no-memos": { type: "boolean" }, simplify: { type: "string" },
      verbose: { type: "boolean" }, report: { type: "string" }, remote: { type: "string" }, help: { type: "boolean", short: "h" },
    },
  });
  if (o.help || !args.length) { console.log(USAGE); return; }
  const verbose = !!o.verbose;
  const log = (m: string) => { if (verbose) console.log(`  ${m}`); };

  if (args[0] === "pull") {
    if (!args[1]) throw new Error("pull needs a local folder to copy .ksync into.");
    console.log("Copying changed files from the Boox…");
    const r = await pull({ remote: o.remote ?? "/sdcard/.ksync", local: args[1], adb: process.env.ADB, log: m => console.log(`  ${m}`) });
    console.log(`Copied ${r.changed} of ${r.total} files${r.removed ? `, removed ${r.removed}` : ""} in ${r.seconds.toFixed(1)} s.`);
    return;
  }
  if (args[0] === "inspect") {
    if (!args[1]) throw new Error("inspect needs the .ksync folder.");
    const root = resolveKsync(args[1]);
    const report = await inspect(await openKsync(root, log), o.only);
    if (o.report) { await fs.writeFile(o.report, report); console.log(`Report written to ${o.report}`); }
    else process.stdout.write(report);
    return;
  }
  if (args.length < 2) throw new Error("Give the .ksync folder and an output folder. See --help.");
  const root = resolveKsync(args[0]);
  const out = path.resolve(args[1]);
  const simplify = o.simplify === undefined ? 0.15 : Number(o.simplify);
  if (!Number.isFinite(simplify) || simplify < 0) throw new Error("--simplify must be a number ≥ 0.");
  const pdfDirs = (o["pdf-dir"] ?? []).map(d => path.resolve(d));

  const t0 = performance.now();
  console.log(`Reading ${root}…`);
  const src = await openKsync(root, log);
  const { manifest } = src;
  const index = o["no-backgrounds"] ? null : await FileIndex.build(root, pdfDirs);
  await fs.mkdir(out, { recursive: true });
  const statePath = path.join(out, STATE_FILE);
  let state: State = { version: RENDERER_VERSION, items: {} };
  try { const s = JSON.parse(await fs.readFile(statePath, "utf8")); if (s?.version === RENDERER_VERSION) state = s; } catch { /* first run */ }
  const optionSig = JSON.stringify({ simplify, bg: !o["no-backgrounds"], pdfDirs });

  // Folder paths from the Notes app's folder tree.
  const folders = new Map((manifest.folders ?? []).map(f => [f.id, f]));
  const folderPath = (id: string | null | undefined): string[] => {
    const parts: string[] = []; const seen = new Set<string>();
    for (let f = id ? folders.get(id) : undefined; f && !seen.has(f.id); f = f.parentId ? folders.get(f.parentId) : undefined) { seen.add(f.id); parts.unshift(safe(f.title)); }
    return parts;
  };
  const jobs: { id: string; kind: "note" | "calendar"; title: string; rel: string; sig: string; pageIds: string[]; modified: number | null;
    composite?: boolean; pageSizes?: Map<string, [number, number]> }[] = [];
  const used = new Set<string>();
  const unique = (rel: string, id: string) => {
    let r = rel; if (used.has(r.toLowerCase())) r = rel.replace(/\.pdf$/, ` ${id.slice(0, 8)}.pdf`);
    used.add(r.toLowerCase()); return r;
  };
  const only = o.only?.toLowerCase();
  for (const nb of manifest.notebooks) {
    if (only && !nb.title.toLowerCase().includes(only)) continue;
    const p = notebookPages(src.records.get(nb.id));
    const pageIds = p?.pageIds ?? nb.images.map(r => r.split("/").pop()!);
    jobs.push({ id: nb.id, kind: "note", title: nb.title, pageIds, composite: p?.composite, pageSizes: p?.sizes,
      rel: unique(path.join(...folderPath(nb.folderId), `${safe(nb.title)}.pdf`), nb.id), sig: `${nb.sig}|${nb.title}|${pageIds.join(",")}`, modified: nb.modified ?? nb.updatedAt });
  }
  if (!o["no-memos"] && !only) for (const m of manifest.memos) {
    const name = m.date ?? m.id;
    jobs.push({ id: m.id, kind: "calendar", title: `Memo ${name}`, pageIds: m.images.map(r => r.split("/").pop()!),
      rel: unique(path.join("Calendar memos", `${safe(name)}.pdf`), m.id), sig: m.sig ?? "", modified: m.modified ?? null });
  }
  console.log(`Found ${manifest.notebooks.length} notebooks and ${manifest.memos.length} calendar memos.`);

  let written = 0, skipped = 0, failed = 0;
  for (const job of jobs) {
    const t = performance.now();
    try {
      const bgs = index && job.kind === "note"
        ? await findBackgrounds({ ksync: root, notebookId: job.id, pageIds: job.pageIds, record: src.records.get(job.id), index })
        : undefined;
      for (const note of bgs?.notes ?? []) log(`${job.title}: ${note}`);
      const sig = `${job.sig}|${bgs?.signature ?? ""}|${optionSig}`;
      const prev = state.items[job.id];
      const target = path.join(out, job.rel);
      if (!o.force && prev?.sig === sig && prev.path === job.rel && await exists(target)) { skipped++; continue; }
      const warn = (m: string) => console.warn(`  ! ${job.title}: ${m}`);
      const r = await renderNotebook({ title: job.title, kind: job.kind, pageIds: job.pageIds, objects: src.objectsOf(job.kind, job.id),
        get: src.get, backgrounds: bgs, pen: { simplify }, warn, composite: job.composite, pageSizes: job.pageSizes });
      await fs.mkdir(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp-${process.pid}`;
      await fs.writeFile(tmp, r.bytes); await fs.rename(tmp, target);
      if (job.modified) { const d = new Date(job.modified); await fs.utimes(target, d, d).catch(() => {}); }
      // A renamed or moved notebook: remove the PDF this tool wrote before.
      if (prev && prev.path !== job.rel) await fs.rm(path.join(out, prev.path), { force: true });
      state.items[job.id] = { sig, path: job.rel };
      written++;
      console.log(`✓ ${job.rel}  (${r.pages} pages, ${r.strokes.toLocaleString()} strokes, ${kb(r.bytes.length)}, ${((performance.now() - t) / 1000).toFixed(2)} s)`);
    } catch (e) {
      failed++;
      console.error(`✗ ${job.rel}: ${e instanceof Error ? e.message : String(e)}`);
      if (verbose && e instanceof Error && e.stack) console.error(e.stack);
    }
    await fs.writeFile(statePath, JSON.stringify(state, null, 1)); // keep progress if interrupted
  }
  console.log(`Done in ${((performance.now() - t0) / 1000).toFixed(1)} s: ${written} written, ${skipped} unchanged${failed ? `, ${failed} failed` : ""}.`);
  if (failed) process.exitCode = 1;
}

// Firmware 4.x records list every page in order (pageNameList), including
// pages without ink, plus removed pages and per-page sizes. The decoder's
// own page list keeps only pages with ink, so use the record when it has this.
function notebookPages(rec: Record<string, any> | undefined): { pageIds: string[]; sizes: Map<string, [number, number]>; composite: boolean } | null {
  const list: unknown = rec?.pageNameList?.pageNameList;
  if (!rec?.notePageInfo || !Array.isArray(list) || !list.length) return null;
  const removed = new Set<string>(rec.removePageList?.pageNameList ?? []);
  const info = rec.notePageInfo.pageInfoMap ?? {};
  const sizes = new Map<string, [number, number]>();
  for (const [id, v] of Object.entries<any>(info)) if (v?.width > 0 && v?.height > 0) sizes.set(id, [v.width, v.height]);
  return { pageIds: list.filter((p): p is string => typeof p === "string" && !removed.has(p)), sizes, composite: rec.activeScene === 4 };
}

const safe = (s: string) => (s.replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_").replace(/^\.+/, "_").trim() || "Untitled").slice(0, 150);
const exists = (p: string) => fs.access(p).then(() => true, () => false);
const kb = (n: number) => n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`;

main().catch(e => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); });
