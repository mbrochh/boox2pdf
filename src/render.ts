// Builds one vector PDF per notebook: background (imported PDF page or
// image), template, then strokes in the order the device stores them.
import { promises as fs } from "node:fs";
import { deflateSync } from "node:zlib";
import { PDFDocument, PDFName, type PDFEmbeddedPage, type PDFPage, type PDFRef } from "pdf-lib";
import { EmptyPageError, parseBounds, preparePage, type Page } from "../vendor/boox-notes-sync/handwriting";
import type { CloudObject } from "../vendor/boox-notes-sync/manifest";
import { templateOps, type NotebookBackgrounds } from "./backgrounds";
import { strokeOps, type PenOptions } from "./pens";
import { svgToOps } from "./svg";
import { pageTextBoxes, TextRenderer } from "./text";

export interface RenderInput {
  title: string;
  kind: "note" | "calendar";
  pageIds: string[];
  objects: CloudObject[];
  get: (key: string) => Promise<ArrayBuffer>;
  backgrounds?: NotebookBackgrounds;
  pen: PenOptions;
  warn: (message: string) => void;
  composite?: boolean;                          // infinite canvas: crop to ink, as the decoder does
  pageSizes?: Map<string, [number, number]>;    // sizes of pages without ink
}

export interface RenderResult { bytes: Uint8Array; pages: number; strokes: number }

