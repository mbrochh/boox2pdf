// Vector drawing of BOOX pen strokes as raw PDF content-stream operators.
//
// Pen models and width formulas follow the measurements published by the
// Boox Note Optimizer project (https://github.com/nrontsis/boox-note-optimizer,
// MIT, (c) 2026 Nikitas Rontsis): README "Pen Types", "Width Formulas" and
// calligraphy.md. They were fitted against PDFs exported by the device.
//
// Coordinates are BOOX page units, which map 1:1 to PDF points in the
// device's own export. The caller sets up a y-down coordinate system.
import type { Stroke, Style } from "../vendor/boox-notes-sync/handwriting";

export const PEN = { BALLPOINT: 2, FOUNTAIN: 5, HIGHLIGHTER: 15, MARKER: 21, CHARCOAL: 22, FILL: 37, SHAPE: 40, CALLIGRAPHY_A: 60, CALLIGRAPHY_B: 61 } as const;

// Graphics-state lookup supplied by the page renderer (opacity, blend mode).
export type GState = (opacity: number, blend?: "Multiply") => string;

export interface PenOptions {
  simplify: number; // max deviation in points when dropping redundant points (0 = keep all)
}

// Coordinates to 0.1 pt (0.035 mm): far below what the eye or the pen resolves.
const n = (v: number) => { const r = Math.round(v * 10) / 10; return Object.is(r, -0) ? "0" : String(r); };
const nw = (v: number) => String(Math.round(v * 100) / 100); // widths and colours: finer steps
const rgb = (c: number) => `${nw(((c >>> 16) & 255) / 255)} ${nw(((c >>> 8) & 255) / 255)} ${nw((c & 255) / 255)}`;

// Width of one segment for pressure-sensitive pens; average pressure of its ends.
export function variableWidth(pen: number, thickness: number, pressure: number): number {
  const p = Math.max(0, Math.min(pressure, 4095)) / 4095;
  if (pen === PEN.FOUNTAIN || pen === PEN.CHARCOAL) return Math.max(0.5, thickness * 1.37 * p ** 0.59);
  if (pen === PEN.MARKER) return Math.max(0.5, thickness * 2.35 * p ** 0.43);
  return thickness;
}

type P = { x: number; y: number };

