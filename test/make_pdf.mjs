// Test helper: a 2-page "slides" PDF standing in for an imported document.
import { writeFileSync } from "node:fs";
import { PDFDocument, StandardFonts, rgb } from "pdf-lib";

const [file, title] = process.argv.slice(2);
const doc = await PDFDocument.create();
const font = await doc.embedFont(StandardFonts.Helvetica);
for (let i = 1; i <= 2; i++) {
  const page = doc.addPage([612, 792]);
  page.drawRectangle({ x: 40, y: 640, width: 532, height: 110, color: rgb(0.85, 0.9, 1) });
  page.drawText(`${title} – page ${i}`, { x: 60, y: 690, size: 28, font });
  for (let l = 0; l < 14; l++) page.drawText("Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod.", { x: 60, y: 580 - l * 36, size: 14, font, color: rgb(0.3, 0.3, 0.3) });
}
writeFileSync(file, await doc.save());
