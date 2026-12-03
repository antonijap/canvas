// What a share link publishes (src/share-render.ts): each board as a PNG plus an opaque map of its layers. Boxes are the
// drawn descendants in paint order, clipped to the board, as fractions of it; hidden layers are absent; remote
// resources and files outside the package are never fetched. The Chromium-backed cases skip without one.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, test } from "node:test";
import { exportTargets, layerRects, shutdownRenderer } from "../src/doc/render/index.ts";
import { documentHtml } from "../src/doc/render/html.ts";
import { buildIndex, expand } from "../src/engine.ts";
import { boxesFor, shareScale, type RenderedFile } from "../src/share-render.ts";
import { tmpDir } from "./helpers.ts";
import { CF_LIMITS } from "../cloud/protocol-share.ts";

after(() => { try { shutdownRenderer(); } catch {} });

const R = (x: number, y: number, w: number, h: number, pageX = x, pageY = y) => ({ x, y, width: w, height: h, pageX, pageY });

test("layer rects are the board's drawn descendants in paint order, relative to the board", () => {
  const rects = {
    B: R(0, 0, 400, 200, 100, 50),
    bg: R(0, 0, 400, 200, 100, 50),
    card: R(20, 20, 100, 80, 120, 70),
    label: R(10, 10, 40, 20, 130, 80),
    hidden: R(0, 0, 0, 0, 100, 50),
    "card/:count": R(0, 0, 16, 16, 120, 70),
    C: R(0, 0, 50, 50, 600, 50),
    x: R(0, 0, 50, 50, 600, 50),
  };
  const got = layerRects(rects, "B", ["bg", "card", "label", "hidden", "card/:count"]);
  assert.deepEqual(got.map((l) => l.id), ["bg", "card", "label"], "paint order, descendants of B only, no empty box, no pseudo layer");
  assert.deepEqual(got[1], { id: "card", x: 20, y: 20, width: 100, height: 80 });
  assert.deepEqual(got[2], { id: "label", x: 30, y: 30, width: 40, height: 20 });
});

test("layer rects are clipped to the board and a layer wholly outside is dropped", () => {
  const rects = {
    B: R(0, 0, 100, 100, 0, 0),
    wide: R(-50, 10, 300, 20, -50, 10),
    off: R(150, 10, 20, 20, 150, 10),
    above: R(10, -30, 20, 20, 10, -30),
    corner: R(90, 90, 40, 40, 90, 90),
  };
  assert.deepEqual(layerRects(rects, "B", ["wide", "off", "above", "corner"]).map((l) => [l.id, l.x, l.y, l.width, l.height]), [
    ["wide", 0, 10, 100, 20],
    ["corner", 90, 90, 10, 10],
  ]);
});

const file = (over: Partial<RenderedFile> = {}): RenderedFile => ({ id: "B", name: "Home", page: "Page 1", width: 800, height: 400, logicalW: 400, logicalH: 200, bytes: 10, data: "", layers: [], ...over });

test("boxes are fractions of the board with a rising z and ids that say nothing about the layer", () => {
  const { boards, map } = boxesFor([file({ layers: [{ id: "B/bg", x: 0, y: 0, width: 400, height: 200 }, { id: "B/card", x: 20, y: 40, width: 100, height: 50 }] })]);
  assert.deepEqual(boards[0].boxes.map((b) => [b.x, b.y, b.w, b.h, b.z]), [[0, 0, 1, 1, 1], [0.05, 0.2, 0.25, 0.25, 2]]);
  for (const b of boards[0].boxes) assert.match(b.l, /^l[1-9][0-9]*$/);
  assert.equal(new Set(boards[0].boxes.map((b) => b.l)).size, 2);
  assert.ok(!JSON.stringify(boards).includes("card"), "the public side has no layer name or node id");
  const card = map.find((m) => m.node === "B/card")!;
  assert.deepEqual([card.page, card.board, card.node], ["Page 1", "B", "B/card"]);
  assert.equal(card.l, boards[0].boxes[1].l);
});

test("ids are fresh for every version, and unique across the boards of one", () => {
  const layers = Array.from({ length: 12 }, (_, i) => ({ id: `B/n${i}`, x: i, y: 0, width: 5, height: 5 }));
  const f = [file({ layers }), file({ id: "C", name: "Next", layers: layers.map((l) => ({ ...l, id: l.id.replace("B/", "C/") })) })];
  const a = boxesFor(f), b = boxesFor(f);
  const ids = a.boards.flatMap((x) => x.boxes.map((y) => y.l));
  assert.equal(new Set(ids).size, 24);
  assert.deepEqual([...ids].sort(), Array.from({ length: 24 }, (_, i) => `l${i + 1}`).sort());
  assert.notDeepEqual(a.map.map((m) => m.l), b.map.map((m) => m.l), "a new version maps layers to new ids");
});

