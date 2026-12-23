import assert from "node:assert/strict";
import { after, test } from "node:test";
import { validateNode, type DocNode } from "../cloud/core/schema.ts";
import { applyAction, isReject } from "../cloud/core/files/apply.ts";
import { DocTree } from "../src/cloud-files-tree.ts";
import { makeAction } from "../src/cloud-files-ops.ts";
import { copyNodes, pasteNodes } from "../src/structure.ts";
import { exportTargets, shutdownRenderer, type CanvasDoc } from "../src/engine.ts";
import { applyPeerPreviews } from "../src/page/presence-client.js";
import { boardsOf } from "../src/boards.ts";
import { STICKERS, TRAY_STICKERS, stickerArt } from "../src/page/whiteboard-model.js";

const sticky: DocNode = { id: "note", type: "sticky", color: "yellow", width: 184, height: 184, content: "Draft",
  spans: [{ start: 0, end: 5, fontWeight: "700" }], author: { name: "Anna", id: "person" }, showAuthor: true, autoHeight: true };
const sticker: DocNode = { id: "seal", type: "sticker", kind: "love", on: { layer: "note", x: 0.9, y: 0.1 }, by: { name: "Anna", id: "person" } };

test("board metadata includes frames with enabled sticky descendants", () => {
  const doc: CanvasDoc = { children: [
    { id: "board", type: "frame", children: [
      { id: "nested", type: "frame", children: [{ ...sticky }] },
      { id: "disabled", type: "frame", enabled: false, children: [{ ...sticky, id: "hidden-note" }] },
      { id: "empty", type: "frame", children: [{ ...sticky, id: "disabled-note", enabled: false }] },
    ] },
    { ...sticky, id: "loose" },
  ] };
  assert.deepEqual(boardsOf(doc).map(board => board.stickyScopes), [["board", "nested"], ["loose"]]);
});

