import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyOp, checkEnvelope, LIMITS, type Op, type Vote } from "../cloud/protocol.ts";
import { applyEnvelopes, NIL_DOC, threadCreateEnvelope } from "../src/comments.ts";
import { emptyComments, forkComments, readCommentsFile, writeCommentsFile } from "../src/comments-file.ts";
import { opsForShare, shareLocal } from "../src/cloud-sync.ts";
import { receiveVoteViews, sendableCommentOps, voteOpsForShare } from "../src/vote-state.ts";
import { visibleVotes, voteResults } from "../src/votes.ts";
import type { CanvasDoc } from "../src/engine.ts";

const at = new Date().toISOString();
const anna = { id: randomUUID(), name: "Anna" };
const ben = { id: randomUUID(), name: "Ben" };
const envelope = (op: Op) => ({ doc: NIL_DOC, at, opId: randomUUID(), op });

test("vote rules enforce budgets, host ownership, anonymity and ballot retries", () => {
  const votes: Vote[] = [];
  const vote = randomUUID();
  const start: Op = { kind: "vote.start", vote, scope: { page: "page", frame: "frame" }, on: "anything", perPerson: 2, hidden: true, anonymous: true };
  const apply = (op: Op, who = anna) => applyOp([], NIL_DOC, op, who, at, votes);
  assert.match(checkEnvelope(envelope({ ...start, perPerson: LIMITS.votesPerPerson + 1 })) ?? "", /votes each/i);
  assert.equal(checkEnvelope(envelope(start)), null);
  assert.equal(apply(start), null);
  assert.equal(votes[0].host.name, undefined);
  const first: Op = { kind: "vote.cast", vote, ballot: randomUUID(), layer: "layer" };
  const second = { ...first, ballot: randomUUID(), layer: "other", against: true };
  assert.equal(apply(first), null);
  assert.equal(apply(first), null);
  assert.equal(apply(second), null);
  assert.equal(apply(second), null);
  assert.equal(apply({ ...second, against: false }), "Ballot already exists");
  assert.equal(votes[0].ballots.length, 2);
  assert.equal(votes[0].ballots[0].against, undefined);
  assert.equal(votes[0].ballots[1].against, true);
  assert.equal(votes[0].ballots[0].voter.name, undefined);
  assert.match(apply({ ...first, ballot: randomUUID() }) ?? "", /votes left/i);
  assert.match(apply({ kind: "vote.retract", vote, ballot: first.ballot }, ben) ?? "", /own/i);
  assert.equal(apply({ kind: "vote.retract", vote, ballot: first.ballot }), null);
  assert.equal(apply(first), null);
  assert.equal(votes[0].ballots.length, 1);
  assert.match(apply({ kind: "vote.end", vote }, ben) ?? "", /host/i);
  assert.equal(apply({ kind: "vote.end", vote }), null);
  assert.match(apply({ ...first, ballot: randomUUID() }) ?? "", /ended/i);
  assert.equal(apply({ kind: "vote.clear", vote }), null);
  assert.equal(votes[0].state, "dismissed");
});

test("comment edits preserve votes and Save As keeps ballots with a fresh document identity", (t) => {
  const pkg = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-votes-"));
  t.after(() => fs.rmSync(pkg, { recursive: true, force: true }));
  const copy = path.join(pkg, "copy");
  fs.mkdirSync(copy);
  const file = emptyComments();
  const votes: Vote[] = [];
  const vote = randomUUID();
  assert.equal(applyOp([], file.doc, { kind: "vote.start", vote, scope: { page: "page" }, on: "stickies", perPerson: 3, hidden: true, anonymous: false }, anna, at, votes), null);
  assert.equal(applyOp([], file.doc, { kind: "vote.cast", vote, ballot: randomUUID(), layer: "sticky", against: true }, anna, at, votes), null);
  writeCommentsFile(pkg, { ...file, votes });
  const reply = applyEnvelopes(pkg, [threadCreateEnvelope({ x: 0, y: 0 }, "A comment")], { name: "Agent", agent: true });
  assert.equal(reply.applied.length, 1);
  const written = readCommentsFile(pkg)!;
  assert.deepEqual(written.votes, votes);
  assert.equal(written.seq, 0);
  assert.deepEqual(opsForShare(written).map(e => e.op.kind), ["thread.create"]);
  assert.deepEqual(shareLocal(written, "https://example.com", anna).votes, votes);
  forkComments(pkg, copy);
  assert.notEqual(readCommentsFile(copy)!.doc, written.doc);
  assert.deepEqual(readCommentsFile(copy)!.votes, votes);
});

