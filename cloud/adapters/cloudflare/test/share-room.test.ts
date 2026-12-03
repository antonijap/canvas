// The share package against the real Worker: router, Team, Room and Share. A guest's comment on a share link reaches
// the file's Room as a fresh thread with guest provenance, kept through a replay of the op log and a fresh snapshot.
import { expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import type { Room } from "../src/room.ts";
import type { Applied, Thread } from "../../../protocol.ts";
import type { GuestReceipt, ShareInfo } from "../../../protocol-share.ts";
import { bindings, call, ORIGIN, owner } from "./helpers.ts";
import { board, box, mapped } from "./share-helpers.ts";

async function ok<T>(r: Response, status = 200): Promise<T> {
  const text = await r.text();
  expect(r.status, text).toBe(status);
  return JSON.parse(text) as T;
}

/** A Cloud file with a live link share of one board. */
async function sharedFile() {
  await owner();
  const fileId = (await ok<{ id: string }>(await call("/v1/files", { body: { id: crypto.randomUUID(), name: "Studio review" } }), 201)).id;
  const share = await ok<ShareInfo>(await call(`/v1/files/${fileId}/shares`, { body: { title: "Studio review", mode: "link", comments: true } }));
  const b = await board(0);
  const { v } = await ok<{ v: number }>(await call(`/v1/shares/${share.id}/versions`, { body: { boards: [b.manifest] } }));
  await ok(await call(`/v1/shares/${share.id}/versions/${v}/boards/0`, { method: "PUT", raw: b.bytes, headers: { "content-type": "image/png" } }));
  await ok(await call(`/v1/shares/${share.id}/versions/${v}/layers`, { method: "PUT", body: { boards: [{ n: 0, boxes: [box("l1")] }], map: [mapped("l1")] } }));
  await ok(await call(`/v1/shares/${share.id}/versions/${v}/commit`, { body: { expect: null } }));
  expect((await call(`/s/${share.id}/data`, { token: null })).status).toBe(200);
  return { fileId, share, v };
}

it("delivers an accepted guest comment to the Room as a guest thread on the mapped layer", async () => {
  await owner();
  const fileId = (await ok<{ id: string }>(await call("/v1/files", { body: { id: crypto.randomUUID(), name: "Studio review" } }), 201)).id;
  const share = await ok<ShareInfo>(await call(`/v1/files/${fileId}/shares`, { body: { title: "Studio review", mode: "link", comments: true } }));
  const b = await board(0);
  const { v } = await ok<{ v: number }>(await call(`/v1/shares/${share.id}/versions`, { body: { boards: [b.manifest] } }));
  await ok(await call(`/v1/shares/${share.id}/versions/${v}/boards/0`, { method: "PUT", raw: b.bytes, headers: { "content-type": "image/png" } }));
  await ok(await call(`/v1/shares/${share.id}/versions/${v}/layers`, { method: "PUT", body: { boards: [{ n: 0, boxes: [box("l1")] }], map: [mapped("l1")] } }));
  await ok(await call(`/v1/shares/${share.id}/versions/${v}/commit`, { body: { expect: null } }));

  const html = await (await call(`/s/${share.id}`, { token: null })).text();
  const csrf = /data-csrf="([^"]+)"/.exec(html)![1];
  const nonce = "guest-nonce-0123456789";
  const receipt = await ok<GuestReceipt>(await call(`/s/${share.id}/comments`, {
    token: null, headers: { origin: ORIGIN },
    body: { csrf, nonce, name: "Ben", body: "Can this be darker?", n: 0, layer: "l1", fx: 0.25, fy: 0.75, version: v },
  }));
  expect(receipt).toMatchObject({ nonce, layer: "l1", version: v });

  // A fresh snapshot keeps the guest mark on the thread and its comment.
  const snap = await ok<{ threads: Thread[]; seq: number }>(await call(`/v1/files/${fileId}/comments?since=0`));
  expect(snap.threads).toHaveLength(1);
  const [thread] = snap.threads;
  expect(thread.createdBy).toMatchObject({ name: "Ben", guest: true });
  expect(thread.anchor).toMatchObject({ page: "page-1", board: "board-0", nodeId: "node-l1", x: 0.25, y: 0.75 });
  expect(thread.comments[0]).toMatchObject({ id: receipt.id, body: "Can this be darker?", author: { guest: true } });

  // The same nonce again is the same comment, and no second thread.
  const send = (n: string, body: string) => call(`/s/${share.id}/comments`, {
    token: null, headers: { origin: ORIGIN }, body: { csrf, nonce: n, name: "Ben", body, n: 0, layer: "l1", fx: 0.25, fy: 0.75, version: v },
  });
  expect(await ok<GuestReceipt>(await send(nonce, "Can this be darker?"))).toEqual(receipt);
  expect((await ok<{ threads: Thread[] }>(await call(`/v1/files/${fileId}/comments?since=0`))).threads).toHaveLength(1);

  // A replay of the op log keeps the guest mark too.
  await ok(await send("guest-nonce-second-0123", "And the title?"));
  const replay = await ok<{ entries: Applied[] }>(await call(`/v1/files/${fileId}/comments?since=${snap.seq}`));
  expect(replay.entries).toHaveLength(1);
  expect(replay.entries[0].by).toMatchObject({ name: "Ben", guest: true });
  expect(replay.entries[0].op).toMatchObject({ kind: "thread.create", body: "And the title?" });

  // After stop sharing, the Room refuses a late comment by generation, and the link is a 404.
  await ok(await call(`/v1/shares/${share.id}`, { method: "DELETE" }));
  const late = await call(`/s/${share.id}/comments`, {
    token: null, headers: { origin: ORIGIN },
    body: { csrf, nonce: "guest-nonce-late-0123", name: "Ben", body: "Late", n: 0, layer: "l1", fx: 0, fy: 0, version: v },
  });
  expect(late.status).toBe(404);
});

