// Minimal SVG → PDF content-stream converter for BOOX page templates
// (note/templateRes/*.svg): dots, lines, grids and simple artwork.
// Supports <g>, circle, ellipse, rect, line, polyline, polygon and path
// (all commands, arcs converted to curves), fill/stroke from attributes,
// style="" and <style> class rules, and transform on any element.
// Text, images, gradients and patterns are skipped and reported.

type Attrs = Record<string, string>;
type M = [number, number, number, number, number, number]; // a b c d e f
interface Node { tag: string; attrs: Attrs; children: Node[] }

const num = (v: number) => { const r = Math.round(v * 100) / 100; return Object.is(r, -0) ? "0" : String(r); };

function parseXml(src: string): Node {
  const root: Node = { tag: "#root", attrs: {}, children: [] };
  const stack = [root];
  const re = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE[\s\S]*?>|<\/([\w:-]+)\s*>|<([\w:-]+)((?:\s+[\w:-]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
  for (let m; (m = re.exec(src));) {
    const top = stack[stack.length - 1];
    if (m[2]) { if (stack.length > 1) stack.pop(); continue; }
    if (m[3]) {
      const attrs: Attrs = {};
      for (const a of m[4].matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) attrs[a[1]] = a[2] ?? a[3];
      const node: Node = { tag: m[3].replace(/^.*:/, ""), attrs, children: [] };
      top.children.push(node);
      if (!m[5]) stack.push(node);
      continue;
    }
    const text = m[1] ?? m[6];
    if (text && top.tag === "style") top.children.push({ tag: "#text", attrs: { text }, children: [] });
  }
  return root;
}

const NAMED: Record<string, string> = { black: "#000", white: "#fff", gray: "#808080", grey: "#808080", red: "#f00", green: "#008000", blue: "#00f", silver: "#c0c0c0", lightgray: "#d3d3d3", lightgrey: "#d3d3d3", darkgray: "#a9a9a9", darkgrey: "#a9a9a9" };
function color(v: string | undefined): [number, number, number] | null | undefined {
  if (v === undefined) return undefined;
  v = v.trim().toLowerCase();
  if (!v || v === "none" || v === "transparent") return null;
  v = NAMED[v] ?? v;
  let m = /^#([0-9a-f]{3})$/.exec(v);
  if (m) return [...m[1]].map(c => parseInt(c + c, 16) / 255) as [number, number, number];
  m = /^#([0-9a-f]{6})/.exec(v);
  if (m) return [0, 2, 4].map(i => parseInt(m![1].slice(i, i + 2), 16) / 255) as [number, number, number];
  const r = /^rgba?\(([^)]+)\)/.exec(v);
  if (r) { const p = r[1].split(/[\s,]+/).map(x => x.endsWith("%") ? parseFloat(x) * 2.55 : parseFloat(x)); return [p[0] / 255, p[1] / 255, p[2] / 255]; }
  return undefined; // unknown (e.g. url(#gradient)): inherit
}

function multiply(a: M, b: M): M {
  return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3], a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
}
function transform(v: string | undefined): M {
  let m: M = [1, 0, 0, 1, 0, 0];
  if (!v) return m;
  for (const t of v.matchAll(/(\w+)\s*\(([^)]*)\)/g)) {
    const p = t[2].split(/[\s,]+/).filter(Boolean).map(Number);
    let x: M = [1, 0, 0, 1, 0, 0];
    switch (t[1]) {
      case "matrix": x = p.slice(0, 6) as M; break;
      case "translate": x = [1, 0, 0, 1, p[0] || 0, p[1] || 0]; break;
      case "scale": x = [p[0], 0, 0, p[1] ?? p[0], 0, 0]; break;
      case "rotate": { const a = (p[0] || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a); x = [c, s, -s, c, 0, 0];
        if (p.length > 2) x = multiply(multiply([1, 0, 0, 1, p[1], p[2]], x), [1, 0, 0, 1, -p[1], -p[2]]); break; }
      case "skewX": x = [1, 0, Math.tan((p[0] || 0) * Math.PI / 180), 1, 0, 0]; break;
      case "skewY": x = [1, Math.tan((p[0] || 0) * Math.PI / 180), 0, 1, 0, 0]; break;
    }
    m = multiply(m, x);
  }
  return m;
}