test("hidden votes reveal counts and only the names that people chose to show", () => {
  const file = emptyComments();
  const votes: Vote[] = file.votes = [];
  const vote = randomUUID();
  const doc: CanvasDoc = { version: "2.21", children: [{ type: "sticky", id: "sticky", content: "Review the plan" }] };
  const apply = (op: Op, who = anna) => applyOp([], file.doc, op, who, at, votes);
  apply({ kind: "vote.start", vote, scope: { page: "page" }, on: "stickies", perPerson: 2, hidden: true, anonymous: false });
  const first = randomUUID();
  apply({ kind: "vote.cast", vote, ballot: first, layer: "sticky" });
  apply({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "sticky", showName: false }, ben);
  const [before] = visibleVotes(file, anna.id, doc);
  assert.deepEqual(before.ballots, [{ layer: "sticky", id: first, own: true }]);
  assert.equal(before.results, undefined);
  assert.deepEqual(opsForShare(file), []);
  apply({ kind: "vote.end", vote });
  const [after] = visibleVotes(file, anna.id, doc);
  assert.deepEqual(after.ballots, []);
  assert.deepEqual(after.results?.map(({ color, ...row }) => row), [{ layer: "sticky", name: "Review the plan", count: 2, against: 0, rank: 1, names: ["Anna"] }]);
});

test("voting the other way on a layer switches that person's vote and costs no extra vote", () => {
  const votes: Vote[] = [], vote = randomUUID();
  const apply = (op: Op, who = anna) => applyOp([], NIL_DOC, op, who, at, votes);
  assert.equal(apply({ kind: "vote.start", vote, scope: { page: "page" }, on: "anything", perPerson: 2, hidden: false, anonymous: false }), null);
  const forIt = randomUUID(), againstIt = randomUUID();
  assert.equal(apply({ kind: "vote.cast", vote, ballot: forIt, layer: "a" }), null);
  assert.equal(apply({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "b" }), null);
  assert.equal(apply({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "a" }, ben), null);
  // Anna's budget is used up, yet switching her vote on "a" still works and replaces it.
  assert.equal(apply({ kind: "vote.cast", vote, ballot: againstIt, layer: "a", against: true }), null);
  const annas = votes[0].ballots.filter(b => b.voter.id === anna.id);
  assert.deepEqual(annas.map(b => [b.layer, !!b.against]), [["b", false], ["a", true]]);
  assert.equal(votes[0].ballots.filter(b => b.voter.id === ben.id && !b.against).length, 1, "another person's vote stays");
  // A retried cast of the replaced ballot does not bring it back.
  assert.equal(apply({ kind: "vote.cast", vote, ballot: forIt, layer: "a" }), null);
  assert.equal(votes[0].ballots.filter(b => b.voter.id === anna.id).length, 2);
  assert.match(apply({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "c" }) ?? "", /votes left/i);
});

test("no layer wins without a positive score", () => {
  const file = emptyComments(), vote = randomUUID();
  const votes: Vote[] = file.votes = [];
  const doc: CanvasDoc = { version: "2.21", children: [] };
  const apply = (op: Op, who = anna) => assert.equal(applyOp([], file.doc, op, who, at, votes), null);
  apply({ kind: "vote.start", vote, scope: { page: "page" }, on: "anything", perPerson: 3, hidden: false, anonymous: false });
  apply({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "a", against: true });
  apply({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "b" });
  apply({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "b", against: true }, ben);
  apply({ kind: "vote.end", vote });
  const rows = voteResults(votes[0], doc);
  assert.deepEqual(rows.map(({ layer, rank }) => [layer, rank]), [["b", 2], ["a", 3]]);
  assert.ok(rows.every(row => row.rank !== 1));
});

