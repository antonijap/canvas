import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Operations } from "../cloud/core/operations.ts";
import { SqliteStore } from "../cloud/adapters/mac/sqlite.ts";
import type { Op } from "../cloud/protocol.ts";
import { uuidFromHash } from "../cloud/protocol-share.ts";

const anna = { id: "anna-person", email: "anna@studio.test", name: "Anna" };
const doc = randomUUID();
const shareId = "AbCdEfGhIjKlMnOpQrStUv";
const anchor = { page: "page-1", nodeId: "node-1", x: 0.25, y: 0.5, board: "board-1" };
const guest = (over: Record<string, unknown> = {}) => ({ shareId, nonce: "nonce-0123456789ab", name: "Ben", body: "Looks good", anchor, ...over });

function room(t: TestContext, store = new SqliteStore(":memory:")) {
  t.after(() => store.close());
  const ops = new Operations(store);
  const submit = (op: Op, by: Parameters<Operations["submit"]>[2] = anna) => ops.submit(doc, [{ doc, opId: randomUUID(), at: new Date().toISOString(), op }], by, "owner", 100);
  return { store, ops, submit };
}

test("a guest comment makes a fresh thread whose author is marked guest", async t => {
  const { ops } = room(t);
  const result = await ops.submitGuest(doc, guest());
  assert.ok(result.ok);
  const author = { name: "Ben", guest: true, id: "guest:" + shareId };
  const [thread] = ops.snapshot().threads;
  assert.equal(thread.id, result.receipt.thread);
  assert.deepEqual(thread.createdBy, author);
  assert.deepEqual(thread.comments.map(c => [c.id, c.body, c.author]), [[result.receipt.comment, "Looks good", author]]);
  assert.deepEqual(thread.anchor, anchor);
  assert.deepEqual(result.entries.map(e => e.by), [author]);
});

test("replay keeps the guest mark on the op", async t => {
  const { ops } = room(t);
  const result = await ops.submitGuest(doc, guest());
  assert.ok(result.ok);
  const [entry] = ops.replay(0)!;
  assert.deepEqual(entry.by, { name: "Ben", guest: true, id: "guest:" + shareId });
  assert.equal(entry.opId, await uuidFromHash(shareId, "nonce-0123456789ab"));
  assert.equal(entry.seq, result.receipt.seq);
});

test("replay keeps the guest mark in a room that also records person ids", async t => {
  const { store, ops, submit } = room(t);
  store.sql.exec("ALTER TABLE ops ADD COLUMN by_id TEXT");
  assert.ok((await ops.submitGuest(doc, guest())).ok);
  assert.equal(submit({ kind: "thread.create", thread: randomUUID(), comment: randomUUID(), body: "Mine", anchor }).acks.length, 1);
  assert.deepEqual(ops.replay(0)!.map(e => e.by), [{ name: "Ben", guest: true, id: "guest:" + shareId }, anna]);
});

test("an older room gains the by_guest column and keeps its ops", async t => {
  const store = new SqliteStore(":memory:");
  store.sql.exec(`CREATE TABLE ops (seq INTEGER PRIMARY KEY, op_id TEXT UNIQUE NOT NULL, by_email TEXT NOT NULL,
    by_name TEXT NOT NULL, at TEXT NOT NULL, op_json TEXT NOT NULL)`);
  store.sql.exec("INSERT INTO ops (op_id, by_email, by_name, at, op_json) VALUES (?, ?, ?, ?, ?)", randomUUID(), anna.email, anna.name, new Date().toISOString(), JSON.stringify({ kind: "thread.resolve", thread: randomUUID(), resolved: true }));
  const { ops } = room(t, store);
  assert.equal(store.sql.exec("SELECT 1 AS one FROM pragma_table_info('ops') WHERE name = 'by_guest'").toArray().length, 1);
  assert.deepEqual(ops.replay(0)!.map(e => e.by), [{ email: anna.email, name: anna.name }]);
  assert.ok((await ops.submitGuest(doc, guest())).ok);
  assert.equal(ops.replay(0)!.at(-1)!.by.guest, true);
});

test("a guest op never touches an existing thread, even when it names one", async t => {
  const { store, ops, submit } = room(t);
  store.sql.exec("ALTER TABLE ops ADD COLUMN by_id TEXT");
  const thread = randomUUID(), comment = randomUUID();
  assert.equal(submit({ kind: "thread.create", thread, comment, body: "Mine", anchor }).acks.length, 1);
  const before = ops.snapshot().threads.find(x => x.id === thread);
  const result = await ops.submitGuest(doc, { ...guest(), thread, comment } as ReturnType<typeof guest>);
  assert.ok(result.ok);
  assert.notEqual(result.receipt.thread, thread);
  assert.notEqual(result.receipt.comment, comment);
  assert.deepEqual(ops.snapshot().threads.find(x => x.id === thread), before);
  assert.equal(ops.snapshot().threads.length, 2);
});

test("a guest identity is refused on the member op path", t => {
  const { ops, submit } = room(t);
  const result = submit({ kind: "thread.create", thread: randomUUID(), comment: randomUUID(), body: "Hi", anchor },
    { email: "", name: "Ben", id: "guest:" + shareId, guest: true });
  assert.deepEqual(result.rejected.map(r => r.code), ["forbidden"]);
  assert.equal(ops.snapshot().threads.length, 0);
});

test("the same nonce twice makes one thread and returns the same receipt", async t => {
  const { ops } = room(t);
  const first = await ops.submitGuest(doc, guest());
  const again = await ops.submitGuest(doc, guest({ body: "Changed my mind" }));
  assert.ok(first.ok && again.ok);
  assert.deepEqual(again.receipt, first.receipt);
  assert.deepEqual(again.entries, []);
  assert.equal(ops.snapshot().threads.length, 1);
  assert.equal(ops.snapshot().threads[0].comments[0].body, "Looks good");
});

