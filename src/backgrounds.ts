// Page backgrounds: templates (lines, grids, dots) and background files
// (images or an imported PDF).
//
// What is known comes from the Boox Note Optimizer's notes on the exported
// .note format (https://github.com/nrontsis/boox-note-optimizer, MIT):
//   - template/json/<pageId>.template_json: {"layoutType", "properties":
//     {"resourceAttr": {"resName": "template/<name>"}, "spacing", "shaderRect"}}
//   - note_info field 13: {"useDocBKGround", "docBKGround": {"type", "resId"},
//     "pageBKGroundMap": {<pageId>: {"type", "resId"}}}, resId → resource/pb/<resId>#<ts>
// Where these live inside .ksync, and how imported PDFs are stored there, is
// NOT documented. This module therefore searches: the notebook's database
// record, every file under document/<id>/, and resource files anywhere in
// .ksync. `boox2pdf inspect` prints what it finds so the guesses can be fixed.
import { promises as fs } from "node:fs";
import path from "node:path";
import { walk } from "./fs-files";
import { protobuf } from "../vendor/boox-notes-sync/handwriting";

export interface Template { name: string; spacing: number; rect?: { left: number; top: number; right: number; bottom: number } }
export type BackgroundFile =
  | { kind: "pdf"; file: string; page: number }
  | { kind: "png" | "jpg"; file: string };
export interface PageBackground { template?: Template; svg?: string; file?: BackgroundFile }

export interface NotebookBackgrounds {
  pages: Map<string, PageBackground>;
  notes: string[];       // what was found, for --verbose and inspect
  signature: string;     // changes when any background input changes
}

const latin1 = new TextDecoder("latin1");
export const magic = (b: Uint8Array): "pdf" | "png" | "jpg" | "zip" | "sqlite" | null => {
  if (b.length >= 4 && b[0] === 0x25 && b[1] === 0x50 && b[2] === 0x44 && b[3] === 0x46) return "pdf";
  if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4) return "zip";
  if (b.length >= 16 && latin1.decode(b.subarray(0, 15)) === "SQLite format 3") return "sqlite";
  return null;
};

async function head(file: string, bytes = 16): Promise<Uint8Array> {
  const h = await fs.open(file, "r");
  try { const buf = new Uint8Array(bytes); const { bytesRead } = await h.read(buf, 0, bytes, 0); return buf.subarray(0, bytesRead); }
  finally { await h.close(); }
}

// JSON objects embedded anywhere in text (protobuf strings, JSON fields) that
// contain the needle. Balanced-brace scan, then JSON.parse.
export function embeddedJson(text: string, needle: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = []; const seen = new Set<number>();
  // For each occurrence, the outermost enclosing {...} that is valid JSON.
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    let best: { start: number; value: Record<string, unknown> } | null = null, misses = 0;
    for (let start = text.lastIndexOf("{", at); start >= 0 && at - start < 20000 && misses < 8; start = start > 0 ? text.lastIndexOf("{", start - 1) : -1) {
      let depth = 0, inStr = false, end = -1;
      for (let i = start; i < text.length && i - start < 200000; i++) {
        const c = text[i];
        if (inStr) { if (c === "\\") i++; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true; else if (c === "{") depth++; else if (c === "}") { if (--depth === 0) { end = i; break; } }
      }
      if (end < at) { misses++; continue; } // closes before the needle: not enclosing
      try { const v = JSON.parse(text.slice(start, end + 1)); if (v && typeof v === "object" && !Array.isArray(v)) { best = { start, value: v }; misses = 0; continue; } } catch { /* not JSON */ }
      misses++;
    }
    if (best && !seen.has(best.start)) { seen.add(best.start); out.push(best.value); }
  }
  return out;
}

// Every string value inside a decoded database record, recursively.
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) v.forEach(x => strings(x, out));
  else if (v && typeof v === "object") Object.values(v).forEach(x => strings(x, out));
  return out;
}

