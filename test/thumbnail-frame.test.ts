// The file's thumbnail board (src/thumbnail-frame.ts): one board marked in its metadata, set and cleared through
// POST /api/thumbnail-frame in one undo step, a ready-made board at the card's size with its safe area as guides,
// the mark in the board list the app reads, and the mark as a Cloud action a Cloud's own apply accepts.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, describe, test } from "node:test";
import { tmpDir } from "./helpers.ts";
import { firstBoards, overviewDoc, OVERVIEW_ID, CANVAS_BG } from "../src/thumbnail-overview.ts";
import { CARD, pictureScale, validPicturePath, markThumbnail, safeGuides, thumbnailBoard, thumbnailFrameOf, withThumbnail } from "../src/thumbnail-frame.ts";
import { boardsOf } from "../src/boards.ts";
import { docFileOps } from "../src/cloud-files-ops.ts";
import { DocTree } from "../src/cloud-files-tree.ts";
import { applyAction, isReject } from "../cloud/core/files/apply.ts";
import { validateNode } from "../cloud/core/schema.ts";

const frame = (id: string, extra: Record<string, unknown> = {}) => ({ type: "frame", id, name: id, x: 0, y: 0, width: 400, height: 300, layout: "none", children: [], ...extra });

describe("thumbnail frame: pure", () => {
  test("the mark sits in metadata next to other keys, and leaves no empty metadata behind", () => {
    assert.deepEqual(withThumbnail(undefined, true), { type: "canvas", canvasThumbnail: true });
    assert.deepEqual(withThumbnail({ type: "canvas", canvasGuides: [] }, true), { type: "canvas", canvasGuides: [], canvasThumbnail: true });
    assert.equal(withThumbnail({ type: "canvas", canvasThumbnail: true }, false), null);
    assert.deepEqual(withThumbnail({ type: "canvas", canvasThumbnail: true, other: 1 }, false), { type: "canvas", other: 1 });
  });

  test("one board at a time: marking one clears the other; null clears all; a layer or a missing id is refused", () => {
    const doc: any = { children: [frame("A", { metadata: { type: "canvas", canvasThumbnail: true } }), frame("B", { children: [{ type: "rectangle", id: "R", width: 1, height: 1 }] })] };
    assert.equal(thumbnailFrameOf(doc), "A");
    const ops = markThumbnail(doc, "B");
    assert.deepEqual(ops.map((o) => o.id).sort(), ["A", "B"]);
    assert.equal(thumbnailFrameOf(doc), "B");
    assert.equal(doc.children[0].metadata, undefined, "A's metadata is gone, nothing else was in it");
    assert.deepEqual(markThumbnail(doc, "B"), [], "marking it again changes nothing");
    assert.throws(() => markThumbnail(doc, "R"), /not a board/);
    assert.throws(() => markThumbnail(doc, "nope"), /No board/);
    markThumbnail(doc, null);
    assert.equal(thumbnailFrameOf(doc), null);
  });

  test("a hidden board is not the thumbnail", () => {
    assert.equal(thumbnailFrameOf({ children: [frame("A", { enabled: false, metadata: { canvasThumbnail: true } })] } as any), null);
  });

  test("the ready-made board is the card: 1.6:1, 480 x 300, guides 28 px in, already marked, a valid frame", () => {
    assert.equal(CARD.width / CARD.height, CARD.ratio);
    const n = thumbnailBoard("Thumbnail", { x: 10, y: 20 });
    assert.equal(n.width, 480);
    assert.equal(n.height, 300);
    assert.deepEqual((n.metadata as any).canvasGuides, [{ axis: "x", at: 28 }, { axis: "x", at: 452 }, { axis: "y", at: 28 }, { axis: "y", at: 272 }]);
    assert.deepEqual(safeGuides(), (n.metadata as any).canvasGuides);
    assert.equal((n.metadata as any).canvasThumbnail, true);
    assert.deepEqual(validateNode({ ...n, id: "T" }), []);
  });

  test("the board list tells the app which board is the thumbnail", () => {
    const list = boardsOf({ children: [frame("A"), frame("B", { metadata: { type: "canvas", canvasThumbnail: true } })] } as any);
    assert.equal(list.find((b) => b.id === "A")?.thumbnail, undefined);
    assert.equal(list.find((b) => b.id === "B")?.thumbnail, true);
  });

  test("over a Cloud: the mark travels as property sets a Cloud's own apply accepts", () => {
    const before: any = { children: [frame("A", { metadata: { type: "canvas", canvasThumbnail: true } }), frame("B")] };
    const next = structuredClone(before);
    const ops = markThumbnail(next, "B");
    const file = docFileOps(before, ops);
    assert.ok(file.every((o) => o.k === "set"), JSON.stringify(file));
    const tree = new DocTree(structuredClone(before));
    assert.ok(!isReject(applyAction(tree, { id: "thumb", ops: file })));
    assert.equal(thumbnailFrameOf(tree.doc as any), "B");
  });
});

