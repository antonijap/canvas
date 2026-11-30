import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryRoom } from "../cloud/core/files/memory.ts";
import { Replica } from "../cloud/core/files/replica.ts";
import { buildSnapshot, compact } from "../cloud/core/files/snapshots.ts";
import { stateOf } from "../cloud/core/files/state.ts";

import { FILES_PROTOCOL, type Action, type FileOp } from "../cloud/protocol-files.ts";
import { FileRoom, type Conn } from "../cloud/core/files/room.ts";
import { envelopeFileOps } from "../src/cloud-files-ops.ts";

const file = "00000000-0000-4000-8000-000000000001";
const anna: Conn = { author: { id: "anna" }, role: "editor", protocol: 3 };
const ben = { ...anna, author: { id: "ben" } };
const pages = [{ id: "one", name: "One", boards: [] }, { id: "two", name: "Two", boards: [] }];
const envelope = (pages: unknown) => ({ widgets: [], extra: { pages } });
const color = (id: string, value: string | null): FileOp => ({ k: "pageBackground", id, value });
const rename: FileOp = { k: "page", id: "one", value: { v: { name: "Renamed" } } };
const read = (room: FileRoom) => JSON.parse(room.materialize().widgets).pages;
const hello = (room: FileRoom, protocol: number, since = 0) =>
  room.hello(anna, { type: "hello", protocol, file, epoch: 1, since, pending: [] });
let n = 0;
const edit = (room: FileRoom, conn: Conn, ops: FileOp[], baseSeq = room.meta().seq) =>
  room.submit(conn, { type: "actions", epoch: 1, actions: [{ id: `edit-${++n}`, epoch: 1, baseSeq, at: new Date(0).toISOString(), ops }] });
const apply = (...args: Parameters<typeof edit>) => {
  const result = edit(...args);
  assert.equal(result.replies[0].type, "ack", JSON.stringify(result.replies[0]));
  return result.applied[0];
};

test("a legacy meta.pages room keeps every page through a rename and a colour", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] });
  apply(room, anna, [{ k: "meta", key: "pages", value: { v: pages } }]);
  assert.equal(room.tree.pages(), null);
  const updated = [{ ...pages[0], name: "Renamed", background: "#123456" }, pages[1]];
  const ops = envelopeFileOps(envelope(pages), envelope(updated));
  assert.deepEqual(ops, [rename, color("one", "#123456")]);
  apply(room, anna, ops);
  assert.deepEqual(read(room), updated);
});

test("recolouring a page in a legacy list leaves its extra fields and siblings intact", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages: [{ ...pages[0], note: "Keep" }, pages[1]] });
  const before = read(room);
  const after = [before[0], { ...before[1], background: "#ABCDEF" }];
  const ops = envelopeFileOps(envelope(before), envelope(after));
  assert.deepEqual(ops, [color("two", "#ABCDEF")]);
  apply(room, anna, ops);
  assert.deepEqual(read(room), after);
});

test("a legacy client can edit pages and blocks a compound colour edit until it leaves", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  assert.equal(FILES_PROTOCOL, 3);
  assert.equal(hello(room, 2)[0].type, "welcome");
  const legacy: Conn = { ...ben, protocol: 2 };
  apply(room, legacy, [rename]);
  const blocked = edit(room, { ...anna, legacyPeer: true }, [color("one", "#123456"),
    { k: "page", id: "two", value: { v: { name: "Must wait" } } }]);
  assert.equal(blocked.applied.length, 0);
  assert.equal(blocked.replies[0].type === "reject" && blocked.replies[0].code, "legacy_peer");
  assert.deepEqual(read(room), [{ ...pages[0], name: "Renamed" }, pages[1]]);
  assert.equal(edit(room, legacy, [color("one", "#123456")]).applied.length, 0);
  apply(room, anna, [color("one", "#123456")]);
  assert.equal(edit(room, legacy, [rename]).applied.length, 0);
});

test("file replica negotiates version 2 on an older host and version 3 on a current host", () => {
  const room = memoryRoom(file);
  const replica = new Replica(anna.author, stateOf(room.tree), 0, 1);
  assert.equal(replica.hello(file, undefined).protocol, 2);
  assert.equal(replica.hello(file, FILES_PROTOCOL).protocol, 3);
});

