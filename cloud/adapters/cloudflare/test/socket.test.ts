import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Room } from "../src/room.ts";
import type { Team } from "../src/team.ts";
import { bindings, call, connect, envelope, member, owner } from "./helpers.ts";
import { action, board, newFile } from "./files-helpers.ts";
import { newShareId } from "../../../protocol-share.ts";

const hello = (file: string, since = 0) => JSON.stringify({ type: "hello", file, protocol: 3, since, epoch: 1, capabilities: ["whiteboard"] });
const team = () => bindings.TEAM.getByName("team");

async function joined(file: string, token?: string) {
  const s = await connect(`/v1/files/${file}/socket`, token);
  s.socket.send(hello(file));
  const welcome = await s.until("welcome");
  await s.until("comments.snapshot");
  return { ...s, welcome };
}

describe("file sockets", () => {
  it("says welcome, applies actions and sends them to the other sockets", async () => {
    await owner();
    const file = await newFile();
    const ben = await member("editor");
    const a = await joined(file);
    const b = await joined(file, ben.token);
    expect(a.welcome.role).toBe("owner");
    expect(b.welcome.role).toBe("editor");
    const x = action(0, [board("b1")]);
    a.socket.send(JSON.stringify({ type: "actions", epoch: 1, actions: [x] }));
    expect(await a.until("ack")).toMatchObject({ id: x.id, first: 1 });
    const applied = await b.until("applied");
    expect(applied.actions[0].id).toBe(x.id);
    a.socket.close(); b.socket.close();
  });

  it("keeps a socket's identity across hibernation", async () => {
    await owner();
    const file = await newFile();
    const ben = await member("editor");
    const a = await joined(file, ben.token);
    const watcher = await joined(file);
    await evictDurableObject(bindings.ROOM.getByName(file));
    const x = action(0, [board("b1")]);
    a.socket.send(JSON.stringify({ type: "actions", epoch: 1, actions: [x] }));
    expect(await a.until("ack")).toMatchObject({ id: x.id });
    const applied = await watcher.until("applied");
    expect(applied.actions[0].by.id).toBe(ben.id);
    a.socket.close(); watcher.socket.close();
  });

  it("drops a removed device when the Team's push arrives, before the next broadcast", async () => {
    await owner();
    const file = await newFile();
    const ben = await member("editor");
    const a = await joined(file);
    const b = await joined(file, ben.token);
    expect((await call(`/v1/admin/people/${ben.id}`, { method: "DELETE", body: {} })).status).toBe(200);
    await runInDurableObject(team(), (t: Team) => t.alarm());
    expect(await b.until("removed")).toEqual({ type: "removed" });
    expect((await b.closed).code).toBe(1008);
    a.socket.send(JSON.stringify({ type: "actions", epoch: 1, actions: [action(0, [board("b1")])] }));
    await a.until("applied");
    expect(b.pending.some(m => m.type === "applied")).toBe(false);
    a.socket.close();
  });

  it("drops a removed device at the next broadcast once its cached answer is older than 5 s, even when the push was lost", async () => {
    await owner();
    const file = await newFile();
    const ben = await member("editor");
    const a = await joined(file);
    const b = await joined(file, ben.token);
    // Removed with no push: the Team row goes, nothing tells the Room.
    await runInDurableObject(team(), (_t, state) => { state.storage.sql.exec("DELETE FROM devices WHERE person_id = ?", ben.id); });
    await runInDurableObject(bindings.ROOM.getByName(file), (r: Room) => {
      for (const hit of (r as unknown as { access: Map<string, { at: number }> }).access.values()) hit.at -= 6000;
    });
    a.socket.send(JSON.stringify({ type: "actions", epoch: 1, actions: [action(0, [board("b1")])] }));
    expect(await b.until("removed")).toEqual({ type: "removed" });
    expect(b.pending.some(m => m.type === "applied")).toBe(false);
    a.socket.close();
  });

  it("asks the Team at most once per 5 s per device, not once per broadcast", async () => {
    await owner();
    const file = await newFile();
    const ben = await member("editor");
    const a = await joined(file);
    const b = await joined(file, ben.token);
    let asked = 0;
    await runInDurableObject(bindings.ROOM.getByName(file), (r: Room) => {
      const real = r.team.bind(r);
      r.team = () => { const t = real(); return new Proxy(t, { get: (o, k) => { if (k === "devices") asked++; return Reflect.get(o, k); } }); };
    });
    for (let i = 0; i < 5; i++) {
      a.socket.send(JSON.stringify({ type: "actions", epoch: 1, actions: [action(i, [board("x" + i)])] }));
      await b.until("applied");
    }
    expect(asked).toBe(0);
    await runInDurableObject(bindings.ROOM.getByName(file), (r: Room) => {
      for (const hit of (r as unknown as { access: Map<string, { at: number }> }).access.values()) hit.at -= 6000;
    });
    a.socket.send(JSON.stringify({ type: "actions", epoch: 1, actions: [action(5, [board("x5")])] }));
    await b.until("applied");
    expect(asked).toBe(1);
    a.socket.close(); b.socket.close();
  });

  it("refuses the socket of a removed device", async () => {
    await owner();
    const file = await newFile();
    const ben = await member("viewer");
    await call(`/v1/admin/people/${ben.id}`, { method: "DELETE", body: {} });
    const r = await call(`/v1/files/${file}/socket`, { token: ben.token, headers: { Upgrade: "websocket" } });
    expect(r.status).toBe(401);
  });

  it("carries comments on the file socket", async () => {
    await owner();
    const file = await newFile();
    const a = await joined(file);
    const b = await joined(file);
    const op = envelope(file);
    a.socket.send(JSON.stringify({ type: "comments", ops: [op] }));
    expect((await a.until("comments.ack")).acks).toEqual([{ opId: op.opId, seq: 1 }]);
    const applied = await b.until("comments.applied");
    expect(applied.entries[0].opId).toBe(op.opId);
    a.socket.close(); b.socket.close();
  });
});