// Path data → PDF path operators (absolute coordinates).
export function pathOps(d: string): string {
  const toks = d.match(/[a-zA-Z]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g) ?? [];
  let i = 0, cmd = "", x = 0, y = 0, sx = 0, sy = 0, cx = 0, cy = 0, qx = 0, qy = 0, prev = "";
  const out: string[] = [];
  const nextNum = () => Number(toks[i++]);
  const has = () => i < toks.length && !/[a-zA-Z]/.test(toks[i]);
  const C = (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) => out.push(`${num(x1)} ${num(y1)} ${num(x2)} ${num(y2)} ${num(x3)} ${num(y3)} c`);
  while (i < toks.length) {
    if (/[a-zA-Z]/.test(toks[i])) cmd = toks[i++];
    else if (!cmd) { i++; continue; }
    const rel = cmd === cmd.toLowerCase(), C0 = cmd.toUpperCase();
    const ox = rel ? x : 0, oy = rel ? y : 0;
    switch (C0) {
      case "M": x = ox + nextNum(); y = oy + nextNum(); sx = x; sy = y; out.push(`${num(x)} ${num(y)} m`); cmd = rel ? "l" : "L"; break;
      case "L": x = ox + nextNum(); y = oy + nextNum(); out.push(`${num(x)} ${num(y)} l`); break;
      case "H": x = ox + nextNum(); out.push(`${num(x)} ${num(y)} l`); break;
      case "V": y = oy + nextNum(); out.push(`${num(x)} ${num(y)} l`); break;
      case "C": { const a = [ox + nextNum(), oy + nextNum(), ox + nextNum(), oy + nextNum(), ox + nextNum(), oy + nextNum()];
        C(a[0], a[1], a[2], a[3], a[4], a[5]); cx = a[2]; cy = a[3]; x = a[4]; y = a[5]; break; }
      case "S": { const r1x = /[CS]/i.test(prev) ? 2 * x - cx : x, r1y = /[CS]/i.test(prev) ? 2 * y - cy : y;
        const a = [ox + nextNum(), oy + nextNum(), ox + nextNum(), oy + nextNum()];
        C(r1x, r1y, a[0], a[1], a[2], a[3]); cx = a[0]; cy = a[1]; x = a[2]; y = a[3]; break; }
      case "Q": { const a = [ox + nextNum(), oy + nextNum(), ox + nextNum(), oy + nextNum()];
        C(x + 2 / 3 * (a[0] - x), y + 2 / 3 * (a[1] - y), a[2] + 2 / 3 * (a[0] - a[2]), a[3] + 2 / 3 * (a[1] - a[3]), a[2], a[3]);
        qx = a[0]; qy = a[1]; x = a[2]; y = a[3]; break; }
      case "T": { const px = /[QT]/i.test(prev) ? 2 * x - qx : x, py = /[QT]/i.test(prev) ? 2 * y - qy : y;
        const ex = ox + nextNum(), ey = oy + nextNum();
        C(x + 2 / 3 * (px - x), y + 2 / 3 * (py - y), ex + 2 / 3 * (px - ex), ey + 2 / 3 * (py - ey), ex, ey);
        qx = px; qy = py; x = ex; y = ey; break; }
      case "A": { const rx = nextNum(), ry = nextNum(), rot = nextNum(), large = nextNum(), sweep = nextNum(), ex = ox + nextNum(), ey = oy + nextNum();
        for (const c of arcToCurves(x, y, rx, ry, rot, !!large, !!sweep, ex, ey)) C(...c);
        x = ex; y = ey; break; }
      case "Z": out.push("h"); x = sx; y = sy; break;
      default: i++;
    }
    prev = C0;
    if (C0 === "Z" && has()) cmd = rel ? "l" : "L";
  }
  return out.join(" ");
}