test("results rank by net score with shared ranks and count legacy ballots as votes for", () => {
  const file = emptyComments(), vote = randomUUID();
  const votes: Vote[] = file.votes = [];
  const doc: CanvasDoc = { version: "2.21", children: [] };
  const carl = { id: randomUUID(), name: "Carl" };
  const apply = (op: Op, who = anna) => assert.equal(applyOp([], file.doc, op, who, at, votes), null);
  apply({ kind: "vote.start", vote, scope: { page: "page" }, on: "anything", perPerson: 6, hidden: false, anonymous: false });
  for (const [layer, against, who] of [["a", undefined, anna], ["a", false, ben], ["a", true, carl], ["b", true, anna], ["c", undefined, anna]] as const)
    apply({ kind: "vote.cast", vote, ballot: randomUUID(), layer, against }, who);
  assert.equal(Object.hasOwn(votes[0].ballots[1], "against"), false);
  const [active] = visibleVotes(file, ben.id, doc);
  assert.equal(active.ballots.filter(b => b.against && !b.own).length, 2);
  apply({ kind: "vote.end", vote });
  assert.deepEqual(voteResults(votes[0], doc).map(({ layer, count, against, rank }) => [layer, count, against, rank]),
    [["a", 2, 1, 1], ["c", 1, 0, 1], ["b", 0, 1, 3]]);
  assert.equal(visibleVotes(file, anna.id, doc)[0].total, 5);
});