describe("the default card picture: the page's first boards, fitted", () => {
  // Two boards side by side 40 apart, a third far right, a hidden one.
  const page = () => ({ children: [frame("L", { x: 0 }), frame("M", { x: 440 }), frame("R", { x: 3000 }), frame("Off", { x: 9000, enabled: false })] }) as any;

  test("the first boards move into one frame of the card's shape, whole and centred, their arrangement kept", () => {
    const doc = page();
    const o = overviewDoc(doc, ["L", "M", "R"])!;
    assert.equal(o.id, OVERVIEW_ID);
    assert.ok(Math.abs(o.width / o.height - 1.6) < 0.01, `${o.width} x ${o.height}`);
    const f = o.doc.children.find((n: any) => n.id === OVERVIEW_ID) as any;
    assert.equal(f.fill, CANVAS_BG);
    assert.equal(f.clip, true);
    assert.deepEqual(f.children.map((n: any) => n.id), ["L", "M"], "R is too far to keep the picture readable");
    const [l, m] = f.children;
    assert.equal(m.x - l.x, 440);
    assert.ok(Math.abs(l.x - (o.width - (m.x + 400))) < 1, "centred left to right");
    assert.ok(l.x > 0 && m.x + 400 < o.width, "nothing cut at either side");
    assert.ok(Math.abs(l.y - (o.height - 300) / 2) < 1, "centred top to bottom");
    // Moved, not copied: every id once; boards left out stay at the top level; the document itself is untouched.
    const ids: string[] = [];
    const walk = (n: any) => { if (n.id) ids.push(n.id); (n.children ?? []).forEach(walk); };
    o.doc.children.forEach(walk);
    assert.equal(new Set(ids).size, ids.length);
    assert.ok(o.doc.children.some((n: any) => n.id === "R") && o.doc.children.some((n: any) => n.id === "Off"));
    assert.equal(doc.children.length, 4);
    assert.equal(doc.children[0].x, 0);
  });

  test("a long row of boards shows its start large, not the whole row tiny", () => {
    const row = { children: Array.from({ length: 20 }, (_, i) => frame(`B${i}`, { x: (i - 5) * 900, y: i % 3 * 10, width: 800, height: 600 })) } as any;
    const o = overviewDoc(row, [])!;
    const shown = (o.doc.children.find((n: any) => n.id === OVERVIEW_ID) as any).children.map((n: any) => n.id);
    assert.equal(shown[0], "B0", "the leftmost board of the top row comes first");
    assert.ok(shown.length >= 1 && shown.length <= 4, shown.join());
    assert.ok(o.width <= 2 * 800 * 1.2, `the picture spans ${o.width}, a couple of boards at most`);
    const all = firstBoards(row.children.map((n: any) => ({ ...n, w: n.width, h: n.height })));
    assert.ok(all.length <= 4);
    assert.deepEqual(firstBoards([{ x: 0, y: 0, w: 10, h: 10 }]).length, 1);
  });

  test("a tall page fits by its height; no list means the visible boards; nothing to draw is null", () => {
    const tall = overviewDoc({ children: [frame("A", { height: 5000 })] } as any, [])!;
    assert.ok(tall.height >= 5000 && Math.abs(tall.width / tall.height - 1.6) < 0.01);
    assert.equal(overviewDoc(page(), [])!.doc.children.find((n: any) => n.id === OVERVIEW_ID)!.children!.length, 2);
    assert.equal(overviewDoc({ children: [] } as any, []), null);
    assert.equal(overviewDoc(page(), ["Off"]), null);
  });

  test("the board picture's scale and where a picture may be written", () => {
    assert.equal(pictureScale(480), 2);
    assert.equal(pictureScale(100), 4);
    assert.equal(pictureScale(100000), 0.1);
    assert.equal(pictureScale(undefined), 2);
    assert.ok(validPicturePath("/Users/you/Library/Application Support/Canvas/thumbnails/ab.png"));
    for (const p of ["/etc/ab.png", "thumbnails/ab.png", "/x/thumbnails/ab.jpg", "/x/thumbnails/../thumbnails/ab.png", 5]) assert.ok(!validPicturePath(p), String(p));
  });
});

