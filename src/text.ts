// BOOX text boxes (pen types 6 and 16). Their record in the shape zip holds
// the box in page units (field 7), a style JSON (field 9: textSize,
// textSpacing, alignType, bold/italic/underline, fontFace), plain text
// (field 10) and rich text as HTML (field 22). Their #points entry is just
// the two corners of the box, which is why they used to show up as a line.
// Text is written as real PDF text, so it can be searched and copied.
import { unzipSync } from "fflate";
import { StandardFonts, type PDFDocument, type PDFFont, type PDFPage } from "pdf-lib";
import { protobuf } from "../vendor/boox-notes-sync/handwriting";
import type { CloudObject } from "../vendor/boox-notes-sync/manifest";

export const TEXT_PENS = new Set([6, 16]);

interface Run { text: string; bold: boolean; italic: boolean; underline: boolean; size: number; color: [number, number, number]; face: string }
interface Line { runs: Run[]; align: number }
export interface TextBox { id: string; modified: number; left: number; top: number; right: number; bottom: number; lines: Line[]; spacing: number }

const utf8 = new TextDecoder();
const rgbOf = (c: number): [number, number, number] => [((c >>> 16) & 255) / 255, ((c >>> 8) & 255) / 255, (c & 255) / 255];

function cssColor(v: string | undefined): [number, number, number] | undefined {
  if (!v) return undefined;
  const m = /#([0-9a-f]{6})|#([0-9a-f]{3})\b/i.exec(v);
  if (m?.[1]) return [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16) / 255) as [number, number, number];
  if (m?.[2]) return [...m[2]].map(c => parseInt(c + c, 16) / 255) as [number, number, number];
  const r = /rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i.exec(v);
  return r ? [Number(r[1]) / 255, Number(r[2]) / 255, Number(r[3]) / 255] : undefined;
}

const entities = (s: string) => s.replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d))).replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16))).replace(/&amp;/g, "&");

// Rich-text HTML → lines of styled runs.
export function parseRichText(html: string, base: Run, baseAlign: number): Line[] {
  const lines: Line[] = []; let cur: Line = { runs: [], align: baseAlign };
  const stack: Run[] = [base]; const alignStack: number[] = [baseAlign];
  const newLine = () => { lines.push(cur); cur = { runs: [], align: alignStack[alignStack.length - 1] }; };
  const alignOf = (attrs: string, fallback: number) => {
    const a = /\balign\s*=\s*"?(left|center|right)/i.exec(attrs)?.[1] ?? /text-align\s*:\s*(left|center|right)/i.exec(attrs)?.[1];
    return a ? { left: 0, center: 1, right: 2 }[a.toLowerCase() as "left" | "center" | "right"] : fallback;
  };
  for (const m of html.matchAll(/<(\/?)([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g)) {
    if (m[4] !== undefined) { const text = entities(m[4]).replace(/[\r\n]+/g, ""); if (text) cur.runs.push({ ...stack[stack.length - 1], text }); continue; }
    const closing = !!m[1], tag = m[2].toLowerCase(), attrs = m[3] ?? "";
    if (tag === "version") continue;
    if (tag === "br") { newLine(); continue; }
    if (tag === "div" || tag === "p" || tag === "li") {
      if (closing) { if (cur.runs.length || lines.length === 0 || tag !== "div") newLine(); if (alignStack.length > 1) alignStack.pop(); }
      else { if (cur.runs.length) newLine(); alignStack.push(alignOf(attrs, alignStack[alignStack.length - 1])); cur.align = alignStack[alignStack.length - 1]; }
      continue;
    }
    if (closing) { if (stack.length > 1) stack.pop(); continue; }
    if (/\/\s*$/.test(attrs)) continue;
    const top = stack[stack.length - 1]; const next: Run = { ...top, text: "" };
    if (tag === "b" || tag === "strong") next.bold = true;
    if (tag === "i" || tag === "em") next.italic = true;
    if (tag === "u") next.underline = true;
    const size = /font-size\s*:\s*([\d.]+)px/i.exec(attrs)?.[1] ?? /data-size\s*=\s*"([\d.]+)px/i.exec(attrs)?.[1];
    if (size) next.size = Number(size);
    const face = /\bface\s*=\s*"([^"]+)"/i.exec(attrs)?.[1] ?? /font-family\s*:\s*([^;"]+)/i.exec(attrs)?.[1];
    if (face) next.face = face;
    if (/font-weight\s*:\s*(bold|[6-9]00)/i.test(attrs)) next.bold = true;
    if (/font-style\s*:\s*italic/i.test(attrs)) next.italic = true;
    if (/text-decoration[^;"]*underline/i.test(attrs)) next.underline = true;
    const color = cssColor(/\bcolor\s*=\s*"([^"]+)"/i.exec(attrs)?.[1] ?? /(?:^|[;"\s])color\s*:\s*([^;"]+)/i.exec(attrs)?.[1]);
    if (color) next.color = color;
    stack.push(next);
  }
  if (cur.runs.length) lines.push(cur);
  while (lines.length && !lines[lines.length - 1].runs.length) lines.pop();
  return lines;
}

