import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { Alarms, type AlarmClock } from "../src/alarms.ts";
import type { SqlStore } from "../../../core/sql.ts";
import type { Room } from "../src/room.ts";
import { UPLOAD_GRACE_MS } from "../../../core/files/uploads.ts";
import { bindings, call, owner } from "./helpers.ts";
import { action, board, newFile, png, sha } from "./files-helpers.ts";

function clock(): AlarmClock & { at: number | null; sets: number } {
  const c = { at: null as number | null, sets: 0,
    getAlarm: async () => c.at, setAlarm: async (at: number) => { c.at = at; c.sets++; }, deleteAlarm: async () => { c.at = null; } };
  return c;
}
async function inStore<T>(fn: (store: SqlStore) => Promise<T>): Promise<T> {
  return runInDurableObject(bindings.ROOM.getByName("alarms-" + crypto.randomUUID()), (_r, state) => fn(state.storage as unknown as SqlStore));
}

describe("multiplexed alarms", () => {
  it("sets the one alarm to the earliest kind due", async () => {
    await inStore(async store => {
      let now = 1_000_000;
      const c = clock();
      const alarms = new Alarms(store, c, () => now);
      await alarms.schedule("gc", now + 5000);
      await alarms.schedule("snapshot", now + 1000);
      expect(c.at).toBe(now + 1000);
      // An earlier time wins unless replaced.
      await alarms.schedule("snapshot", now + 9000);
      expect(alarms.due("snapshot")).toBe(now + 1000);
      await alarms.schedule("snapshot", now + 9000, true);
      expect(c.at).toBe(now + 5000);
      await alarms.cancel("gc");
      await alarms.cancel("snapshot");
      expect(c.at).toBeNull();
    });
  });
  it("runs only due kinds, once, and lets a handler reschedule itself", async () => {
    await inStore(async store => {
      let now = 1_000_000;
      const c = clock();
      const alarms = new Alarms(store, c, () => now);
      const ran: string[] = [];
      await alarms.schedule("gc", now + 10);
      await alarms.schedule("snapshot", now + 5000);
      now += 20;
      const out = await alarms.run({
        gc: async () => { ran.push("gc"); await alarms.schedule("gc", now + 100); },
        snapshot: async () => { ran.push("snapshot"); },
      });
      expect(out).toEqual(["gc"]);
      expect(ran).toEqual(["gc"]);
      expect(alarms.due("gc")).toBe(now + 100);
      expect(c.at).toBe(now + 100);
    });
  });
  it("tries a failing handler again after a backoff, and the others still run", async () => {
    await inStore(async store => {
      let now = 1_000_000;
      const alarms = new Alarms(store, clock(), () => now);
      await alarms.schedule("gc", now);
      await alarms.schedule("vote", now);
      let voted = 0;
      await alarms.run({ gc: async () => { throw new Error("busy"); }, vote: async () => { voted++; } });
      expect(voted).toBe(1);
      expect(alarms.due("gc")).toBe(now + 30_000);
      expect(alarms.due("vote")).toBeNull();
    });
  });
});

describe("room alarms", () => {
  it("snapshots a file by alarm after an edit", async () => {
    await owner();
    const id = await newFile();
    expect((await call(`/v1/files/${id}/sync`, { body: { type: "actions", epoch: 1, actions: [action(0, [board("b1")])] }, headers: { "x-canvas-files-protocol": "3" } })).status).toBe(200);
    const room = bindings.ROOM.getByName(id);
    const out = await runInDurableObject(room, async (r: Room, state) => {
      const due = r.alarms.due("snapshot");
      state.storage.sql.exec("UPDATE alarm_due SET at = ? WHERE kind = 'snapshot'", Date.now() - 1);
      await r.alarm();
      return { due, done: state.storage.sql.exec("SELECT MAX(seq) AS seq FROM snapshots WHERE state = 'done'").one().seq };
    });
    expect(out.due).toBeGreaterThan(Date.now());
    expect(out.due).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    expect(out.done).toBe(1);
  });
  it("drops the parts of an upload past its grace and gives its grant back", async () => {
    await owner();
    const id = await newFile();
    const bytes = png(2000, 9);
    const up = await (await call(`/v1/files/${id}/uploads`, { body: { sha256: await sha(bytes), bytes: 4000, type: "image/png" } })).json<any>();
    expect((await call(`/v1/files/${id}/uploads/${up.id}/parts/0`, { method: "PUT", raw: bytes, headers: { "content-length": "2000" } })).status).toBe(200);
    const before = await bindings.TEAM.getByName("team").storageHeld();
    const room = bindings.ROOM.getByName(id);
    const left = await runInDurableObject(room, async (r: Room, state) => {
      state.storage.sql.exec("UPDATE uploads SET at_ms = ?", Date.now() - UPLOAD_GRACE_MS - 1);
      state.storage.sql.exec("UPDATE alarm_due SET at = ? WHERE kind = 'upload-expiry'", Date.now() - 1);
      await r.alarm();
      state.storage.sql.exec("UPDATE alarm_due SET at = ? WHERE kind = 'grant-settle'", Date.now() - 1);
      await r.alarm();
      return {
        parts: state.storage.sql.exec("SELECT COUNT(*) AS n FROM objects WHERE key LIKE 'uploads/%'").one().n,
        uploads: state.storage.sql.exec("SELECT COUNT(*) AS n FROM uploads").one().n,
        grants: state.storage.sql.exec("SELECT COUNT(*) AS n FROM grants").one().n,
      };
    });
    expect(left).toEqual({ parts: 0, uploads: 0, grants: 0 });
    expect(await bindings.TEAM.getByName("team").storageHeld()).toBe(before - 4000);
  });
  it("discards an import nobody finished in a day", async () => {
    await owner();
    const id = await newFile({ importing: true });
    const room = bindings.ROOM.getByName(id);
    await runInDurableObject(room, async (r: Room, state) => {
      state.storage.sql.exec("UPDATE room_file SET created_at = ?", new Date(Date.now() - 25 * 3600_000).toISOString());
      state.storage.sql.exec("UPDATE alarm_due SET at = ? WHERE kind = 'upload-expiry'", Date.now() - 1);
      await r.alarm();
    });
    expect(await bindings.TEAM.getByName("team").fileRow(id)).toBeNull();
    expect((await call(`/v1/files/${id}`)).status).toBe(404);
  });
});