export async function renderNotebook(input: RenderInput): Promise<RenderResult> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.setTitle(input.title); doc.setProducer("boox2pdf"); doc.setCreator("boox2pdf");
  const sources = new Map<string, PDFDocument>();     // imported PDFs, loaded once
  const embedded = new Map<string, PDFEmbeddedPage>(); // their pages, embedded once
  const images = new Map<string, PDFRef>();
  const unknownTemplates = new Set<string>();
  const forms = new Map<string, PDFRef | null>();   // SVG templates, one form XObject per file and page size
  // On firmware 4.x every notebook has virtual-page files; the decoder would
  // treat that as an infinite canvas and crop pages to their ink.
  const objects = input.composite ? input.objects : input.objects.filter(o => !o.key.includes("/virtual/page/pb/"));
  let strokes = 0;
  const text = new TextRenderer(doc);

  for (const pageId of input.pageIds) {
    let prepared: Page | null = null;
    try { prepared = await preparePage(objects, input.kind, pageId, input.get); }
    catch (e) { if (!(e instanceof EmptyPageError) && !/has no handwriting data/.test(String(e))) throw e; }
    // Infinite-canvas pages are cropped to their ink: backgrounds would not line up.
    const composite = !!input.composite;
    const [width, height] = prepared ? [prepared.width, prepared.height] : input.pageSizes?.get(pageId) ?? await blankSize(input, pageId);
    const page = doc.addPage([width, height]);
    const bg = composite ? undefined : input.backgrounds?.pages.get(pageId);
    let ops = "";

    // Background file, in PDF's y-up coordinates.
    if (bg?.file) {
      try {
        if (bg.file.kind === "pdf") {
          const key = `${bg.file.file}#${bg.file.page}`;
          let emb = embedded.get(key);
          if (!emb) {
            let src = sources.get(bg.file.file);
            if (!src) { src = await PDFDocument.load(await fs.readFile(bg.file.file), { ignoreEncryption: true, updateMetadata: false }); sources.set(bg.file.file, src); }
            if (bg.file.page < src.getPageCount()) { emb = await doc.embedPage(src.getPage(bg.file.page)); embedded.set(key, emb); }
            else input.warn(`page ${pageId}: background PDF has no page ${bg.file.page + 1}`);
          }
          if (emb) {
            const s = Math.min(width / emb.width, height / emb.height);
            const name = xobject(page, emb.ref);
            ops += `q ${f(s)} 0 0 ${f(s)} ${f((width - emb.width * s) / 2)} ${f(height - emb.height * s)} cm /${name} Do Q\n`;
          }
        } else {
          let ref = images.get(bg.file.file);
          if (!ref) {
            const bytes = await fs.readFile(bg.file.file);
            ref = (bg.file.kind === "png" ? await doc.embedPng(bytes) : await doc.embedJpg(bytes)).ref;
            images.set(bg.file.file, ref);
          }
          ops += `q ${f(width)} 0 0 ${f(height)} 0 0 cm /${xobject(page, ref)} Do Q\n`;
        }
      } catch (e) { input.warn(`page ${pageId}: could not draw background (${e instanceof Error ? e.message : String(e)})`); }
    }

    // SVG template artwork, drawn once per notebook as a form XObject.
    if (bg?.svg) {
      const key = `${bg.svg}|${width}x${height}`;
      if (!forms.has(key)) {
        try {
          const states: Record<string, unknown> = {}; let count = 0;
          const r = svgToOps(await fs.readFile(bg.svg, "utf8"), o => { const name = `G${count++}`; states[name] = doc.context.obj({ Type: "ExtGState", CA: o, ca: o }); return name; });
          if (r.skipped.length) input.warn(`template ${bg.svg.split("/").pop()}: skipped ${r.skipped.join(", ")}`);
          const [vx, vy, vw, vh] = r.viewBox;
          const content = `1 0 0 -1 0 ${f(height)} cm ${f(width / vw)} 0 0 ${f(height / vh)} ${f(-vx * width / vw)} ${f(-vy * height / vh)} cm\n${r.ops}`;
          const stream = doc.context.stream(deflateSync(Buffer.from(content, "latin1")), {
            Type: "XObject", Subtype: "Form", BBox: [0, 0, width, height], Filter: "FlateDecode",
            Resources: doc.context.obj({ ExtGState: doc.context.obj(states as never) }),
          });
          forms.set(key, doc.context.register(stream));
        } catch (e) { input.warn(`template ${bg.svg.split("/").pop()}: ${e instanceof Error ? e.message : String(e)}`); forms.set(key, null); }
      }
      const ref = forms.get(key);
      if (ref) ops += `q /${xobject(page, ref)} Do Q\n`;
    }

    // Everything else in BOOX's y-down page units.
    ops += `q 1 0 0 -1 0 ${f(height)} cm 1 J 1 j\n`;
    if (bg?.template) {
      const t = templateOps(bg.template, width, height);
      if (t.known) ops += t.ops; else unknownTemplates.add(bg.template.name);
    }
    if (prepared) {
      const gsCache = new Map<string, string>();
      const gs = (opacity: number, blend?: "Multiply") => {
        const k = `${opacity.toFixed(3)}|${blend ?? ""}`;
        let name = gsCache.get(k);
        if (!name) {
          const dict = doc.context.obj({ Type: "ExtGState", CA: opacity, ca: opacity, ...(blend ? { BM: blend } : {}) });
          name = page.node.newExtGState("GS", doc.context.register(dict)).toString().slice(1);
          gsCache.set(k, name);
        }
        return name;
      };
      for (const stroke of prepared.strokes) {
        const o = strokeOps(stroke, prepared.styles.get(stroke.id), gs, input.pen);
        if (o) { ops += o; strokes++; }
      }
    }
    // Text boxes, on top. Only those whose #points entry is still live.
    try {
      const live = prepared ? new Set(prepared.strokes.map(s => s.id)) : null;
      for (const box of await pageTextBoxes(objects, pageId, input.get)) if (!live || live.has(box.id)) ops += await text.ops(page, box);
    } catch (e) { input.warn(`page ${pageId}: could not draw text boxes (${e instanceof Error ? e.message : String(e)})`); }
    ops += "Q\n";
    // Native zlib: much faster than the pure-JS deflate inside pdf-lib.
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.stream(deflateSync(Buffer.from(ops, "latin1")), { Filter: "FlateDecode" })));
  }
  if (text.replaced) input.warn(`${text.replaced} characters in text boxes are outside the built-in PDF fonts and were replaced with "?"`);
  for (const t of unknownTemplates) input.warn(`template "${t}" is not known yet; drawn without it`);
  if (!input.pageIds.length) doc.addPage([1860, 2480]);
  return { bytes: await doc.save({ useObjectStreams: true }), pages: input.pageIds.length, strokes };
}

const f = (v: number) => String(Math.round(v * 1000) / 1000);
const xobject = (page: PDFPage, ref: PDFRef) => page.node.newXObject("X", ref).toString().slice(1);

async function blankSize(input: RenderInput, pageId: string): Promise<[number, number]> {
  const pm = input.objects.find(o => o.key.endsWith(`/pageModel/pb/${pageId}`));
  if (pm) { try { return parseBounds(await input.get(pm.key)); } catch { /* default */ } }
  return [1860, 2480];
}
