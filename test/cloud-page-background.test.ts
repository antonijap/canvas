import assert from "node:assert/strict";
import { test } from "node:test";
import { memoryRoom } from "../cloud/core/files/memory.ts";
import { Replica } from "../cloud/core/files/replica.ts";
import { buildSnapshot, compact } from "../cloud/core/files/snapshots.ts";
import { envelopeOf, stateOf } from "../cloud/core/files/state.ts";

import { FILES_PROTOCOL, type Action, type FileOp } from "../cloud/protocol-files.ts";
import { FileRoom, type Conn } from "../cloud/core/files/room.ts";
import { envelopeFileOps } from "../src/cloud-files-ops.ts";
import { DocTree } from "../src/cloud-files-tree.ts";
import { applyProtocol2Pages } from "./fixtures/protocol-2-pages.ts";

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

test("a current Mac replays a protocol 2 meta edit followed by a typed rename", async () => {
  const room = memoryRoom(file, { apply: applyProtocol2Pages });
  room.seed({ children: [] }, { pages });
  const replica = new Replica(anna.author, stateOf(room.tree), 0, 1, { tree: DocTree.fromState });
  const legacy = { ...ben, protocol: 2 };
  const ignored = [pages[0], { ...pages[1], note: "Legacy field" }];
  const actions = [
    apply(room, legacy, [{ k: "meta", key: "pages", value: { v: ignored } }]),
    apply(room, legacy, [rename]),
  ];
  for (const msg of hello(room, 3).filter(m => m.type === "welcome")) await replica.receive(msg, room.objects);
  await replica.receive({ type: "applied", actions }, room.objects);
  assert.equal(replica.seq, room.meta().seq);
  assert.deepEqual(replica.tree.state(), stateOf(room.tree));
});

test("protocol 2 and current replicas agree on page and pageOf operations from a legacy list", async () => {
  const room = memoryRoom(file);
  room.seed({ children: [] });
  const legacy = { ...ben, protocol: 2 };
  const starting = [{ ...pages[0], boards: ["board"] }, pages[1]];
  apply(room, legacy, [{ k: "meta", key: "pages", value: { v: starting } }]);
  const seq = room.meta().seq;
  const initial = stateOf(room.tree);
  const old = new Replica(legacy.author, initial, seq, 1, { apply: applyProtocol2Pages });
  const current = new Replica(anna.author, initial, seq, 1, { tree: DocTree.fromState });
  for (const [replica, protocol] of [[old, 2], [current, 3]] as const) {
    for (const msg of hello(room, protocol, seq)) await replica.receive(msg, room.objects);
  }

  const move: FileOp = { k: "pageOf", board: "board", page: "two" };
  const refused = edit(room, anna, [move]);
  assert.equal(refused.replies[0].type === "reject" && refused.replies[0].code, "conflict");
  const made = apply(room, anna, [{ k: "page", id: "third", value: { v: { name: "Third" } } }]);
  const placed = apply(room, legacy, [{ ...move, page: "third" }]);
  for (const replica of [old, current]) {
    await replica.receive({ type: "applied", actions: [made, placed] }, room.objects);
    assert.deepEqual(envelopeOf(replica.tree), envelopeOf(room.tree));
    assert.deepEqual(replica.tree.state().meta.pages, starting);
  }
  assert.deepEqual(read(room), [{ id: "third", name: "Third", boards: ["board"] }]);
  assert.equal(hello(room, 2, seq)[0].type, "welcome");
});

for (const storage of ["typed", "meta"] as const) test(`undoing a cleared colour rejects a replacement page in ${storage} storage`, () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, storage === "typed" ? { pages } : {});
  const list = (value: typeof pages): FileOp => ({ k: "meta", key: "pages", value: { v: value } });
  if (storage === "meta") apply(room, ben, [list(pages)]);
  apply(room, anna, [color("one", "#123456")]);
  const clear = apply(room, anna, [color("one", null)]);
  if (storage === "typed") {
    apply(room, ben, [{ k: "page", id: "one", value: null }, rename]);
  } else {
    apply(room, ben, [list([pages[1]])]);
    apply(room, ben, [list(pages)]);
  }
  const undo = edit(room, anna, [{ ...color("one", "#123456"), if: clear.id } as FileOp]);
  assert.equal(undo.replies[0].type === "reject" && undo.replies[0].code, "conflict");
  assert.equal(read(room).find((p: { id: string }) => p.id === "one").background, undefined);
});

test("a legacy meta.pages room keeps every page through a rename and a colour", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] });
  apply(room, anna, [{ k: "meta", key: "pages", value: { v: pages } }]);
  assert.equal(room.tree.pages(), null);
  const updated = [{ ...pages[0], name: "Renamed", background: "#123456" }, pages[1]];
  const ops = envelopeFileOps(envelope(pages), envelope(updated), false);
  assert.deepEqual(ops, [{ k: "meta", key: "pages", value: { v: [{ ...pages[0], name: "Renamed" }, pages[1]] } },
    color("one", "#123456")]);
  apply(room, anna, ops);
  assert.equal(room.tree.pages(), null);
  assert.deepEqual(read(room), updated);
});