describe("guest comments", () => {
  it("sends a guest's thread to member sockets as comments.applied, marked guest, once per nonce", async () => {
    await owner();
    const file = await newFile();
    const a = await joined(file);
    const room = bindings.ROOM.getByName(file);
    const shareId = newShareId();
    await room.setShare({ id: shareId, gen: 1, active: true, comments: true });
    const input = { shareId, nonce: "nonce-0123456789ab", name: "Anna Guest", body: "Looks good", anchor: { x: 10, y: 20 } };
    const out = await room.guestComment(1, input);
    expect(out).toHaveProperty("receipt");
    const applied = await a.until("comments.applied");
    expect(applied.entries[0].by).toMatchObject({ guest: true, name: "Anna Guest" });
    expect(applied.entries[0].op.kind).toBe("thread.create");
    // The same nonce again: the first receipt, nothing broadcast.
    const again = await room.guestComment(1, input);
    expect(again).toMatchObject({ receipt: (out as { receipt: unknown }).receipt, entries: [] });
    // A stale generation or a disabled share is refused.
    expect(await room.guestComment(2, { ...input, nonce: "nonce-other-0123456" })).toMatchObject({ status: 404 });
    await room.disableShare(shareId, 1);
    expect(await room.guestComment(1, { ...input, nonce: "nonce-later-0123456" })).toMatchObject({ status: 404 });
    a.socket.close();
  });
});

describe("comment document sockets", () => {
  it("welcomes, applies ops and acks", async () => {
    await owner();
    const doc = crypto.randomUUID();
    expect((await call("/v1/docs", { body: { doc } })).status).toBe(200);
    const s = await connect(`/v1/docs/${doc}/socket`);
    s.socket.send(JSON.stringify({ type: "hello", protocol: 1, doc, since: 0 }));
    const welcome = await s.until("welcome");
    expect(welcome.role).toBe("owner");
    const op = envelope(doc);
    s.socket.send(JSON.stringify({ type: "ops", ops: [op] }));
    expect(await s.until("ack")).toMatchObject({ opId: op.opId, seq: 1 });
    s.socket.close();
  });
});