// Douglas–Peucker on a polyline, keeping both ends.
export function simplify<T extends P>(pts: T[], tol: number): T[] {
  if (tol <= 0 || pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack: [number, number][] = [[0, pts.length - 1]];
  const tol2 = tol * tol;
  while (stack.length) {
    const [a, b] = stack.pop()!;
    const A = pts[a], B = pts[b]; const dx = B.x - A.x, dy = B.y - A.y; const len2 = dx * dx + dy * dy;
    let worst = -1, idx = -1;
    for (let i = a + 1; i < b; i++) {
      const p = pts[i];
      let d2: number;
      if (len2 === 0) d2 = (p.x - A.x) ** 2 + (p.y - A.y) ** 2;
      else {
        const t = Math.max(0, Math.min(1, ((p.x - A.x) * dx + (p.y - A.y) * dy) / len2));
        d2 = (p.x - A.x - t * dx) ** 2 + (p.y - A.y - t * dy) ** 2;
      }
      if (d2 > worst) { worst = d2; idx = i; }
    }
    if (worst > tol2) { keep[idx] = 1; stack.push([a, idx], [idx, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}

const polyline = (pts: P[]) => {
  let s = `${n(pts[0].x)} ${n(pts[0].y)} m`;
  if (pts.length === 1) return `${s} ${n(pts[0].x)} ${n(pts[0].y)} l`; // a dot: round caps draw it
  for (let i = 1; i < pts.length; i++) s += ` ${n(pts[i].x)} ${n(pts[i].y)} l`;
  return s;
};

// Operators for one stroke. Returns "" for strokes this renderer skips.
export function strokeOps(stroke: Stroke, style: Style | undefined, gs: GState, opt: PenOptions): string {
  const pts = stroke.points; if (!pts.length) return "";
  if (style && (style.pen === 6 || style.pen === 16)) return ""; // text boxes: drawn as text by render.ts
  const pen = style?.pen ?? PEN.BALLPOINT, thickness = style?.thickness ?? 1, color = style?.color ?? 0xff000000;
  let alpha = ((color >>> 24) & 255) / 255; if (alpha === 0) alpha = 1;
  let prefix = "";
  if (pen === PEN.HIGHLIGHTER) prefix = `/${gs(0.5, "Multiply")} gs `;
  else if (pen === PEN.CHARCOAL) prefix = `/${gs(alpha * 0.75)} gs `; // grain texture approximated by transparency
  else if (alpha < 0.999) prefix = `/${gs(alpha)} gs `;
  const head = `q ${prefix}${rgb(color)} RG ${rgb(color)} rg\n`;

  if (pen === PEN.FILL) return head + fillSpans(pts) + "\nQ\n";
  if (pen === PEN.CALLIGRAPHY_A || pen === PEN.CALLIGRAPHY_B) return head + calligraphy(pts, pen, thickness) + "\nQ\n";
  if (pen === PEN.FOUNTAIN || pen === PEN.MARKER || pen === PEN.CHARCOAL) return head + variableRuns(pts, pen, thickness, opt) + "Q\n";
  // Constant width: ballpoint, highlighter and any pen without a fitted model.
  return head + `${nw(thickness)} w ${polyline(simplify(pts, opt.simplify))} S\nQ\n`;
}

// Pressure pens: the device draws each segment with its own width and round
// caps. Consecutive segments whose widths round to the same value are drawn
// as one polyline, which looks identical and is far smaller.
function variableRuns(pts: Stroke["points"], pen: number, thickness: number, opt: PenOptions): string {
  if (pts.length === 1) return `${nw(variableWidth(pen, thickness, pts[0].pressure))} w ${polyline(pts)} S\n`;
  const q = (w: number) => { const step = Math.max(0.05, w * 0.03); return Math.round(w / step) * step; };
  let out = "", run: P[] = [pts[0]], width = q(variableWidth(pen, thickness, (pts[0].pressure + pts[1].pressure) / 2));
  for (let i = 1; i < pts.length; i++) {
    const w = q(variableWidth(pen, thickness, (pts[i - 1].pressure + pts[i].pressure) / 2));
    if (Math.abs(w - width) > 1e-6) {
      out += `${nw(width)} w ${polyline(simplify(run, opt.simplify))} S\n`;
      run = [pts[i - 1]]; width = w;
    }
    run.push(pts[i]);
  }
  return out + `${nw(width)} w ${polyline(simplify(run, opt.simplify))} S\n`;
}

// Paint bucket: points come in (left, right) pairs, each one horizontal span.
function fillSpans(pts: P[]): string {
  let s = "";
  for (let i = 0; i + 1 < pts.length; i += 2) {
    const a = pts[i], b = pts[i + 1]; const x = Math.min(a.x, b.x), w = Math.abs(b.x - a.x);
    s += `${n(x)} ${n(a.y - 0.6)} ${n(Math.max(w, 0.6))} 1.2 re `;
  }
  return s ? s + "f" : "";
}

// Chisel-nib calligraphy pens, after calligraphy.md: width depends on the
// angle between stroke direction and nib (pen azimuth), with EMA smoothing
// and a short taper at the start. Drawn as filled per-segment quads with
// round ends.
function calligraphy(pts: Stroke["points"], pen: number, thickness: number): string {
  const N = pts.length;
  const minFrac = pen === PEN.CALLIGRAPHY_A ? 0.18 : 0.35;
  // Nib angle from unwrapped azimuth, smoothed (alpha 0.15) as a unit vector.
  let unwrapped = pts[0].tiltX ?? 0, prev = unwrapped;
  let nx = Math.cos(unwrapped * Math.PI / 128), ny = Math.sin(unwrapped * Math.PI / 128);
  // Stroke direction: central difference over 3 points each side, EMA alpha 0.3.
  let dx = 0, dy = 0;
  let hw = 0;
  const half: number[] = new Array(N);
  for (let i = 0; i < N; i++) {
    const raw = pts[i].tiltX ?? 0; let d = raw - (prev % 256 + 256) % 256; if (d > 128) d -= 256; if (d < -128) d += 256;
    unwrapped += d; prev = unwrapped;
    const a = unwrapped * Math.PI / 128;
    nx += 0.15 * (Math.cos(a) - nx); ny += 0.15 * (Math.sin(a) - ny);
    const A = pts[Math.max(0, i - 3)], B = pts[Math.min(N - 1, i + 3)];
    const len = Math.hypot(B.x - A.x, B.y - A.y);
    if (len > 1e-6) { const ux = (B.x - A.x) / len, uy = (B.y - A.y) / len; if (i === 0 || (dx === 0 && dy === 0)) { dx = ux; dy = uy; } else { dx += 0.3 * (ux - dx); dy += 0.3 * (uy - dy); } }
    const nib = Math.atan2(ny, nx), dir = Math.atan2(dy, dx);
    const chisel = pen === PEN.CALLIGRAPHY_A ? Math.abs(Math.cos(dir - nib)) : Math.abs(Math.sin(dir - nib));
    const nibW = thickness * 0.95 * Math.sqrt(Math.max(0, Math.min(pts[i].pressure, 4095)) / 4095);
    const target = nibW * (minFrac + (1 - minFrac) * chisel) / 2;
    hw = i === 0 ? target : hw + 0.25 * (target - hw);
    const taper = Math.min(1, (i + 1) / 8) ** 2;
    half[i] = Math.max(0.25, hw * taper);
  }
  let s = "";
  const circle = (c: P, r: number) => {
    const k = 0.5523 * r;
    return `${n(c.x + r)} ${n(c.y)} m ${n(c.x + r)} ${n(c.y + k)} ${n(c.x + k)} ${n(c.y + r)} ${n(c.x)} ${n(c.y + r)} c ` +
      `${n(c.x - k)} ${n(c.y + r)} ${n(c.x - r)} ${n(c.y + k)} ${n(c.x - r)} ${n(c.y)} c ` +
      `${n(c.x - r)} ${n(c.y - k)} ${n(c.x - k)} ${n(c.y - r)} ${n(c.x)} ${n(c.y - r)} c ` +
      `${n(c.x + k)} ${n(c.y - r)} ${n(c.x + r)} ${n(c.y - k)} ${n(c.x + r)} ${n(c.y)} c h `;
  };
  s += circle(pts[0], half[0]);
  for (let i = 0; i + 1 < N; i++) {
    const a = pts[i], b = pts[i + 1]; const len = Math.hypot(b.x - a.x, b.y - a.y); if (len < 1e-6) continue;
    const ox = -(b.y - a.y) / len, oy = (b.x - a.x) / len;
    s += `${n(a.x + ox * half[i])} ${n(a.y + oy * half[i])} m ${n(b.x + ox * half[i + 1])} ${n(b.y + oy * half[i + 1])} l ` +
      `${n(b.x - ox * half[i + 1])} ${n(b.y - oy * half[i + 1])} l ${n(a.x - ox * half[i])} ${n(a.y - oy * half[i])} l h `;
  }
  if (N > 1) s += circle(pts[N - 1], half[N - 1]);
  return s + "f";
}