test("vote ops on an unvouched file are held with its comments", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-vote-vouch-"));
  const stateDir = process.env.CANVAS_STATE_DIR;
  process.env.CANVAS_STATE_DIR = dir;
  t.after(() => {
    if (stateDir === undefined) delete process.env.CANVAS_STATE_DIR;
    else process.env.CANVAS_STATE_DIR = stateDir;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const { vouch } = await import("../src/cloud.ts");
  const f = shareLocal(emptyComments(), "https://example.com", anna);
  const queued = { ...envelope({ kind: "vote.end", vote: randomUUID() }), doc: f.doc };
  f.outbox.push(queued);
  assert.equal(vouch(dir, f), true);
  assert.deepEqual(f.outbox, []);
  assert.deepEqual(f.rejected?.map(r => r.envelope), [queued]);
});

test("sharing sends only the local voter's dots and never imports a Cloud view", () => {
  const f = emptyComments(), vote = randomUUID(), mine = randomUUID(), peer = randomUUID();
  const votes: Vote[] = f.votes = [];
  const start: Op = { kind: "vote.start", vote, scope: { page: "page" }, on: "anything", hidden: true, anonymous: false, perPerson: 2 };
  applyOp([], f.doc, start, anna, at, votes, true);
  applyOp([], f.doc, { kind: "vote.cast", vote, ballot: mine, layer: "layer", against: true }, anna, at, votes, true);
  applyOp([], f.doc, { kind: "vote.cast", vote, ballot: peer, layer: "layer" }, ben, at, votes, true);
  const ops = voteOpsForShare(f, anna.id);
  assert.deepEqual(ops.map(e => e.op.kind), ["vote.start", "vote.cast"]);
  assert.equal(ops[1].op.kind === "vote.cast" && ops[1].op.against, true);
  assert.match(JSON.stringify(ops), new RegExp(mine));
  assert.doesNotMatch(JSON.stringify(ops), new RegExp(peer));
  assert.deepEqual(voteOpsForShare({ ...f, cloudVotes: [] }, anna.id), []);
  assert.deepEqual(voteOpsForShare(shareLocal(f, "https://example.com", anna), anna.id), []);
});

test("Save As takes no Cloud ballots, pending conclusion or outbox", t => {
  const from = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-cloud-vote-fork-"));
  t.after(() => fs.rmSync(from, { recursive: true, force: true }));
  const to = path.join(from, "copy");
  fs.mkdirSync(to);
  fs.mkdirSync(path.join(from, ".cloud"));
  const f = emptyComments(), vote = randomUUID();
  f.voteConclusions = [vote];
  f.cloudVotes = [{ id: vote, scope: { page: "page" }, on: "anything", hidden: true, anonymous: true, perPerson: 1,
    state: "active", ballots: [{ id: randomUUID(), layer: "layer" }] }];
  f.outbox = [envelope({ kind: "vote.end", vote })];
  writeCommentsFile(from, f);
  forkComments(from, to);
  const fork = readCommentsFile(to)!;
  assert.equal(fork.cloudVotes, undefined);
  assert.equal(fork.voteConclusions, undefined);
  assert.deepEqual(fork.outbox, []);
});

test("an older host keeps queued votes and viewer comments for a later reconnect", () => {
  const vote = randomUUID(), ballot = randomUUID();
  const retract = envelope({ kind: "vote.retract", vote, ballot });
  const clear = envelope({ kind: "vote.clear", vote });
  const comment = threadCreateEnvelope({ x: 0, y: 0 }, "A comment");
  const pending = [retract, comment, clear];
  assert.deepEqual(sendableCommentOps(pending, "editor", false), [comment]);
  assert.deepEqual(sendableCommentOps(pending, "viewer", false), []);
  assert.deepEqual(sendableCommentOps(pending, "viewer", true), pending);
  assert.deepEqual(pending.map(e => e.op.kind), ["vote.retract", "thread.create", "vote.clear"]);
});

test("one client keeps the conclusion only for its own winning end receipt", () => {
  const a = emptyComments(), b = emptyComments(), vote = randomUUID();
  const end = envelope({ kind: "vote.end", vote });
  a.outbox.push(end);
  b.outbox.push(envelope({ kind: "vote.end", vote }));
  const cleared = { id: vote, scope: { page: "page" }, on: "anything", perPerson: 1, hidden: true, anonymous: true, state: "dismissed",
    ballots: [], totals: [{ layer: "sticky", names: [], count: 1 }], conclusionOp: end.opId } as const;
  const views = [{ ...cleared, ballots: [], totals: [{ ...cleared.totals[0], names: [] }] }];
  assert.deepEqual(receiveVoteViews(a, views), [vote]);
  assert.deepEqual(receiveVoteViews(b, views), []);
  assert.equal(a.cloudVotes?.[0].totals?.[0].count, 1);
  assert.deepEqual(b.cloudVotes, []);
});

test("timed vote starts atomically and rejects late ballots", () => {
  const votes: Vote[] = [];
  const now = new Date("2026-01-01T00:00:00Z").toISOString();
  const end = new Date(Date.parse(now) + 10_000).toISOString();
  const timerVote = randomUUID();
  const start: Op = { kind: "vote.start", vote: timerVote, scope: { page: "page" }, on: "anything",
    hidden: true, anonymous: false, perPerson: 1, timerMs: 10_000 };
  const who = { id: "anna", name: "Anna" };
  const doc = randomUUID();
  assert.equal(applyOp([], doc, start, who, now, votes, true), null);
  assert.equal(votes[0].timer?.endsAt, end);
  assert.equal(applyOp([], doc, { kind: "vote.cast", vote: timerVote, ballot: randomUUID(), layer: "target" }, who, end, votes, true),
    "The vote has ended");
});

test("a vote-only host gets compatible ops while timed work stays queued", () => {
  const vote = randomUUID();
  const start = envelope({ kind: "vote.start", vote, scope: { page: "page" }, on: "anything",
    hidden: true, anonymous: false, perPerson: 1, timerMs: 180_000 });
  const timer = envelope({ kind: "timer.set", vote: randomUUID(), standalone: true, action: "start", ms: 3000 });
  const comment = threadCreateEnvelope({ x: 0, y: 0 }, "A comment");
  const cast = envelope({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "note" });
  const pending = [start, timer, comment, cast];
  assert.deepEqual(sendableCommentOps(pending, "editor", true, false), [comment]);
  assert.deepEqual(sendableCommentOps(pending, "editor", true, true), pending);
  assert.equal(pending.length, 4);
});

test("a host without vote-against support never receives an X or its pending end", () => {
  const vote = randomUUID();
  const cast = envelope({ kind: "vote.cast", vote, ballot: randomUUID(), layer: "note", against: true });
  const end = envelope({ kind: "vote.end", vote });
  const check = envelope({ kind: "vote.cast", vote: randomUUID(), ballot: randomUUID(), layer: "note" });
  const pending = [cast, end, check];
  assert.deepEqual(sendableCommentOps(pending, "editor", true, true, false), [check]);
  assert.deepEqual(sendableCommentOps(pending, "editor", true, true, true), pending);
});