test("a stale meta.pages rename keeps a concurrent colour on another page", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] });
  const listed = apply(room, anna, [{ k: "meta", key: "pages", value: { v: pages } }]);
  const initial = stateOf(room.tree);
  const replica = new Replica(anna.author, initial, listed.last, 1, { tree: DocTree.fromState });
  const renamed = [pages[0], { ...pages[1], name: "Two!" }];
  const painted = apply(room, ben, [color("one", "#123456")], listed.last);
  const earlierApply = new Replica(ben.author, stateOf(room.tree), painted.last, 1, { apply: applyProtocol2Pages });
  const updated = apply(room, anna, [{ k: "meta", key: "pages", value: { v: renamed }, if: listed.id }], listed.last);

  assert.deepEqual(read(room), [{ ...pages[0], background: "#123456" }, renamed[1]]);
  assert.equal(room.tree.ver("pb:one"), painted.id);
  assert.deepEqual(room.tail(painted.last), [updated]);
  assert.equal(replica.confirm([painted, updated]), "ok");
  assert.deepEqual(replica.tree.state(), stateOf(room.tree));
  assert.equal(earlierApply.confirm([updated]), "ok");
  assert.deepEqual(earlierApply.tree.state(), stateOf(room.tree));
});

test("a protocol 2 replica can replay a rename in an older room seeded with colours", () => {
  const room = memoryRoom(file);
  const seeded = [{ ...pages[0], background: "#ABCDEF", note: "Legacy field" }, pages[1]];
  room.seed({ children: [] }, { pages: seeded });
  // An older host could seed colours before it recorded the protocol requirement.
  room.store.sql.exec("DELETE FROM file_protocol");
  assert.equal(hello(room, 2)[0].type, "welcome");
  const legacy = { ...ben, protocol: 2 };
  const replica = new Replica(legacy.author, stateOf(room.tree), 0, 1, { apply: applyProtocol2Pages });
  const renamed = [{ ...pages[0], note: "Legacy field" }, { ...pages[1], name: "Two!" }];
  const updated = apply(room, legacy, [{ k: "meta", key: "pages", value: { v: renamed }, if: 0 }]);

  assert.deepEqual(read(room), [seeded[0], renamed[1]]);
  assert.equal(replica.confirm([updated]), "ok");
  assert.deepEqual(replica.tree.state(), stateOf(room.tree));
});

test("replaying a historical meta.pages write keeps its recorded value", () => {
  const room = memoryRoom(file, { apply: applyProtocol2Pages });
  room.seed({ children: [] }, { pages: [{ ...pages[0], background: "#ABCDEF", note: "Legacy field" }, pages[1]] });
  const replica = new Replica(anna.author, stateOf(room.tree), 0, 1, { tree: DocTree.fromState });
  const renamed = [pages[0], { ...pages[1], name: "Two!" }];
  const historical = apply(room, anna, [{ k: "meta", key: "pages", value: { v: renamed }, if: 0 }]);

  assert.equal(replica.confirm([historical]), "ok");
  assert.deepEqual(replica.tree.state(), stateOf(room.tree));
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

test("concurrent colours on different pages merge and a newer colour blocks stale undo", () => {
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
  apply(room, ben, [{ k: "pageList", value: { v: [pages[1]] } }]);
  apply(room, ben, [{ k: "meta", key: "pages", value: { v: pages } }]);
  assert.equal(room.tree.pages(), null);
  assert.deepEqual(read(room), pages);
});

test("switching a typed list to meta is gated on protocol 3 and preserves peer colours", () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  const next = [{ ...pages[0], note: "Keep" }, pages[1]];
  const ops = envelopeFileOps(envelope(pages), envelope(next), true);
  assert.deepEqual(ops, [{ k: "pageList", value: { v: next } }]);
  const legacy = { ...ben, protocol: 2 };
  assert.equal(edit(room, legacy, ops).applied.length, 0);
  assert.equal(hello(room, 2)[0].type, "welcome");
  apply(room, anna, ops);
  assert.equal(hello(room, 2)[0].type, "error");
  assert.deepEqual(read(room), next);
  apply(room, ben, [color("two", "#123456")]);
  apply(room, anna, [{ k: "pageList", value: { v: [{ ...next[0], name: "Renamed" }, next[1]] } }]);
  assert.deepEqual(read(room), [{ ...next[0], name: "Renamed" }, { ...next[1], background: "#123456" }]);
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

test("an upgraded reader can replay a confirmed colour from a protocol 2 cache without lifetime markers", async () => {
  const room = memoryRoom(file);
  room.seed({ children: [] }, { pages });
  const replica = new Replica(anna.author, stateOf(room.tree), 0, 1);
  const created = replica.propose([{ k: "page", id: "third", value: { v: { name: "Third" } } }]);
  const painted = replica.propose([color("third", "#123456")]);
  assert.ok(!("reject" in created) && !("reject" in painted));
  assert.equal(painted.ops[0].k === "pageBackground" && painted.ops[0].life, created.id);

  const old = new Replica(ben.author, stateOf(room.tree), 0, 1, { apply: applyProtocol2Pages });
  const [made] = room.submit(anna, { type: "actions", epoch: 1, actions: [created] }).applied;
  assert.equal(old.confirm([made]), "ok");
  assert.equal(old.tree.ver("pl:third"), 0);
  const upgraded = new Replica(ben.author, old.tree.state(), old.seq, 1, { tree: DocTree.fromState });

  const submitted = room.submit(anna, { type: "actions", epoch: 1, actions: [painted] });
  assert.equal(submitted.replies[0].type, "ack");
  for (const msg of hello(room, 3, old.seq)) await upgraded.receive(msg, room.objects);
  assert.equal(upgraded.seq, room.meta().seq);
  assert.deepEqual(envelopeOf(upgraded.tree), envelopeOf(room.tree));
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