test("the same nonce on another share is a different thread", async t => {
  const { ops } = room(t);
  const a = await ops.submitGuest(doc, guest());
  const b = await ops.submitGuest(doc, guest({ shareId: "ZyXwVuTsRqPoNmLkJiHgFe" }));
  assert.ok(a.ok && b.ok);
  assert.notEqual(a.receipt.thread, b.receipt.thread);
  assert.equal(ops.snapshot().threads.length, 2);
});

test("a guest name over 60 or a body over 2000 characters is refused", async t => {
  const { ops } = room(t);
  for (const bad of [guest({ name: "n".repeat(61) }), guest({ body: "b".repeat(2001) })]) {
    const result = await ops.submitGuest(doc, bad);
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.code, "invalid");
  }
  assert.equal(ops.snapshot().threads.length, 0);
});

test("a guest name and body are trimmed and stripped of control characters", async t => {
  const { ops } = room(t);
  const result = await ops.submitGuest(doc, guest({ name: "  Ben\u0000 ", body: " Ship\u0007 it\r\nnow  " }));
  assert.ok(result.ok);
  const [comment] = ops.snapshot().threads[0].comments;
  assert.equal(comment.author.name, "Ben");
  assert.equal(comment.body, "Ship it\nnow");
});

test("a guest comment with an empty name or body, a bad share, nonce, anchor or doc is refused", async t => {
  const { ops } = room(t);
  for (const bad of [guest({ name: " \u0007 " }), guest({ body: "  " }), guest({ shareId: "short" }), guest({ nonce: "x" }),
    guest({ anchor: { x: "0", y: 0 } }), guest({ anchor: { x: 0, y: 0, evil: 1 } })]) {
    const result = await ops.submitGuest(doc, bad);
    assert.equal(!result.ok && result.code, "invalid", JSON.stringify(bad));
  }
  assert.equal((await ops.submitGuest("not-a-doc", guest())).ok, false);
  assert.equal(ops.snapshot().threads.length, 0);
});

test("a guest moves their own thread by its nonce, as one thread.move by the guest", async t => {
  const { ops } = room(t);
  const posted = await ops.submitGuest(doc, guest());
  assert.ok(posted.ok);
  const to = { page: "page-1", nodeId: "node-2", x: 0.1, y: 0.9, board: "board-1" };
  const moved = await ops.moveGuest(doc, { shareId, nonce: "nonce-0123456789ab", anchor: to });
  assert.ok(moved.ok, JSON.stringify(moved));
  assert.deepEqual(ops.snapshot().threads[0].anchor, to);
  assert.deepEqual(moved.entries.map(e => [e.op.kind, e.by]), [["thread.move", { name: "Ben", guest: true, id: "guest:" + shareId }]]);
  assert.equal(ops.replay(0)!.at(-1)!.op.kind, "thread.move");
});

test("a guest cannot move a thread they did not post: another nonce, another share, or a member's thread", async t => {
  const { store, ops, submit } = room(t);
  store.sql.exec("ALTER TABLE ops ADD COLUMN by_id TEXT");
  assert.ok((await ops.submitGuest(doc, guest())).ok);
  assert.equal(submit({ kind: "thread.create", thread: randomUUID(), comment: randomUUID(), body: "Mine", anchor }).acks.length, 1);
  const before = structuredClone(ops.snapshot().threads);
  const to = { page: "page-1", x: 10, y: 20 };
  for (const bad of [{ shareId, nonce: "nonce-other-0123456" }, { shareId: "ZyXwVuTsRqPoNmLkJiHgFe", nonce: "nonce-0123456789ab" }]) {
    const r = await ops.moveGuest(doc, { ...bad, anchor: to });
    assert.equal(!r.ok && r.code, "not_found", JSON.stringify(bad));
  }
  assert.equal(!(await ops.moveGuest(doc, { shareId, nonce: "nonce-0123456789ab", anchor: { x: "1", y: 0 } as never })).ok, true);
  assert.deepEqual(ops.snapshot().threads, before);
});

test("a guest cannot move their thread once it is deleted", async t => {
  const { store, ops, submit } = room(t);
  store.sql.exec("ALTER TABLE ops ADD COLUMN by_id TEXT");
  const posted = await ops.submitGuest(doc, guest());
  assert.ok(posted.ok);
  assert.equal(submit({ kind: "thread.delete", thread: posted.receipt.thread }).acks.length, 1);
  const r = await ops.moveGuest(doc, { shareId, nonce: "nonce-0123456789ab", anchor });
  assert.equal(!r.ok && r.code, "not_found");
});

test("guestAnchors answers where each of the guest's threads is now, after a move in the app too", async t => {
  const { store, ops, submit } = room(t);
  store.sql.exec("ALTER TABLE ops ADD COLUMN by_id TEXT");
  const posted = await ops.submitGuest(doc, guest());
  assert.ok(posted.ok);
  const to = { page: "page-1", nodeId: "node-9", x: 0.3, y: 0.3, board: "board-1" };
  assert.equal(submit({ kind: "thread.move", thread: posted.receipt.thread, anchor: to }).acks.length, 1);
  const pins = await ops.guestAnchors(shareId, ["nonce-0123456789ab", "nonce-never-posted-1"]);
  assert.deepEqual(pins, [{ nonce: "nonce-0123456789ab", anchor: to, resolved: false }, { nonce: "nonce-never-posted-1", gone: true }]);
});