it("refuses a guest comment when sharing stops while the Room prepares it", async () => {
  await owner();
  const fileId = (await ok<{ id: string }>(await call("/v1/files", { body: { id: crypto.randomUUID(), name: "Studio review" } }), 201)).id;
  const share = await ok<ShareInfo>(await call(`/v1/files/${fileId}/shares`, { body: { title: "Studio review", mode: "link", comments: true } }));
  const out = await runInDurableObject(bindings.ROOM.getByName(fileId), (r: Room) => {
    const gen = r.comments.mirror(share.id)!.gen;
    const pending = r.guestComment(gen, { shareId: share.id, nonce: "guest-nonce-race-0123", name: "Ben", body: "Late", anchor: { x: 0, y: 0 } });
    r.comments.disableShare(share.id, gen);
    return pending;
  });
  expect(out).toMatchObject({ status: 404 });
  expect((await ok<{ threads: Thread[] }>(await call(`/v1/files/${fileId}/comments?since=0`))).threads).toHaveLength(0);
});

it("stops a file's links when the file goes to Trash", async () => {
  const { fileId, share } = await sharedFile();
  expect((await call(`/v1/files/${fileId}`, { method: "DELETE", body: {} })).status).toBe(200);
  expect((await call(`/s/${share.id}/data`, { token: null })).status).toBe(404);
});

it("lists every share of the Cloud for its owner, including those of files in Trash", async () => {
  const { fileId, share } = await sharedFile();
  await runInDurableObject(bindings.ROOM.getByName(fileId), (r: Room) => r.db.sql.exec("UPDATE room_file SET state = 'trash' WHERE id = 1"));
  await runInDurableObject(bindings.TEAM.getByName("team"), (_t, state) => state.storage.sql.exec("UPDATE files SET state = 'trash' WHERE id = ?", fileId));
  const list = await ok<{ shares: { id: string; file: string }[] }>(await call("/v1/shares"));
  expect(list.shares).toContainEqual(expect.objectContaining({ id: share.id, file: fileId }));
});