// Text-box records for one page, newest revision of each box.
export async function pageTextBoxes(objects: CloudObject[], pageId: string, get: (key: string) => Promise<ArrayBuffer>): Promise<TextBox[]> {
  const boxes = new Map<string, TextBox>();
  for (const o of objects) {
    if (!o.key.includes(`/shape/${pageId}#`)) continue;
    let files: Record<string, Uint8Array>;
    try { files = unzipSync(new Uint8Array(await get(o.key))); } catch { continue; }
    for (const [name, data] of Object.entries(files)) {
      if (name.endsWith("/")) continue;
      for (const [f, w, v] of protobuf(data)) {
        if (f !== 1 || w !== 2 || !(v instanceof Uint8Array)) continue;
        let id = "", modified = 0, pen = 0, color = 0xff000000, status = 0, bbox: any, style: any = {}, plain = "", html = "";
        for (const [sf, sw, sv] of protobuf(v)) {
          const str = sv instanceof Uint8Array ? utf8.decode(sv) : "";
          if (sf === 1) id = str; else if (sf === 3 && typeof sv === "number") modified = sv;
          else if (sf === 4 && typeof sv === "number") color = sv; else if (sf === 12 && typeof sv === "number") pen = sv;
          else if (sf === 15 && typeof sv === "number") status = sv;
          else if (sf === 7) { try { bbox = JSON.parse(str); } catch { /* ignore */ } }
          else if (sf === 9) { try { style = JSON.parse(str); } catch { /* ignore */ } }
          else if (sf === 10) plain = str; else if (sf === 22) html = str;
          void sw;
        }
        if (!TEXT_PENS.has(pen) || !id || !bbox) continue;
        if (boxes.has(id) && boxes.get(id)!.modified > modified) continue;
        if (status !== 0) { boxes.delete(id); continue; }
        const base: Run = { text: "", bold: !!style.textBold, italic: !!style.textItalic, underline: !!style.textUnderline,
          size: Number(style.textSize) > 0 ? Number(style.textSize) : 32, color: rgbOf(color), face: String(style.fontFace ?? "") };
        const align = Number(style.alignType) || 0;
        const lines = html ? parseRichText(html, base, align)
          : plain.replace(/\n+$/, "").split("\n").map(t => ({ runs: t ? [{ ...base, text: t }] : [], align }));
        const left = Number(bbox.left), top = Number(bbox.top), right = Number(bbox.right), bottom = Number(bbox.bottom);
        if (![left, top, right, bottom].every(Number.isFinite)) continue;
        boxes.set(id, { id, modified, left, top, right, bottom, lines, spacing: Number(style.textSpacing) > 0 ? Number(style.textSpacing) : 1 });
      }
    }
  }
  return [...boxes.values()];
}

