// `boox2pdf inspect`: a text report of how notebooks are stored in .ksync,
// to work out templates and imported-PDF backgrounds on a new firmware.
// It lists structure and metadata only; stroke coordinates are not included.
import { promises as fs } from "node:fs";
import path from "node:path";
import { walk } from "./fs-files";
import { magic } from "./backgrounds";
import type { Opened } from "./source";

const latin1 = new TextDecoder("latin1");
const clip = (s: string, n = 400) => s.length > n ? `${s.slice(0, n)}… (${s.length} chars)` : s;

function short(v: unknown, depth = 0): unknown {
  if (typeof v === "string") return clip(v, 600);
  if (v instanceof Uint8Array) return `<binary ${v.length} bytes>`;
  if (Array.isArray(v)) return depth > 4 ? `[${v.length} items]` : v.slice(0, 20).map(x => short(x, depth + 1));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, depth > 4 ? "…" : short(x, depth + 1)]));
  return v;
}

// Readable runs inside a binary file (protobuf strings, embedded JSON).
function readable(b: Uint8Array): string[] {
  return (latin1.decode(b).match(/[\x20-\x7e]{6,}/g) ?? []).map(s => clip(s));
}

export async function inspect(src: Opened, only?: string): Promise<string> {
  const lines: string[] = [];
  const out = (s = "") => lines.push(s);
  const { root, manifest } = src;
  out(`boox2pdf inspect report`);
  out(`ksync: ${root}`);
  out(`account: ${manifest.account.uid}`);
  out(`notebooks: ${manifest.notebooks.length}, memos: ${manifest.memos.length}, folders: ${manifest.folders?.length ?? 0}`);
  out();
  out(`== Top-level folders ==`);
  for (const top of (await fs.readdir(root)).sort()) {
    const files = await walk(path.join(root, top));
    const kinds = new Map<string, number>();
    for (const f of files.slice(0, 5000)) {
      const ext = /#points$/.test(f) ? "#points" : path.extname(f) || "(none)";
      kinds.set(ext, (kinds.get(ext) ?? 0) + 1);
    }
    out(`${top}/  ${files.length} files  ${[...kinds].map(([k, n]) => `${k}:${n}`).join(" ")}`);
  }
  out(`couch/: ${(await fs.readdir(path.join(root, "couch"))).join(", ")}`);
  // Anything outside document/ and point/ that looks like a stored file.
  out();
  out(`== PDFs and images anywhere outside point/ and couch/ (first 50) ==`);
  let shown = 0;
  for (const top of await fs.readdir(root)) {
    if (top === "point" || top === "couch") continue;
    for (const rel of await walk(path.join(root, top))) {
      if (shown >= 50) break;
      const abs = path.join(root, top, rel);
      const h = await fs.open(abs, "r"); const b = new Uint8Array(16); await h.read(b, 0, 16, 0); await h.close();
      const m = magic(b);
      if (m === "pdf" || m === "png" || m === "jpg") { out(`${m}  ${top}/${rel}  ${(await fs.stat(abs)).size} bytes`); shown++; }
    }
  }
  if (!shown) out(`(none found)`);

  const needle = only?.toLowerCase();
  const notebooks = manifest.notebooks.filter(n => !needle || n.title.toLowerCase().includes(needle)).slice(0, needle ? 50 : 10);
  for (const nb of notebooks) {
    out(); out(`==================== Notebook "${nb.title}" ====================`);
    out(`id: ${nb.id}  pages: ${nb.pages}  folder: ${nb.folderId ?? "(root)"}  updated: ${nb.updatedAt ? new Date(nb.updatedAt).toISOString() : "?"}`);
    out(`page ids in order: ${nb.images.map(r => r.split("/").pop()).join(", ")}`);
    out(`-- database record --`);
    out(JSON.stringify(short(src.records.get(nb.id) ?? null), null, 1));
    const docDir = path.join(root, "document", nb.id);
    out(`-- files under document/${nb.id}/ --`);
    const files = await walk(docDir);
    for (const rel of files.sort()) {
      const abs = path.join(docDir, rel); const b = await fs.readFile(abs);
      out(`${rel}  ${b.length} bytes${magic(b) ? `  [${magic(b)}]` : ""}`);
      if (/shape\//.test(rel) || magic(b)) continue; // stroke metadata zips / embedded files: listed only
      for (const s of readable(b).slice(0, 30)) out(`    ${s}`);
    }
    out(`-- files under point/${nb.id}/ (listed only) --`);
    for (const rel of (await walk(path.join(root, "point", nb.id))).sort().slice(0, 40)) out(rel);
  }
  if (!needle && manifest.notebooks.length > 10) { out(); out(`(${manifest.notebooks.length - 10} more notebooks not shown; use --only TITLE to pick specific ones)`); }
  return lines.join("\n") + "\n";
}