describe("thumbnail frame: the route", () => {
  const dir = tmpDir("thumbnail-frame");
  process.env.CANVAS_ROOTS = dir;
  process.env.CANVAS_STATE_DIR = path.join(dir, "state-home");
  let base = "";
  let server: any;
  after(() => {
    server?.closeAllConnections();
    server?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const make = (name: string) => {
    const p = path.join(dir, `${name}.canvas.json`);
    fs.writeFileSync(p, JSON.stringify({ version: "2.21", children: [frame("A"), frame("B", { x: 500 })] }, null, 2));
    return fs.realpathSync(p);
  };
  const q = (file: string) => `?file=${encodeURIComponent(file)}`;
  async function call(method: string, p: string, body?: unknown) {
    if (!server) {
      const { startServer } = await import("../src/server.ts");
      server = await startServer(0);
      base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    }
    const r = await fetch(base + p, { method, headers: { "content-type": "application/json", "x-canvas": "1" }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, body: (await r.json().catch(() => null)) as any };
  }
  const onDisk = (file: string) => JSON.parse(fs.readFileSync(file, "utf8"));
  const marked = (file: string) => thumbnailFrameOf(onDisk(file));

  test("set, move to another board, clear: each one undo step", async () => {
    const file = make("set");
    await call("GET", `/api/doc${q(file)}`);
    assert.equal((await call("POST", "/api/thumbnail-frame", { file, id: "A" })).status, 200);
    assert.equal(marked(file), "A");
    assert.equal((await call("GET", `/api/thumbnail-frame${q(file)}`)).body.id, "A");
    assert.equal((await call("POST", "/api/thumbnail-frame", { file, id: "B" })).status, 200);
    assert.equal(marked(file), "B");
    assert.equal(onDisk(file).children[0].metadata, undefined, "only one board holds it");
    assert.equal((await call("POST", `/api/history/undo${q(file)}`)).status, 200);
    assert.equal(marked(file), "A", "one undo puts the mark back on A");
    assert.equal((await call("POST", "/api/thumbnail-frame", { file, id: null })).status, 200);
    assert.equal(marked(file), null);
  });

  test("a layer, a missing board and a bad body are refused", async () => {
    const file = make("refuse");
    assert.equal((await call("POST", "/api/thumbnail-frame", { file, id: "nope" })).status, 404);
    assert.equal((await call("POST", "/api/thumbnail-frame", { file, id: 5 })).status, 400);
    assert.equal((await call("POST", "/api/thumbnail-frame", { file, render: "/etc/x.png" })).status, 400, "a picture goes only into a thumbnails folder");
    assert.equal(marked(file), null);
  });

  test("add: a card-sized board with its guides, placed clear of the others, becomes the only thumbnail; one undo takes it all back", async () => {
    const file = make("add");
    await call("GET", `/api/doc${q(file)}`);
    await call("POST", "/api/thumbnail-frame", { file, id: "A" });
    const r = await call("POST", "/api/thumbnail-frame", { file, add: true });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const doc = onDisk(file);
    const n = doc.children.find((c: any) => c.id === r.body.id);
    assert.equal(n.width, 480);
    assert.equal(n.height, 300);
    assert.ok(n.x >= 900, `right of the other boards, at ${n.x}`);
    assert.equal(n.metadata.canvasGuides.length, 4);
    assert.equal(marked(file), r.body.id);
    assert.equal(doc.children[0].metadata, undefined, "A lost the mark");
    assert.equal((await call("POST", `/api/history/undo${q(file)}`)).status, 200);
    const back = onDisk(file);
    assert.equal(back.children.some((c: any) => c.id === r.body.id), false, "the board is gone");
    assert.equal(thumbnailFrameOf(back), "A", "and A is the thumbnail again");
  });
});