test("sticker art scales, draws its mark raised, and keeps each copy's gradients apart", () => {
  const art = stickerArt("agree", 84, "a/b");
  assert.match(art, /width="84" height="84"/);
  assert.equal(art.match(/d="M5 13 9 17 19 7"/g)?.length, 4, "three layers of depth under the face");
  const ids = [...art.matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 5);
  assert.ok(ids.every((id) => id.startsWith("st-a_b-agree-")));
  for (const [, used] of art.matchAll(/url\(#([^)]+)\)/g)) assert.ok(ids.includes(used), used);
});

test("the tray offers Agree, Disagree and Explain this, and glyphs name their kind for the app's SF Symbols", () => {
  assert.deepEqual(TRAY_STICKERS.map((kind) => STICKERS[kind].label), ["Agree", "Disagree", "Explain this"]);
  assert.deepEqual(TRAY_STICKERS.map((kind) => STICKERS[kind].key), ["a", "d", "e"]);
  assert.match(stickerArt("question"), /data-kind="question"/);
  assert.match(stickerArt("nope"), /data-kind="agree"/);
});

test("a Disagree sticker with an X sits next to Agree, and each letter and number shortcut picks one sticker", () => {
  assert.deepEqual(Object.keys(STICKERS).slice(0, 2), ["agree", "disagree"]);
  assert.match(stickerArt("disagree"), /d="M18 6 6 18M6 6l12 12"/);
  assert.deepEqual(validateNode({ ...sticker, kind: "disagree" }), []);
  const keys = Object.values(STICKERS).map((art) => art.key);
  const numbers = Object.keys(STICKERS).map((_, i) => String(i + 1));
  Object.values(STICKERS).forEach((art, i) => {
    assert.equal(keys.filter((k) => k === art.key).length, 1, art.label);
    assert.ok(art.key === numbers[i] || !numbers.includes(art.key), `${art.label}: key ${art.key} is another sticker's number`);
  });
});

test("whiteboard nodes validate through the shared document schema", () => {
  assert.deepEqual(validateNode(sticky), []);
  assert.deepEqual(validateNode(sticker), []);
  assert.match(validateNode({ ...sticker, on: { layer: "note", x: 3, y: 0 } }).join(), /fractions/);
  assert.match(validateNode({ ...sticky, author: { name: "Anna" } }).join(), /author/);
});

test("peer typing updates a sticky preview without editing the original", () => {
  const draft = structuredClone(sticky);
  assert.equal(applyPeerPreviews(draft, [{ editing: { id: "note", text: "Draft in progress" } }]), true);
  assert.equal(draft.content, "Draft in progress");
  assert.equal(sticky.content, "Draft");
});

test("the Cloud applies the regular insert, set and text actions to a whiteboard", () => {
  const tree = new DocTree({ children: [] });
  const inserted = applyAction(tree, makeAction([
    { k: "insert", parent: null, after: null, node: sticky },
    { k: "insert", parent: null, after: sticky.id!, node: sticker },
  ]));
  assert.ok(!isReject(inserted), JSON.stringify(inserted));
  const edited = applyAction(tree, makeAction([
    { k: "set", id: sticky.id!, props: { showAuthor: { v: false }, color: { v: "blue" } } },
    { k: "text", id: sticky.id!, baseSeq: 0, from: 5, del: 0, ins: " together" },
    { k: "set", id: sticker.id!, props: { on: { v: { layer: sticky.id!, x: 0.8, y: 0.2 } } } },
  ]));
  assert.ok(!isReject(edited), JSON.stringify(edited));
  assert.equal(tree.node(sticky.id!)?.props.content, "Draft together");
  assert.equal(tree.node(sticky.id!)?.props.showAuthor, false);
  assert.deepEqual(tree.node(sticker.id!)?.props.on, { layer: sticky.id!, x: 0.8, y: 0.2 });
});

test("copying a note with its sticker retargets it to the pasted note", () => {
  const file = "/tmp/whiteboard.canvas.json";
  const doc = { children: [structuredClone(sticky), structuredClone(sticker)] };
  const payload = copyNodes(doc, [sticky.id!, sticker.id!], {}, file);
  const result = pasteNodes(doc, payload, { parent: null }, file);
  const pasted = doc.children.filter((node) => result.select.includes(node.id!));
  const note = pasted.find((node) => node.type === "sticky")!;
  const seal = pasted.find((node) => node.type === "sticker")!;
  assert.notEqual(note.id, sticky.id);
  assert.equal(note.content, sticky.content);
  assert.deepEqual(note.spans, sticky.spans);
  assert.deepEqual(seal.on, { layer: note.id, x: 0.9, y: 0.1 });
});

after(shutdownRenderer);
test("SVG exports the authored note and each sticker on it, including either sticker by id", () => {
  const board: DocNode = { type: "frame", id: "board", layout: "none", width: 400, height: 400, children: [
    { ...sticky, x: 60, y: 80 }, sticker, { ...sticker, id: "another", by: { name: "Ben", id: "ben" } },
  ] };
  const doc: CanvasDoc = { children: [board] };
  const [all, first, second] = exportTargets([board], { doc, file: "/tmp/whiteboard.canvas.json" }, [
    { id: "board", format: "svg" }, { id: sticker.id!, format: "svg" }, { id: "another", format: "svg" },
  ]);
  assert.match(all.svg!, /Draft/);
  assert.match(all.svg!, /Anna/);
  assert.match(all.svg!, /Love it/);
  assert.match(first.svg!, /M20\.8 9\.3c0 4\.2/);
  assert.equal(all.svg!.match(/data-kind="love"/g)?.length, 2);
  assert.equal(first.rect.width, 42);
  assert.equal(second.rect.pageX, first.rect.pageX);
  assert.match(second.svg!, /data-kind="love"/);
});

test("sticker updates preserve required fields and whiteboard attribution cannot be replaced", () => {
  const tree = new DocTree({ children: [structuredClone(sticky), structuredClone(sticker)] });
  for (const [node, key] of [[sticky, "author"], [sticker, "by"]] as const) {
    const set = (value: import("../cloud/protocol-files.ts").Val, id = "person") =>
      applyAction(tree, makeAction([{ k: "set", id: node.id!, props: { [key]: value } }]), { by: { id } });
    assert.ok(isReject(set({ v: { id: "ben", name: "Ben" } })));
    assert.ok(isReject(set({ v: { id: "person", name: "Other name" } })));
    assert.ok(!isReject(set(null, "ben")));
    assert.ok(isReject(set({ v: node[key]! }, "ben")));
    assert.ok(!isReject(set({ v: node[key]! })));
  }
  for (const key of ["kind", "on"]) {
    assert.ok(isReject(applyAction(tree, makeAction([{ k: "set", id: "seal", props: { [key]: null } }]))));
    assert.deepEqual(tree.node("seal")!.props[key], sticker[key]);
  }
});