test("concurrent page colours merge across pages and the last write wins on one page", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  const a = apply(room, anna, [color("one", "#123456")], 0);
  apply(room, ben, [color("two", "#ABCDEF")], 0);
  assert.deepEqual(read(room).map((p: { background?: string }) => p.background), ["#123456", "#ABCDEF"]);
  apply(room, ben, [color("one", "#ABCDEF")], 0);
  assert.equal(read(room)[0].background, "#ABCDEF");
  const refused = edit(room, anna, [{ ...color("one", null), if: a.id } as FileOp]);
  assert.equal(refused.applied.length, 0);
});

test("page deletion and reuse clear the colour, including for meta.pages replacements", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  apply(room, anna, [color("one", "#123456")]);
  apply(room, ben, [{ k: "page", id: "one", value: null }, rename]);
  assert.deepEqual(read(room), [pages[1], { ...pages[0], name: "Renamed" }]);

  apply(room, anna, [color("one", "#ABCDEF")]);
  apply(room, ben, [{ k: "meta", key: "pages", value: { v: [pages[1]] } }]);
  apply(room, ben, [{ k: "meta", key: "pages", value: { v: pages } }]);
  assert.deepEqual(read(room), pages);
});

test("a delayed colour cannot paint a page created with the same id", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  const base = room.meta().seq;
  apply(room, ben, [{ k: "page", id: "one", value: null }, rename]);
  const delayed = edit(room, anna, [color("one", "#123456")], base);
  assert.equal(delayed.replies[0].type === "reject" && delayed.replies[0].code, "conflict");
  assert.equal(read(room)[1].background, undefined);
  apply(room, anna, [color("one", "#ABCDEF")]);
  assert.equal(read(room)[1].background, "#ABCDEF");
});

test("a colour can follow a local page creation before the room has confirmed it", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  const replica = new Replica(anna.author, stateOf(room.tree), 0, 1);
  const created = replica.propose([{ k: "page", id: "third", value: { v: { name: "Third" } } }]);
  const colored = replica.propose([color("third", "#123456")]);
  assert.ok(!("reject" in created) && !("reject" in colored));
  assert.equal(created.baseSeq, colored.baseSeq);
  for (const action of [created, colored]) {
    const sent = room.submit(anna, { type: "actions", epoch: 1, actions: [action] });
    assert.equal(sent.replies[0].type, "ack", JSON.stringify(sent.replies[0]));
  }
  assert.equal(read(room)[2].background, "#123456");
});

test("a version 2 reader gets an upgrade error before any version 3 log replay or snapshot", async () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  await buildSnapshot(room);
  const applied = apply(room, anna, [color("one", "#123456")]);
  const expected = [{ ...pages[0], background: "#123456" }, pages[1]];
  const live = hello(room, 3);
  assert.deepEqual(live.at(-1), { type: "applied", actions: [applied] });
  const assertOldReader = (from: number) => {
    const replies = hello(room, 2, from);
    assert.deepEqual(replies.map(m => m.type), ["error"]);
    assert.equal(replies[0].type === "error" && replies[0].code, "update");
  };
  assertOldReader(0);
  await buildSnapshot(room);
  compact(room);
  assertOldReader(room.meta().seq);
  const replica = new Replica(ben.author, stateOf(room.tree), 0, 0);
  const responses = room.hello(ben, replica.hello(file, 3));
  for (const msg of responses) await replica.receive(msg, room.objects);
  assert.deepEqual(replica.tree.state().pages, expected);
  apply(room, anna, [color("one", null)]);
  await buildSnapshot(room);
  const reopened = new FileRoom({ store: room.store, objects: room.objects, file, roles: "socket" });
  assert.deepEqual(read(reopened), pages);
  assert.equal(hello(reopened, 2, reopened.meta().seq)[0].type, "error");
});

test("a legacy-peer refusal keeps the pending action intact for a retry", async () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  const replica = new Replica(anna.author, stateOf(room.tree), 0, 1);
  for (const msg of hello(room, 3)) await replica.receive(msg, room.objects);
  const action = replica.propose([color("one", "#123456")]) as Action;
  assert.deepEqual(replica.outgoing(), [action]);
  await replica.receive({ type: "reject", id: action.id, code: "legacy_peer", message: "An older client is editing this file." }, room.objects);
  assert.deepEqual(replica.outgoing(), [action]);
  assert.deepEqual(replica.refused, []);
});
