// Image fills in SVG and PDF export (src/doc/render/svg.ts, src/export.ts embedImages, pdfFromSvgs). Screenshots pasted
// from a browser are image fills on rectangles, stored in the media folder (WebP, large PNG); the SVG walker skipped the
// fill's wrapper, so they were missing from SVG and PDF files with no warning. Needs a Chromium; skipped without one.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { exportTargets, pdfFromSvgs, shutdownRenderer } from "../src/doc/render/index.ts";
import { embedImages, encodePng } from "../src/export.ts";
import { tmpDir } from "./helpers.ts";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = tmpDir("export-images");
fs.mkdirSync(path.join(dir, "media"), { recursive: true });
fs.copyFileSync(path.join(root, "src/paper/thumbs/dithering--bugs.webp"), path.join(dir, "media/pasted-image-1a2b3c4d5e.webp"));
const W = 900, H = 1950, data = Buffer.alloc(W * H * 4);
for (let i = 0; i < W * H; i++) data.set([(i * 7) & 255, (i >> 5) & 255, (i * 13) & 255, 255], i * 4);
fs.writeFileSync(path.join(dir, "media/screen-5e4d3c2b1a.png"), encodePng({ width: W, height: H, channels: 4, data } as any));

const rect = (id: string, x: number, url: string, more: Record<string, unknown> = {}) =>
  ({ type: "rectangle", id, name: id, x, y: 0, width: 100, height: 200, cornerRadius: 12, fill: { type: "image", url, ...more } });
const doc: any = {
  version: "2.21",
  children: [
    { type: "frame", id: "F", x: 0, y: 0, width: 560, height: 220, fill: "#ffffff", layout: "none", children: [
      rect("webp", 0, "media/pasted-image-1a2b3c4d5e.webp"),
      rect("png", 110, "media/screen-5e4d3c2b1a.png", { mode: "fit" }),
      rect("crop", 220, "media/screen-5e4d3c2b1a.png", { mode: "crop", crop: { x: -0.5, y: 0, width: 2, height: 1 } }),
      rect("tile", 330, "media/pasted-image-1a2b3c4d5e.webp", { mode: "tile", scale: 0.25 }),
      rect("turned", 440, "media/screen-5e4d3c2b1a.png", { rotation: 90 }),
    ] },
    { type: "frame", id: "G", x: 0, y: 400, width: 220, height: 220, layout: "none", children: [
      rect("gone", 0, "media/missing-0000000000.png"),
      rect("remote", 110, "http://127.0.0.1:9/shot.png"),
    ] },
  ],
};
const file = path.join(dir, "t.canvas.json");
fs.writeFileSync(file, JSON.stringify(doc));

after(() => {
  try { shutdownRenderer(); } catch {}
});

function shots(t: { skip: (m: string) => void }, ids: string[]) {
  try {
    return exportTargets(doc.children, { doc, file, warnings: [] } as any, ids.map((id) => ({ id, format: "svg" as const })));
  } catch (e) {
    if (/chrom|browser|executable|launch/i.test((e as Error).message)) { t.skip("no Chromium here"); return null; }
    throw e;
  }
}

test("pasted screenshots (WebP, a large PNG; fill, fit, crop, tile, turned) are in the SVG and the PDF", async (t) => {
  const s = shots(t, ["F"]);
  if (!s) return;
  const svg = s[0].svg!;
  assert.deepEqual(s[0].warnings, []);
  for (const id of ["webp", "png", "crop", "turned"]) {
    const layer = new RegExp(`data-layer="${id}">(.*?)</g></g>`).exec(svg);
    assert.ok(layer && /<image href="file:/.test(layer[1]), `${id} has its image: ${layer?.[1].slice(0, 200)}`);
  }
  assert.match(svg, /<pattern [^>]*width="(\d+(\.\d+)?)"[^>]*><image href="file:[^"]+\.webp"/, "the tiled fill is a pattern");
  assert.match(svg, /data-layer="turned"><g clip-path="url\(#c\d+\)"><g transform="translate\([^)]+\) matrix\(0 1 -1 0 -100 -50\)[^"]*"><image [^>]*x="50" y="100" width="200" height="100"/, "the turned image keeps its quarter turn");
  const warnings: string[] = [];
  const embedded = await embedImages(svg, warnings);
  assert.deepEqual(warnings, []);
  assert.doesNotMatch(embedded, /href="file:/);
  assert.match(embedded, /href="data:image\/webp;base64,/);
  const [pdf] = pdfFromSvgs([{ svg: embedded, width: s[0].rect.width, height: s[0].rect.height }]);
  const images = pdf.toString("latin1").match(/\/Subtype\s*\/Image/g) ?? [];
  assert.ok(images.length >= 2, `image XObjects in the PDF: ${images.length}`);
});

test("an image that cannot be loaded is named in the warnings, not dropped silently", async (t) => {
  const s = shots(t, ["G"]);
  if (!s) return;
  const w = s[0].warnings ?? [];
  assert.ok(w.some((m) => m.includes('"gone"') && m.includes("missing-0000000000.png")), w.join("\n"));
  assert.ok(w.some((m) => m.includes('"remote"') && m.includes("http://127.0.0.1:9/shot.png")), w.join("\n"));
  const warnings: string[] = [];
  await embedImages('<svg><image href="http://127.0.0.1:9/shot.png"/></svg>', warnings);
  assert.match(warnings[0] ?? "", /the image http:\/\/127\.0\.0\.1:9\/shot\.png could not be embedded/);
});