// Standard PDF fonts chosen from the face name; covers Latin text.
function fontKey(r: Run): StandardFonts {
  const f = r.face.toLowerCase();
  const fam = /mono|courier|consol|code/.test(f) ? "Courier" : /serif|times|georgia|garamond|book|roman/.test(f) && !/sans/.test(f) ? "Times" : "Helvetica";
  const variants: Record<string, StandardFonts[]> = {
    Helvetica: [StandardFonts.Helvetica, StandardFonts.HelveticaBold, StandardFonts.HelveticaOblique, StandardFonts.HelveticaBoldOblique],
    Times: [StandardFonts.TimesRoman, StandardFonts.TimesRomanBold, StandardFonts.TimesRomanItalic, StandardFonts.TimesRomanBoldItalic],
    Courier: [StandardFonts.Courier, StandardFonts.CourierBold, StandardFonts.CourierOblique, StandardFonts.CourierBoldOblique],
  };
  return variants[fam][(r.bold ? 1 : 0) + (r.italic ? 2 : 0)];
}

export class TextRenderer {
  private fonts = new Map<StandardFonts, PDFFont>();
  private charsets = new Map<StandardFonts, Set<number>>();
  replaced = 0;
  constructor(private doc: PDFDocument) {}
  private async font(k: StandardFonts) {
    let f = this.fonts.get(k);
    if (!f) { f = await this.doc.embedFont(k); this.fonts.set(k, f); this.charsets.set(k, new Set(f.getCharacterSet())); }
    return f;
  }
  private clean(k: StandardFonts, s: string) {
    const set = this.charsets.get(k)!;
    let out = "";
    for (const ch of s.replace(/ /g, " ")) { if (set.has(ch.codePointAt(0)!)) out += ch; else { out += "?"; this.replaced++; } }
    return out;
  }

  // Operators in BOOX's y-down page space; glyphs are flipped upright by the text matrix.
  async ops(page: PDFPage, box: TextBox): Promise<string> {
    const n = (v: number) => String(Math.round(v * 100) / 100);
    const width = Math.max(1, box.right - box.left);
    const names = new Map<StandardFonts, string>();
    const nameOf = (k: StandardFonts, f: PDFFont) => { let nm = names.get(k); if (!nm) { nm = page.node.newFontDictionary(k.replace(/[^A-Za-z]/g, ""), f.ref).toString().slice(1); names.set(k, nm); } return nm; };
    // Wrap each line to the box width, word by word.
    type Piece = { run: Run; text: string; font: PDFFont; key: StandardFonts; w: number };
    const out: string[] = [];
    let y = box.top;
    for (const line of box.lines) {
      const words: Piece[] = [];
      for (const run of line.runs) {
        const key = fontKey(run), font = await this.font(key);
        for (const part of this.clean(key, run.text).split(/(?<= )/)) if (part) words.push({ run, text: part, font, key, w: font.widthOfTextAtSize(part, run.size) });
      }
      const rows: Piece[][] = [[]]; let rowW = 0;
      for (const p of words) {
        if (rowW + p.w > width + 0.5 && rows[rows.length - 1].length) { rows.push([]); rowW = 0; }
        rows[rows.length - 1].push(p); rowW += p.w;
      }
      for (const row of rows) {
        const size = Math.max(line.runs[0]?.size ?? 32, ...row.map(p => p.run.size));
        const lh = size * 1.2 * box.spacing;
        const baseline = y + (lh - size) / 2 + size * 0.8;
        const trimmed = row.length ? row.map((p, i) => i === row.length - 1 ? { ...p, text: p.text.replace(/ +$/, ""), w: p.font.widthOfTextAtSize(p.text.replace(/ +$/, ""), p.run.size) } : p) : [];
        const total = trimmed.reduce((s, p) => s + p.w, 0);
        let x = box.left + (line.align === 1 ? (width - total) / 2 : line.align === 2 ? width - total : 0);
        for (const p of trimmed) {
          if (!p.text) continue;
          const c = p.run.color.map(n).join(" ");
          out.push(`BT /${nameOf(p.key, p.font)} ${n(p.run.size)} Tf ${c} rg 1 0 0 -1 ${n(x)} ${n(baseline)} Tm ${p.font.encodeText(p.text).toString()} Tj ET`);
          if (p.run.underline) out.push(`q ${c} RG ${n(p.run.size * 0.06)} w 0 J ${n(x)} ${n(baseline + p.run.size * 0.12)} m ${n(x + p.w)} ${n(baseline + p.run.size * 0.12)} l S Q`);
          x += p.w;
        }
        y += lh;
      }
    }
    return out.join("\n") + "\n";
  }
}