test("a board with more boxes than the cap keeps the largest, in paint order", () => {
  const cap = CF_LIMITS.free.layerBoxesPerBoard;
  const layers = Array.from({ length: cap + 10 }, (_, i) => ({ id: `B/n${i}`, x: 0, y: 0, width: i < 10 ? 1 : 50, height: i < 10 ? 1 : 50 }));
  const { boards, map } = boxesFor([file({ layers })]);
  assert.equal(boards[0].boxes.length, cap);
  assert.ok(map.every((m) => Number(m.node.slice(3)) >= 10), "the ten tiny ones were dropped");
  assert.ok(boards[0].boxes.every((b, i, all) => i === 0 || b.z > all[i - 1].z));
});

test("a picture is at most 4096 px and at most 2x", () => {
  assert.equal(shareScale({ width: 400, height: 200 }), 2);
  assert.equal(shareScale({ width: 8192, height: 100 }), 0.5);
  assert.ok(Math.round(10000 * shareScale({ width: 10000, height: 3000 })) <= 4096);
});

// ---- offline resources ----

const pkg = tmpDir("share-render");
fs.mkdirSync(path.join(pkg, "media"));
fs.writeFileSync(path.join(pkg, "media", "a.png"), "x");
fs.writeFileSync(path.join(path.dirname(pkg), "outside-secret.png"), "x");
const imgDoc = (url: string): any => ({ version: "2.21", children: [{ type: "frame", id: "F", x: 0, y: 0, width: 100, height: 100, children: [{ type: "rectangle", id: "R", x: 0, y: 0, width: 50, height: 50, fill: { type: "image", url } }] }] });
const html = (url: string, offline: boolean) => {
  const warnings: string[] = [];
  const doc = imgDoc(url);
  return { html: documentHtml(doc.children, { doc, baseDir: pkg, theme: {} as any, warnings, offline }), warnings };
};

test("offline: a web image is replaced, not fetched, and the person is told", () => {
  const off = html("https://tracker.example.com/pixel.png", true);
  assert.ok(!off.html.includes("tracker.example.com"));
  assert.ok(off.warnings.some((w) => /web image/.test(w)));
  assert.ok(html("https://tracker.example.com/pixel.png", false).html.includes("tracker.example.com"), "the normal render is unchanged");
});

test("offline: a file outside the package or through a link is replaced; one inside is kept", () => {
  assert.ok(html("media/a.png", true).html.includes("media/a.png"));
  const up = html("../outside-secret.png", true);
  assert.ok(!up.html.includes("outside-secret"));
  assert.ok(up.warnings.some((w) => /outside the file/.test(w)));
  const abs = html("file:///etc/hosts", true);
  assert.ok(!abs.html.includes("/etc/hosts"));
  fs.symlinkSync("/etc/hosts", path.join(pkg, "media", "link.png"));
  assert.ok(!html("media/link.png", true).html.includes("link.png"));
});

test("offline: no Google font stylesheet is linked", () => {
  const doc: any = { version: "2.21", children: [{ type: "frame", id: "F", x: 0, y: 0, width: 100, height: 100, children: [{ type: "text", id: "T", content: "Hi", fontFamily: "Lobster", x: 0, y: 0 }] }] };
  const make = (offline: boolean) => documentHtml(doc.children, { doc, baseDir: pkg, theme: {} as any, warnings: [], offline });
  assert.ok(make(false).includes("fonts.googleapis.com"));
  assert.ok(!make(true).includes("fonts.googleapis.com"));
});

// ---- with a real browser ----

test("exportTargets with layers: hidden layers are absent and the boxes follow the drawing", (t) => {
  const doc: any = { version: "2.21", children: [{ type: "frame", id: "B", x: 0, y: 0, width: 200, height: 100, fill: "#ffffff", layout: "none", children: [
    { type: "rectangle", id: "a", name: "Back", x: 0, y: 0, width: 200, height: 100, fill: "#eeeeee" },
    { type: "rectangle", id: "b", name: "Front", x: 20, y: 10, width: 60, height: 40, fill: "#ff0000" },
    { type: "rectangle", id: "c", name: "Secret", x: 100, y: 10, width: 60, height: 40, fill: "#00ff00", enabled: false },
    { type: "rectangle", id: "d", name: "Spill", x: 150, y: 50, width: 120, height: 80, fill: "#0000ff" },
  ] }] };
  let shots;
  try {
    const root = expand(buildIndex(doc), doc.children[0], []);
    shots = exportTargets([root], { doc, file: path.join(pkg, "d.canvas.json"), offline: true }, [{ id: "B", format: "png", scale: 1, layers: true }]);
  } catch (e) {
    if (/chrom|browser|executable|launch/i.test((e as Error).message)) return t.skip("no Chromium here");
    throw e;
  }
  const l = shots[0].layers!;
  assert.deepEqual(l.map((x) => x.id), ["a", "b", "d"], "paint order; the hidden Secret layer is not there");
  assert.deepEqual([l[1].x, l[1].y, l[1].width, l[1].height], [20, 10, 60, 40]);
  assert.deepEqual([l[2].x, l[2].y, l[2].width, l[2].height], [150, 50, 50, 50], "clipped to the board");
});

// ---- renderShare ----

import { renderShare } from "../src/share-render.ts";
import { createHash } from "node:crypto";