// SVG arc (endpoint form) → cubic Béziers.
function arcToCurves(x1: number, y1: number, rx: number, ry: number, rotDeg: number, large: boolean, sweep: boolean, x2: number, y2: number): [number, number, number, number, number, number][] {
  if (!rx || !ry) return [[x1, y1, x2, y2, x2, y2]];
  rx = Math.abs(rx); ry = Math.abs(ry);
  const phi = rotDeg * Math.PI / 180, cos = Math.cos(phi), sin = Math.sin(phi);
  const dx = (x1 - x2) / 2, dy = (y1 - y2) / 2;
  const x1p = cos * dx + sin * dy, y1p = -sin * dx + cos * dy;
  const lam = x1p ** 2 / rx ** 2 + y1p ** 2 / ry ** 2;
  if (lam > 1) { rx *= Math.sqrt(lam); ry *= Math.sqrt(lam); }
  const sign = large === sweep ? -1 : 1;
  const num_ = rx ** 2 * ry ** 2 - rx ** 2 * y1p ** 2 - ry ** 2 * x1p ** 2;
  const co = sign * Math.sqrt(Math.max(0, num_ / (rx ** 2 * y1p ** 2 + ry ** 2 * x1p ** 2)));
  const cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
  const cx = cos * cxp - sin * cyp + (x1 + x2) / 2, cy = sin * cxp + cos * cyp + (y1 + y2) / 2;
  const ang = (ux: number, uy: number, vx: number, vy: number) => Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
  const t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI; else if (sweep && dt < 0) dt += 2 * Math.PI;
  const n = Math.max(1, Math.ceil(Math.abs(dt) / (Math.PI / 2))), d = dt / n, k = 4 / 3 * Math.tan(d / 4);
  const pt = (t: number) => [cx + rx * Math.cos(t) * cos - ry * Math.sin(t) * sin, cy + rx * Math.cos(t) * sin + ry * Math.sin(t) * cos];
  const der = (t: number) => [-rx * Math.sin(t) * cos - ry * Math.cos(t) * sin, -rx * Math.sin(t) * sin + ry * Math.cos(t) * cos];
  const out: [number, number, number, number, number, number][] = [];
  for (let s = 0; s < n; s++) {
    const a = t1 + s * d, b = a + d; const [ax, ay] = pt(a), [bx, by] = pt(b), [adx, ady] = der(a), [bdx, bdy] = der(b);
    out.push([ax + k * adx, ay + k * ady, bx - k * bdx, by - k * bdy, bx, by]);
  }
  return out;
}

const ellipse = (cx: number, cy: number, rx: number, ry: number) => {
  const kx = 0.5523 * rx, ky = 0.5523 * ry;
  return `${num(cx + rx)} ${num(cy)} m ${num(cx + rx)} ${num(cy + ky)} ${num(cx + kx)} ${num(cy + ry)} ${num(cx)} ${num(cy + ry)} c ` +
    `${num(cx - kx)} ${num(cy + ry)} ${num(cx - rx)} ${num(cy + ky)} ${num(cx - rx)} ${num(cy)} c ` +
    `${num(cx - rx)} ${num(cy - ky)} ${num(cx - kx)} ${num(cy - ry)} ${num(cx)} ${num(cy - ry)} c ` +
    `${num(cx + kx)} ${num(cy - ry)} ${num(cx + rx)} ${num(cy - ky)} ${num(cx + rx)} ${num(cy)} c h`;
};

interface Style { fill: [number, number, number] | null; stroke: [number, number, number] | null; width: number; opacity: number; fillOpacity: number; strokeOpacity: number; evenodd: boolean }

export interface SvgResult { ops: string; width: number; height: number; viewBox: [number, number, number, number]; skipped: string[]; opacities: number[] }

