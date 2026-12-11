import { unzipSync } from "fflate";
import { PDFDocument, type PDFImage } from "pdf-lib";
import type { CloudObject } from "./manifest";
import type { Manifest } from "./types";

export interface Point { x: number; y: number; pressure: number; tiltX?: number; tiltY?: number } // boox2pdf: tilt added
export interface Stroke { id: string; points: Point[] }
export interface Style { color: number; thickness: number; pen: number; matrix?: number[]; reference: boolean; modified: number; status: number }
export interface Page { width: number; height: number; scale: number; strokes: Stroke[]; styles: Map<string, Style> }
const decode = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\0.*$/, "").trim();
export class EmptyPageError extends Error { readonly emptyPage = true; constructor() { super("This page contains no ink."); } }
export function parsePoints(buffer: ArrayBuffer): Stroke[] {
  const b = new Uint8Array(buffer); const view = new DataView(buffer);
  if (b.length < 80) throw new Error(`Truncated BOOX stroke file: ${b.length} bytes, expected at least 80.`);
  const index = view.getUint32(b.length - 4);
  if (index < 76 || index > b.length - 4 || (b.length - 4 - index) % 44) throw new Error(`BOOX stroke file has an invalid index offset (${index} in a ${b.length}-byte file).`);
  const strokes: Stroke[] = [];
  for (let i = index; i + 44 <= b.length - 4; i += 44) {
    const id = decode(b.subarray(i, i + 36)); let off = view.getUint32(i + 36); let size = view.getUint32(i + 40);
    if (off < 76 || off + size > index) throw new Error(`BOOX stroke ${id || "(unnamed)"} points outside its file (offset ${off}, ${size} bytes).`);
    if (size % 16 === 4 && view.getUint32(off) === 0) { off += 4; size -= 4; }
    if (size % 16) throw new Error(`Truncated BOOX stroke ${id || "(unnamed)"}: ${size} bytes is not a whole number of points.`);
    const points: Point[] = [];
    for (let p = off; p < off + size; p += 16) {
      const x = view.getFloat32(p), y = view.getFloat32(p + 4);
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`BOOX stroke ${id || "(unnamed)"} has a non-numeric point coordinate.`);
      points.push({ x, y, pressure: view.getUint16(p + 10), tiltX: b[p + 8], tiltY: b[p + 9] }); // boox2pdf: keep tilt for calligraphy pens
    }
    if (points.length) strokes.push({ id, points });
  }
  return strokes;
}
export function protobuf(b: Uint8Array): [number, number, number | Uint8Array][] {
  let i = 0;
  const varint = () => {
    const start = i; let value = 0, shift = 0;
    for (let n = 0; n < 10 && i < b.length; n++) {
      const c = b[i++]; value += (c & 127) * 2 ** shift;
      if (!(c & 128)) return value; shift += 7;
    }
    throw new Error(`Malformed BOOX protobuf data: unterminated integer at byte ${start}.`);
  };
  const out: [number, number, number | Uint8Array][] = [];
  while (i < b.length) {
    const tag = varint(), field = Math.floor(tag / 8), wire = tag % 8;
    if (!field) throw new Error(`Malformed BOOX protobuf data: field number 0 before byte ${i}.`);
    let value: number | Uint8Array;
    if (wire === 0) value = varint();
    else {
      const length = wire === 2 ? varint() : wire === 5 ? 4 : wire === 1 ? 8 : -1;
      if (length < 0 || i + length > b.length) throw new Error(`Malformed BOOX protobuf data: field ${field} (wire type ${wire}) runs past the end of the data.`);
      value = b.slice(i, i + length); i += length;
    }
    out.push([field, wire, value]);
  }
  return out;
}
const json = (b: number | Uint8Array): Record<string, unknown> | null => {
  try {
    const value: unknown = b instanceof Uint8Array ? JSON.parse(decode(b)) : null;
    return value ? Object(value) as Record<string, unknown> : null;
  } catch { return null; }
};
export function parseShapes(buffer: ArrayBuffer): Map<string, Style> {
  const files = unzipSync(new Uint8Array(buffer)); const out = new Map<string, Style>();
  for (const [name, data] of Object.entries(files)) {
    if (name.endsWith("/")) continue;
    for (const [f, w, v] of protobuf(data)) {
      if (f !== 1 || w !== 2 || !(v instanceof Uint8Array)) continue;
      let id = ""; const s: Style = { color: 0xff000000, thickness: 1, pen: 0, reference: false, modified: 0, status: 0 };
      for (const [field, wire, value] of protobuf(v)) {
        if (field === 1 && value instanceof Uint8Array) id = decode(value);
        if (field === 3 && typeof value === "number") s.modified = value;
        if (field === 4 && typeof value === "number") s.color = value;
        if (field === 5 && wire === 5 && value instanceof Uint8Array) s.thickness = new DataView(value.buffer, value.byteOffset, value.byteLength).getFloat32(0, true);
        if (field === 8) { const m = json(value)?.values; if (Array.isArray(m) && m.length === 9 && m.every((n: unknown): n is number => Number.isFinite(n))) s.matrix = m; }
        if (field === 12 && typeof value === "number") s.pen = value;
        if (field === 15 && typeof value === "number") s.status = value;
        if (field === 25) s.reference = !!json(value)?.shapeReferenceBean;
      }
      if (!Number.isFinite(s.thickness) || s.thickness < 0) throw new Error(`BOOX pen style for stroke ${id || "(unnamed)"} has an invalid thickness (${s.thickness}).`);
      if (id) out.set(id, s);
    }
  }
  return out;
}
export function parseBounds(buffer: ArrayBuffer): [number, number] {
  for (const [f, w, v] of protobuf(new Uint8Array(buffer))) {
    if (f === 7 && w === 2) { const d = json(v); if (d) {
      const width = Number(d.right) - Number(d.left || 0), height = Number(d.bottom) - Number(d.top || 0);
      if (width > 0 && height > 0 && Number.isFinite(width + height)) return [width, height];
    } }
  }
  return [1860, 2480];
}
export function tileRects(buffer: ArrayBuffer): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const [f, w, v] of protobuf(new Uint8Array(buffer))) {
    if (f !== 1 || w !== 2 || !(v instanceof Uint8Array)) continue;
    let id = ""; let rect: number[] | undefined;
    for (const [sf, , sv] of protobuf(v)) {
      if (sf === 1 && sv instanceof Uint8Array) id = decode(sv);
      if (sf === 6) { const d = json(sv); if (d) rect = [d.left || 0, d.top || 0, d.right || 0, d.bottom || 0].map(Number); }
    }
    if (id && rect?.every(Number.isFinite)) out.set(id, rect);
  }
  return out;
}
export function strokeWidth(pen: number, thickness: number, pressure: number): number {
  const p = Math.max(0, Math.min(pressure, 4095)) / 4095;
  if (pen === 5) return Math.max(0.5, thickness * 1.37 * p ** 0.59);
  if (pen === 21) return thickness * 2.35 * p ** 0.43;
  return thickness;
}
const layer = (key: string) => key.split(/\/(?:point|shape)\//)[1]?.split("#")[0] ?? "";
const timestamp = (key: string) => Number(key.split("#").pop()?.split(".")[0]) || 0;
// Overlap network latency, but bound buffered data and preserve revision order.
// Drain each batch before failing so other file tasks cannot update a failed page.
async function* downloadFiles(keys: string[], get: (key: string) => Promise<ArrayBuffer>) {
  for (let i = 0; i < keys.length; i += 4) {
    const results = await Promise.allSettled(keys.slice(i, i + 4).map(async key => ({ key, data: await get(key) })));
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      yield result.value;
    }
  }
}
export async function preparePage(objects: CloudObject[], kind: string, page: string, get: (key: string) => Promise<ArrayBuffer>): Promise<Page> {
  const pointKeys = objects.map(o => o.key).filter(k => k.includes("/point/") && k.endsWith("#points"));
  const shapeKeys = objects.map(o => o.key).filter(k => k.includes("/shape/") && k.endsWith(".zip"));
  const virtual = objects.map(o => o.key).filter(k => k.includes("/virtual/page/pb/")).sort();
  let width = 1860, height = 2480; let composite = false;
  // Name the page and file a decoder rejected; download errors pass through unchanged.
  const decoded = <T>(key: string, parse: () => T): T => {
    try { return parse(); } catch (e) {
      throw new Error(`Could not decode BOOX data for page ${page} (file ${key.split("/").pop()}): ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const rects = new Map<string, number[]>(); let selected = new Set([page]);
  if (kind === "note") {
    const pm = objects.find(o => o.key.endsWith(`/pageModel/pb/${page}`));
    const layers = new Set([...pointKeys, ...shapeKeys].map(layer));
    if (pm) {
      const data = await get(pm.key); const content = new TextDecoder().decode(data);
      selected = new Set([...layers].filter(l => l && content.includes(l)));
      if (virtual.length) composite = true; else [width, height] = decoded(pm.key, () => parseBounds(data));
    } else if (!layers.has(page)) throw new Error(`Page ${page} has no handwriting data in this BOOX source yet. Let the device finish syncing, then sync again.`);
    for await (const { key, data } of downloadFiles(virtual, get)) for (const [id, rect] of decoded(key, () => tileRects(data))) rects.set(id, rect);
    if (!pm && rects.has(page)) { const r = rects.get(page)!; width = r[2] - r[0]; height = r[3] - r[1]; }
  }
  const styles = new Map<string, Style>();
  const strokes: Stroke[] = [];
  const selectedKeys = [
    ...shapeKeys.filter(k => selected.has(layer(k))).sort((a, b) => timestamp(a) - timestamp(b)),
    ...pointKeys.filter(k => selected.has(layer(k))),
  ];
  for await (const { key, data } of downloadFiles(selectedKeys, get)) {
    if (key.includes("/shape/")) {
      for (const [id, style] of decoded(key, () => parseShapes(data))) {
        if (!styles.has(id) || style.modified >= styles.get(id)!.modified) styles.set(id, style);
      }
      continue;
    }
    const r = composite ? rects.get(layer(key)) : undefined;
    for (const stroke of decoded(key, () => parsePoints(data))) {
      const style = styles.get(stroke.id);
      if (style?.reference || style?.status) continue;
      const m = style?.matrix;
      strokes.push({ id: stroke.id, points: stroke.points.map(p => ({ ...p,
        x: (m ? m[0] * p.x + m[1] * p.y + m[2] : p.x) + (r?.[0] ?? 0),
        y: (m ? m[3] * p.x + m[4] * p.y + m[5] : p.y) + (r?.[1] ?? 0),
      })) });
    }
  }
  if (!strokes.length) throw new EmptyPageError();
  let scale = 1;
  if (composite) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const s of strokes) for (const p of s.points) { minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y); }
    for (const s of strokes) for (const p of s.points) { p.x -= minX - 60; p.y -= minY - 60; }
    width = maxX - minX + 120; height = maxY - minY + 120;
    scale = Math.min(2, 2480 / Math.max(width, height));
  }
  if (!(width > 0 && height > 0) || !Number.isFinite(width + height)) throw new Error(`Page ${page} has an invalid size (${width} × ${height}).`);
  scale = Math.min(scale, 8192 / Math.max(width, height), Math.sqrt(16_000_000 / (width * height)));
  for (const s of styles.values()) if (s.matrix) { const m = s.matrix; const factor = Math.sqrt(Math.abs(m[0] * m[4] - m[1] * m[3])); if (factor > 0) s.thickness *= factor; }
  return { width, height, scale, strokes, styles };
}
export async function renderCloudPage(objects: CloudObject[], kind: string, page: string, get: (key: string) => Promise<ArrayBuffer>, progress: (phase: string) => void = () => {}): Promise<ArrayBuffer> {
  const p = await preparePage(objects, kind, page, get);
  progress("Drawing");
  const canvas = createEl("canvas");
  canvas.width = Math.max(1, Math.round(p.width * p.scale)); canvas.height = Math.max(1, Math.round(p.height * p.scale));
  const ctx = canvas.getContext("2d"); if (!ctx) throw new Error(`Could not create a ${canvas.width} × ${canvas.height} px canvas to draw page ${page}. Restart Obsidian, then sync again.`);
  try {
    ctx.fillStyle = "white"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.lineCap = "round"; ctx.lineJoin = "round";
    let count = 0;
    let nextYield = performance.now() + 16;
    const yieldToUi = async () => {
      progress(`Drawing (${count.toLocaleString()} segments)`);
      await new Promise(resolve => window.setTimeout(resolve, 0));
      nextYield = performance.now() + 16;
    };
    for (const stroke of p.strokes) {
      const s = p.styles.get(stroke.id); const color = s?.color ?? 0xff000000;
      ctx.strokeStyle = ctx.fillStyle = `rgb(${(color >>> 16) & 255},${(color >>> 8) & 255},${color & 255})`;
      const pts = stroke.points;
      // Most pens have a constant width. Draw connected paths instead of
      // issuing a separate canvas stroke for every pair of sampled points.
      // Keep pressure-sensitive pens on the variable-width path below.
      if (pts.length > 1 && s?.pen !== 5 && s?.pen !== 21) {
        ctx.lineWidth = Math.max(1, (s?.thickness ?? 1) * p.scale);
        for (let start = 0; start < pts.length - 1; start += 1024) {
          const end = Math.min(start + 1024, pts.length - 1);
          ctx.beginPath(); ctx.moveTo(pts[start].x * p.scale, pts[start].y * p.scale);
          for (let i = start + 1; i <= end; i++) ctx.lineTo(pts[i].x * p.scale, pts[i].y * p.scale);
          ctx.stroke(); count += end - start;
          if (performance.now() >= nextYield) await yieldToUi();
        }
        continue;
      }
      for (let i = 0; i < Math.max(1, pts.length - 1); i++) {
        const a = pts[i], b = pts[i + 1] ?? a;
        const w = Math.max(1, strokeWidth(s?.pen ?? 0, s?.thickness ?? 1, (a.pressure + b.pressure) / 2) * p.scale);
        ctx.beginPath(); ctx.lineWidth = w;
        if (pts.length === 1) { ctx.arc(a.x * p.scale, a.y * p.scale, w / 2, 0, Math.PI * 2); ctx.fill(); }
        else { ctx.moveTo(a.x * p.scale, a.y * p.scale); ctx.lineTo(b.x * p.scale, b.y * p.scale); ctx.stroke(); }
        if (++count % 1024 === 0 && performance.now() >= nextYield) await yieldToUi();
      }
    }
    progress("Encoding");
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(new Error(`Could not encode page ${page} as a ${canvas.width} × ${canvas.height} px PNG. Restart Obsidian, then sync again.`)), "image/png"));
    return await blob.arrayBuffer();
  } finally { canvas.width = canvas.height = 0; }
}
export async function bindPdf(refs: string[], render: (ref: string) => Promise<ArrayBuffer>, progress: (message: string) => void = () => {}): Promise<ArrayBuffer> {
  const doc = await PDFDocument.create(); doc.setProducer("BOOX Sync");
  for (let i = 0; i < refs.length; i++) {
    let bytes: ArrayBuffer;
    try { bytes = await render(refs[i]); } catch (e) { if (e instanceof EmptyPageError) continue; throw e; }
    progress(`Adding page ${i + 1}/${refs.length} to PDF…`);
    await new Promise(resolve => window.setTimeout(resolve, 0));
    let png: PDFImage;
    try { png = await doc.embedPng(bytes); } catch (e) {
      throw new Error(`Could not add page ${i + 1} of ${refs.length} to the PDF: ${e instanceof Error ? e.message : String(e)}`);
    }
    const page = doc.addPage([png.width * 72 / 226, png.height * 72 / 226]);
    page.drawImage(png, { x: 0, y: 0, width: page.getWidth(), height: page.getHeight() });
    // embedPng retains decoded RGB pixels until embed() runs. Compress now so
    // a long notebook doesn't retain ~14 MB of raw pixels for every page.
    await png.embed();
  }
  if (!doc.getPageCount()) throw new EmptyPageError();
  progress("Saving PDF…");
  return new Uint8Array(await doc.save()).buffer;
}
// Identify PDFs generated by this plugin.
export async function isGeneratedPdf(bytes: ArrayBuffer): Promise<boolean> {
  try {
    const producer = (await PDFDocument.load(bytes, { updateMetadata: false, ignoreEncryption: true })).getProducer();
    return producer === "BOOX Sync";
  } catch { return false; }
}
// Render a manifest reference: `pdf:<id>` binds every page of a notebook or
// memo, `render:<id>/<page>` draws one page. Any other reference is not
// handwriting and returns null.
export async function renderHandwritingRef(ref: string, manifest: Manifest, objectsOf: (kind: string, id: string) => CloudObject[],
  get: (key: string) => Promise<ArrayBuffer>, progress: (message: string) => void): Promise<ArrayBuffer | null> {
  if (ref.startsWith("pdf:")) {
    const id = ref.slice(4);
    const item = [...manifest.notebooks, ...manifest.memos].find(n => n.id === id);
    if (!item) throw new Error(`Notebook or memo ${id} is not in the current BOOX inventory. Sync again to refresh it.`);
    return bindPdf(item.images, async p => (await renderHandwritingRef(p, manifest, objectsOf, get, progress))!, progress);
  }
  if (!ref.startsWith("render:")) return null;
  const [id, page] = ref.slice(7).split("/");
  const kind = manifest.notebooks.some(n => n.id === id) ? "note" : "calendar";
  let files = 0;
  progress(`Preparing page ${page}…`);
  return renderCloudPage(objectsOf(kind, id), kind, page, k => {
    progress(`Loading page ${page} data (file ${++files})…`);
    return get(k);
  }, phase => progress(`${phase} page ${page}…`));
}