const fakeRun = (sizes: (id: string, pass: number) => number) => {
  let pass = 0;
  const seen: any[] = [];
  const run = async (_p: number, _f: string, req: any) => {
    seen.push(req.share);
    const files = req.share.boards.map((id: string) => {
      const bytes = sizes(id, pass);
      return { id, name: id, path: "", width: 800, height: 400, bytes, data: Buffer.alloc(bytes, 7).toString("base64"), logical: { width: 400, height: 200 }, layers: [{ id: `${id}/a`, x: 0, y: 0, width: 400, height: 200 }] };
    });
    pass++;
    return { files, warnings: [] };
  };
  return { run, seen };
};

test("renderShare lists the boards in order with sizes and checksums, and one map for the version", async () => {
  const { run, seen } = fakeRun(() => 100);
  const r = await renderShare({ port: 1, docFile: "/x/d.canvas", boards: [{ id: "B1", page: "p1", pageLabel: "Flows" }, { id: "B2", page: "p1", pageLabel: "Flows" }] }, run);
  assert.deepEqual(seen[0], { boards: ["B1", "B2"], maxSide: 4096, scaleMax: 2, shrink: {} });
  assert.deepEqual(r.manifest.map((m) => [m.n, m.pageLabel, m.w, m.h, m.logicalW, m.logicalH, m.bytes]), [[0, "Flows", 800, 400, 400, 200, 100], [1, "Flows", 800, 400, 400, 200, 100]]);
  assert.equal(r.manifest[0].sha256, createHash("sha256").update(r.pngs[0]).digest("hex"));
  assert.equal(r.layers.map.length, 2);
  assert.equal(r.layers.boards[1].n, 1);
});

test("a picture over the byte cap is drawn again smaller; one that never fits is refused", async () => {
  const cap = CF_LIMITS.free.pngBytes;
  const { run, seen } = fakeRun((id, pass) => (id === "B2" && pass < 2 ? cap + 1 : 100));
  const r = await renderShare({ port: 1, docFile: "/x/d.canvas", boards: [{ id: "B1", page: "p" }, { id: "B2", page: "p" }] }, run);
  assert.deepEqual(seen.map((s) => s.boards), [["B1", "B2"], ["B2"], ["B2"]]);
  assert.ok(Math.abs(seen[2].shrink.B2 - 0.49) < 1e-9);
  assert.deepEqual(r.manifest.map((m) => m.bytes), [100, 100]);
  const never = fakeRun(() => cap + 1);
  await assert.rejects(renderShare({ port: 1, docFile: "/x", boards: [{ id: "B1", page: "p" }] }, never.run), /too detailed/);
});

test("no boards, or more than the cap, is refused before anything is drawn", async () => {
  const { run, seen } = fakeRun(() => 1);
  await assert.rejects(renderShare({ port: 1, docFile: "/x", boards: [] }, run), /nothing to share/);
  await assert.rejects(renderShare({ port: 1, docFile: "/x", boards: Array.from({ length: 41 }, (_, i) => ({ id: `B${i}`, page: "p" })) }, run), /at most 40 boards/);
  assert.equal(seen.length, 0);
});

test("renderShare end to end: PNG pictures, opaque layer boxes and a private map, with no hidden layer", async (t) => {
  const doc: any = { version: "2.21", children: [{ type: "frame", id: "B", name: "Home", x: 0, y: 0, width: 200, height: 100, fill: "#ffffff", layout: "none", children: [
    { type: "rectangle", id: "a", name: "Back", x: 0, y: 0, width: 200, height: 100, fill: "#eeeeee" },
    { type: "rectangle", id: "b", name: "Hero", x: 20, y: 10, width: 60, height: 40, fill: "#ff0000" },
    { type: "rectangle", id: "c", name: "Secret", x: 100, y: 10, width: 60, height: 40, fill: "#00ff00", enabled: false },
  ] }] };
  const f = path.join(pkg, "share.canvas.json");
  fs.writeFileSync(f, JSON.stringify(doc));
  let r;
  try { r = await renderShare({ port: 1, docFile: f, boards: [{ id: "B", page: "main", pageLabel: "Main" }] }); }
  catch (e) {
    if (/chrom|browser|executable|launch/i.test((e as Error).message)) return t.skip("no Chromium here");
    throw e;
  }
  assert.deepEqual([r.manifest[0].w, r.manifest[0].h, r.manifest[0].logicalW, r.manifest[0].logicalH], [400, 200, 200, 100], "2x");
  assert.equal(r.pngs[0].subarray(1, 4).toString(), "PNG");
  assert.deepEqual(r.layers.map.map((m) => m.node).sort(), ["a", "b"], "the hidden layer is not offered");
  assert.ok(!JSON.stringify(r.layers.boards).includes("Hero"));
  const hero = r.layers.boards[0].boxes.find((b) => r.layers.map.find((m) => m.l === b.l)!.node === "b")!;
  assert.deepEqual([hero.x, hero.y, hero.w, hero.h], [0.1, 0.1, 0.3, 0.4]);
});