// Index of resource-like files in .ksync and an optional folder of PDFs,
// keyed by file name and by the part before the first "#" or ".".
export class FileIndex {
  private byKey = new Map<string, string[]>();
  static async build(ksync: string, extra: string[]): Promise<FileIndex> {
    const idx = new FileIndex();
    for (const top of await fs.readdir(ksync).catch(() => [] as string[])) {
      if (top === "point" || top === "couch") continue; // strokes and databases: never backgrounds
      for (const rel of await walk(path.join(ksync, top))) {
        if (/\/(point|shape|stash)\//.test(`/${rel}`)) continue;
        idx.add(path.join(ksync, top, rel));
      }
    }
    for (const dir of extra) for (const rel of await walk(dir)) idx.add(path.join(dir, rel));
    return idx;
  }
  private add(file: string) {
    const base = path.basename(file);
    for (const key of new Set([base, base.toLowerCase(), base.split("#")[0], base.split(".")[0]])) {
      if (!key) continue;
      const list = this.byKey.get(key) ?? []; list.push(file); this.byKey.set(key, list);
    }
  }
  find(key: string): string[] { return this.byKey.get(key) ?? this.byKey.get(key.toLowerCase()) ?? []; }
}

const asTemplate = (v: Record<string, unknown>): Template | undefined => {
  const props = (v.properties ?? v) as Record<string, unknown>;
  const res = (props.resourceAttr as Record<string, unknown> | undefined)?.resName ?? props.resName;
  if (typeof res !== "string") return undefined;
  const rect = props.shaderRect as Template["rect"] | undefined;
  return { name: res.replace(/^.*\//, ""), spacing: Number(props.spacing) || 0, rect: rect && [rect.left, rect.top, rect.right, rect.bottom].every(Number.isFinite) ? rect : undefined };
};

// Firmware 4.x: document/<id>/virtual/page/pb/* hold one entry per notebook
// page (field 1 = page id), rewritten whenever the page's background
// changes; the newest entry (field 3 = modified) wins. Field 9 is the kind
// ("geo_layout" = template, "pdf" = page of a PDF), field 10 its path, field
// 11 JSON with the PDF pageIndex, field 5 = 1 marks a removed page.
export interface LayoutEntry { pageId: string; modified: number; order: number; removed: boolean; kind: string; path: string; pdfPage: number }
export async function readPageLayout(ksync: string, notebookId: string): Promise<Map<string, LayoutEntry>> {
  const dir = path.join(ksync, "document", notebookId, "virtual", "page", "pb");
  const out = new Map<string, LayoutEntry>();
  const utf8 = new TextDecoder();
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    let fields: ReturnType<typeof protobuf>;
    try { fields = protobuf(new Uint8Array(await fs.readFile(path.join(dir, name)))); } catch { continue; }
    for (const [f, w, v] of fields) {
      if (f !== 1 || w !== 2 || !(v instanceof Uint8Array)) continue;
      const e: LayoutEntry = { pageId: "", modified: 0, order: 0, removed: false, kind: "", path: "", pdfPage: 0 };
      try {
        for (const [sf, sw, sv] of protobuf(v)) {
          const str = sv instanceof Uint8Array ? utf8.decode(sv) : "";
          if (sf === 1) e.pageId = str;
          else if (sf === 3 && typeof sv === "number") e.modified = sv;
          else if (sf === 4 && sw === 5 && sv instanceof Uint8Array) e.order = new DataView(sv.buffer, sv.byteOffset, 4).getFloat32(0, true);
          else if (sf === 5 && typeof sv === "number") e.removed = sv === 1;
          else if (sf === 9) e.kind = str;
          else if (sf === 10) e.path = str;
          else if (sf === 11) { try { e.pdfPage = Number(JSON.parse(str).pageIndex) || 0; } catch { /* keep 0 */ } }
        }
      } catch { continue; }
      if (e.pageId && (!out.has(e.pageId) || e.modified >= out.get(e.pageId)!.modified)) out.set(e.pageId, e);
    }
  }
  return out;
}

// A template JSON → the SVG artwork it uses, or a named built-in pattern.
async function templateFromJson(file: string, docDir: string, index: FileIndex): Promise<{ svg?: string; template?: Template; note: string }> {
  let v: Record<string, unknown>;
  try { v = JSON.parse(await fs.readFile(file, "utf8")); } catch { return { note: `template file ${path.basename(file)} missing or unreadable` }; }
  const props = (v.properties ?? {}) as Record<string, any>;
  const res = props.resourceAttr ?? {};
  const rel: string | undefined = props.imageAttr?.relativePath;
  const asset: string = res.assetsResName || "", name: string = res.resName || "";
  if (!rel && !asset && !name) return { note: "blank template" };
  const candidates = [rel && path.join(docDir, rel), asset && path.join(docDir, "note", "templateRes", `${asset}.svg`), asset && index.find(`${asset}.svg`)[0], name && index.find(`${name}.svg`)[0]].filter(Boolean) as string[];
  for (const c of candidates) if (await fs.access(c).then(() => true, () => false)) return { svg: c, note: `template ${asset || name} → ${path.basename(c)}` };
  const spacing = Number(v.spacing ?? props.spacing) || 0;
  return { template: { name: name || asset, spacing: spacing > 20 ? spacing : 0 }, note: `template ${name || asset}: SVG not found, using a built-in pattern` };
}

export async function findBackgrounds(opts: {
  ksync: string; notebookId: string; pageIds: string[]; record: Record<string, unknown> | undefined; index: FileIndex;
}): Promise<NotebookBackgrounds> {
  const { ksync, notebookId, pageIds, record, index } = opts;
  const layout = await readPageLayout(ksync, notebookId);
  if (layout.size) return fromLayout(ksync, notebookId, pageIds, layout, index);
  const notes: string[] = []; const pages = new Map<string, PageBackground>();
  const sigParts: string[] = [];
  const docDir = path.join(ksync, "document", notebookId);
  const files = (await walk(docDir)).filter(f => !/(^|\/)(shape|stash)\//.test(f));
  const texts = new Map<string, string>();
  for (const rel of files) {
    const abs = path.join(docDir, rel); const st = await fs.stat(abs);
    sigParts.push(`${rel}:${st.size}:${st.mtimeMs}`);
    if (st.size < 2_000_000) texts.set(rel, latin1.decode(await fs.readFile(abs)));
  }
  const recordText = record ? JSON.stringify(record) : "";
  sigParts.push(recordText);

  // 1. Templates, per page.
  for (const [rel, text] of texts) {
    const m = /template\/json\/([^/]+?)\.template_json$/.exec(rel);
    if (!m) continue;
    for (const v of embeddedJson(text, "resName")) {
      const t = asTemplate(v);
      if (t) { pages.set(m[1], { ...pages.get(m[1]), template: t }); notes.push(`template ${t.name} (spacing ${t.spacing}) on page ${m[1]}`); break; }
    }
  }
  // A template named in the database record applies to pages without their own.
  for (const s of strings(record)) {
    for (const v of embeddedJson(s, "resName")) {
      const t = asTemplate(v); if (!t) continue;
      for (const p of pageIds) if (!pages.get(p)?.template) pages.set(p, { ...pages.get(p), template: t });
      notes.push(`notebook template ${t.name} (spacing ${t.spacing}) from database record`);
    }
  }

  // 2. Background files referenced by resId (docBKGround / pageBKGroundMap).
  const configs: Record<string, unknown>[] = [];
  for (const text of [...texts.values(), recordText, ...strings(record)]) {
    configs.push(...embeddedJson(text, "docBKGround"), ...embeddedJson(text, "pageBKGroundMap"));
  }
  const resolveRes = async (resId: string): Promise<{ file: string; type: string } | null> => {
    const cands = [...files.filter(f => path.basename(f).startsWith(resId)).map(f => path.join(docDir, f)), ...index.find(resId)];
    for (const file of cands) { const t = magic(await head(file)); if (t === "pdf" || t === "png" || t === "jpg") return { file, type: t }; }
    if (cands.length) notes.push(`resource ${resId} found (${cands.map(c => path.relative(ksync, c)).join(", ")}) but it is not a PDF, PNG or JPEG`);
    return null;
  };
  let docFile: { file: string; type: string } | null = null;
  for (const c of configs) {
    const doc = c.docBKGround as { resId?: string } | undefined;
    if (doc?.resId && c.useDocBKGround !== false && !docFile) { docFile = await resolveRes(doc.resId); notes.push(`notebook background resource ${doc.resId}: ${docFile ? path.relative(ksync, docFile.file) : "file not found"}`); }
    const map = c.pageBKGroundMap as Record<string, { resId?: string }> | undefined;
    for (const [pid, v] of Object.entries(map ?? {})) {
      if (!v?.resId) continue;
      const f = await resolveRes(v.resId);
      notes.push(`page ${pid} background resource ${v.resId}: ${f ? path.relative(ksync, f.file) : "file not found"}`);
      if (f) pages.set(pid, { ...pages.get(pid), file: toFile(f, 0) });
    }
  }

  // 3. Imported PDF referenced by path or file name (record strings, page files).
  if (!docFile) {
    const named = new Set<string>();
    for (const s of [...strings(record), ...texts.values()]) for (const m of s.matchAll(/[\p{L}\p{N}_\- .,()[\]&+']{1,200}\.pdf\b/giu)) named.add(m[0].trim());
    for (const name of named) {
      for (const file of index.find(path.basename(name))) {
        if (magic(await head(file)) === "pdf") { docFile = { file, type: "pdf" }; break; }
      }
      notes.push(`PDF named in notebook data: "${name}" → ${docFile ? path.relative(ksync, docFile.file) : "not found (copy it into a --pdf-dir folder)"}`);
      if (docFile) break;
    }
  }
  // 4. Any PDF stored inside the notebook's own folder.
  if (!docFile) {
    for (const rel of files) {
      const abs = path.join(docDir, rel);
      if (magic(await head(abs)) === "pdf") { docFile = { file: abs, type: "pdf" }; notes.push(`PDF inside notebook folder: ${rel}`); break; }
    }
  }

  if (docFile) {
    sigParts.push(docFile.file);
    const st = await fs.stat(docFile.file); sigParts.push(`${st.size}:${st.mtimeMs}`);
    // Which PDF page sits under each notebook page: an explicit index in the
    // page's own data if there is one, else notebook page order.
    pageIds.forEach((pid, i) => {
      if (pages.get(pid)?.file) return;
      let pdfPage = i;
      for (const [rel, text] of texts) {
        if (!rel.includes(pid)) continue;
        const m = /"(?:pageIndex|docPageIndex|pdfPageIndex|page_index|pageNum|documentPageIndex)"\s*:\s*(\d+)/.exec(text);
        if (m) { pdfPage = Number(m[1]); break; }
      }
      pages.set(pid, { ...pages.get(pid), file: toFile(docFile!, pdfPage) });
    });
  }
  return { pages, notes, signature: hash(sigParts.join("|")) };
}

async function fromLayout(ksync: string, notebookId: string, pageIds: string[], layout: Map<string, LayoutEntry>, index: FileIndex): Promise<NotebookBackgrounds> {
  const docDir = path.join(ksync, "document", notebookId);
  const pages = new Map<string, PageBackground>(); const notes: string[] = []; const sig: string[] = [];
  const resolve = (p: string) => p.startsWith("document/") ? path.join(ksync, p) : path.join(docDir, p);
  const templates = new Map<string, Awaited<ReturnType<typeof templateFromJson>>>();
  for (const pid of pageIds) {
    const e = layout.get(pid);
    if (!e) { notes.push(`page ${pid}: no layout entry`); continue; }
    sig.push(`${pid}:${e.modified}`);
    if (e.kind === "pdf") {
      const file = resolve(e.path);
      if (await fs.access(file).then(() => true, () => false)) {
        const st = await fs.stat(file); sig.push(`${file}:${st.size}:${st.mtimeMs}`);
        pages.set(pid, { file: { kind: "pdf", file, page: e.pdfPage } });
        notes.push(`page ${pid}: PDF ${path.basename(file)} page ${e.pdfPage + 1}`);
      } else notes.push(`page ${pid}: PDF ${e.path} not in the copy`);
    } else if (e.kind === "geo_layout") {
      const file = resolve(e.path);
      let t = templates.get(file);
      if (!t) { t = await templateFromJson(file, docDir, index); templates.set(file, t); }
      if (t.svg) { const st = await fs.stat(t.svg); sig.push(`${t.svg}:${st.size}:${st.mtimeMs}`); }
      pages.set(pid, { svg: t.svg, template: t.template });
      notes.push(`page ${pid}: ${t.note}`);
    } else notes.push(`page ${pid}: background kind "${e.kind}" not supported yet`);
  }
  return { pages, notes, signature: hash(sig.join("|")) };
}

const toFile = (f: { file: string; type: string }, page: number): BackgroundFile =>
  f.type === "pdf" ? { kind: "pdf", file: f.file, page } : { kind: f.type as "png" | "jpg", file: f.file };

function hash(s: string): string {
  let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
}

// Template drawing in y-down page units. Names are matched loosely; unknown
// templates are reported and skipped.
export function templateOps(t: Template, width: number, height: number): { ops: string; known: boolean } {
  const r = t.rect ?? { left: 0, top: 0, right: width, bottom: height };
  const s = t.spacing > 4 ? t.spacing : 68;
  const name = t.name.toLowerCase();
  const n = (v: number) => String(Math.round(v * 100) / 100);
  const gray = "0.72 0.72 0.72";
  let body = "";
  const hLines = () => { for (let y = r.top + s; y < r.bottom - 0.5; y += s) body += `${n(r.left)} ${n(y)} m ${n(r.right)} ${n(y)} l `; };
  const vLines = () => { for (let x = r.left + s; x < r.right - 0.5; x += s) body += `${n(x)} ${n(r.top)} m ${n(x)} ${n(r.bottom)} l `; };
  if (/point|dot/.test(name)) {
    for (let y = r.top + s; y < r.bottom - 0.5; y += s) for (let x = r.left + s; x < r.right - 0.5; x += s) body += `${n(x)} ${n(y)} m ${n(x)} ${n(y)} l `;
    return { ops: `q ${gray} RG 3 w 1 J ${body}S Q\n`, known: true };
  }
  if (/grid|square|cross|mesh/.test(name)) { hLines(); vLines(); return { ops: `q ${gray} RG 1 w ${body}S Q\n`, known: true }; }
  if (/line|ruled|horizontal/.test(name)) { hLines(); return { ops: `q ${gray} RG 1 w ${body}S Q\n`, known: true }; }
  if (/blank|empty|none/.test(name)) return { ops: "", known: true };
  return { ops: "", known: false };
}