// Convert an SVG document to operators in its own user units (y down).
// `gs(opacity)` names an ExtGState for transparent parts.
export function svgToOps(src: string, gs: (opacity: number) => string): SvgResult {
  const root = parseXml(src);
  const svg = root.children.find(n => n.tag === "svg");
  if (!svg) throw new Error("not an SVG file");
  const vb = (svg.attrs.viewBox ?? "").split(/[\s,]+/).map(Number);
  const w = parseFloat(svg.attrs.width ?? "") || vb[2] || 1000, h = parseFloat(svg.attrs.height ?? "") || vb[3] || 1000;
  const viewBox: [number, number, number, number] = vb.length === 4 && vb.every(Number.isFinite) ? vb as [number, number, number, number] : [0, 0, w, h];
  // Class rules from <style>.
  const rules = new Map<string, Attrs>();
  const collectStyles = (n: Node) => {
    if (n.tag === "style") for (const t of n.children) for (const r of (t.attrs.text ?? "").matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      const decl = Object.fromEntries(r[2].split(";").map(s => s.split(":").map(x => x.trim())).filter(p => p.length === 2 && p[0]));
      for (const sel of r[1].split(",").map(s => s.trim())) rules.set(sel, { ...rules.get(sel), ...decl });
    }
    n.children.forEach(collectStyles);
  };
  collectStyles(svg);
  const skipped = new Set<string>();
  const out: string[] = [];
  const opacities = new Set<number>();
  const walk = (n: Node, parent: Style, depth: number) => {
    if (depth > 50 || ["defs", "style", "title", "desc", "metadata", "#text", "clipPath", "mask", "symbol", "linearGradient", "radialGradient", "pattern", "filter"].includes(n.tag)) return;
    if (n.attrs.display === "none" || n.attrs.visibility === "hidden") return;
    const props: Attrs = {};
    for (const cls of (n.attrs.class ?? "").split(/\s+/).filter(Boolean)) Object.assign(props, rules.get(`.${cls}`));
    Object.assign(props, rules.get(n.tag) ?? {});
    for (const k of ["fill", "stroke", "stroke-width", "opacity", "fill-opacity", "stroke-opacity", "fill-rule"]) if (n.attrs[k] !== undefined) props[k] = n.attrs[k];
    for (const d of (n.attrs.style ?? "").split(";")) { const [k, v] = d.split(":").map(x => x?.trim()); if (k && v) props[k] = v; }
    const fill = color(props.fill), stroke = color(props.stroke);
    const st: Style = {
      fill: fill === undefined ? parent.fill : fill, stroke: stroke === undefined ? parent.stroke : stroke,
      width: props["stroke-width"] !== undefined ? parseFloat(props["stroke-width"]) || 0 : parent.width,
      opacity: parent.opacity * (props.opacity !== undefined ? parseFloat(props.opacity) : 1),
      fillOpacity: props["fill-opacity"] !== undefined ? parseFloat(props["fill-opacity"]) : parent.fillOpacity,
      strokeOpacity: props["stroke-opacity"] !== undefined ? parseFloat(props["stroke-opacity"]) : parent.strokeOpacity,
      evenodd: props["fill-rule"] !== undefined ? props["fill-rule"] === "evenodd" : parent.evenodd,
    };
    const a = (k: string) => parseFloat(n.attrs[k] ?? "0") || 0;
    let path = "";
    switch (n.tag) {
      case "svg": case "g": case "a": case "switch": {
        const m = transform(n.attrs.transform);
        out.push(`q ${m.map(num).join(" ")} cm`);
        for (const c of n.children) walk(c, st, depth + 1);
        out.push("Q"); return;
      }
      case "circle": path = ellipse(a("cx"), a("cy"), a("r"), a("r")); break;
      case "ellipse": path = ellipse(a("cx"), a("cy"), a("rx"), a("ry")); break;
      case "rect": path = `${num(a("x"))} ${num(a("y"))} ${num(a("width"))} ${num(a("height"))} re`; break;
      case "line": path = `${num(a("x1"))} ${num(a("y1"))} m ${num(a("x2"))} ${num(a("y2"))} l`; st.fill = null; break;
      case "polyline": case "polygon": {
        const p = (n.attrs.points ?? "").trim().split(/[\s,]+/).map(Number);
        for (let k = 0; k + 1 < p.length; k += 2) path += `${num(p[k])} ${num(p[k + 1])} ${k ? "l" : "m"} `;
        if (n.tag === "polygon") path += "h"; else st.fill = null;
        break;
      }
      case "path": path = pathOps(n.attrs.d ?? ""); break;
      default: skipped.add(n.tag); return;
    }
    if (!path) return;
    const doFill = !!st.fill, doStroke = !!st.stroke && st.width > 0;
    if (!doFill && !doStroke) return;
    const parts = [`q ${transform(n.attrs.transform).map(num).join(" ")} cm`];
    const alpha = st.opacity * (doFill ? st.fillOpacity : st.strokeOpacity);
    if (alpha < 0.999) { opacities.add(Math.round(alpha * 1000) / 1000); parts.push(`/${gs(Math.round(alpha * 1000) / 1000)} gs`); }
    if (st.fill) parts.push(`${st.fill.map(num).join(" ")} rg`);
    if (doStroke) parts.push(`${st.stroke!.map(num).join(" ")} RG ${num(st.width)} w`);
    parts.push(path, doFill && doStroke ? (st.evenodd ? "B*" : "B") : doFill ? (st.evenodd ? "f*" : "f") : "S", "Q");
    out.push(parts.join(" "));
  };
  walk({ ...svg, attrs: { ...svg.attrs, transform: "" } }, { fill: [0, 0, 0], stroke: null, width: 1, opacity: 1, fillOpacity: 1, strokeOpacity: 1, evenodd: false }, 0);
  return { ops: out.join("\n"), width: w, height: h, viewBox, skipped: [...skipped], opacities: [...opacities] };
}
