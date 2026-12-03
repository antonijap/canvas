import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { GrantBudget, type GrantSource } from "../src/budget.ts";
import type { SqlStore } from "../../../core/sql.ts";
import type { Team } from "../src/team.ts";
import { bindings } from "./helpers.ts";

const team = () => bindings.TEAM.getByName("team");

/** A Team that loses its first answer (the Room crashed or the call dropped after the Team granted). */
function flaky(real: GrantSource): GrantSource & { calls: number } {
  const t = {
    calls: 0,
    async grant(file: string, id: string, bytes: number) {
      t.calls++;
      const out = await real.grant(file, id, bytes);
      if (t.calls === 1) throw new Error("the answer was lost");
      return out;
    },
    settle: (file: string, id: string, used: number) => real.settle(file, id, used),
  };
  return t;
}

async function inRoom<T>(fn: (store: SqlStore) => Promise<T>): Promise<T> {
  return runInDurableObject(bindings.ROOM.getByName("budget-" + crypto.randomUUID()), (_r, state) => fn(state.storage as unknown as SqlStore));
}

describe("grant budget", () => {
  it("asks the Team once per reservation and then spends the local grant", async () => {
    const file = crypto.randomUUID();
    let calls = 0;
    const source: GrantSource = { grant: async (_f, _id, bytes) => { calls++; return { granted: bytes }; }, settle: async () => {} };
    await inRoom(async store => {
      const budget = new GrantBudget(store, file);
      expect(budget.reserve(`${file}/u1`, 100)).toBe(false);
      expect(await budget.prepare(source, "u1", 100)).toBe(true);
      expect(await budget.prepare(source, "u1", 100)).toBe(true);
      expect(calls).toBe(1);
      expect(budget.reserve(`${file}/u1`, 100)).toBe(true);
      expect(budget.reserve(`${file}/u1`, 101)).toBe(false);
    });
  });

  it("gets the same grant after a crash between the Team's answer and the Room keeping it, counted once", async () => {
    const file = crypto.randomUUID();
    const before = await team().storageHeld();
    const source = flaky({ grant: (f, id, b) => team().grant(f, id, b), settle: (f, id, u) => team().settle(f, id, u) });
    await inRoom(async store => {
      const budget = new GrantBudget(store, file);
      await expect(budget.prepare(source, "u1", 5000)).rejects.toThrow("lost");
      expect(budget.reserve(`${file}/u1`, 5000)).toBe(false);
      expect(await budget.prepare(source, "u1", 5000)).toBe(true);
      expect(budget.reserve(`${file}/u1`, 5000)).toBe(true);
    });
    expect(source.calls).toBe(2);
    expect(await team().storageHeld()).toBe(before + 5000);
  });

  it("settles a released grant with the Team and forgets it", async () => {
    const file = crypto.randomUUID();
    const before = await team().storageHeld();
    let released = 0;
    await inRoom(async store => {
      const source: GrantSource = { grant: (f, id, b) => team().grant(f, id, b), settle: (f, id, u) => team().settle(f, id, u) };
      const budget = new GrantBudget(store, file, () => { released++; });
      await budget.prepare(source, "u1", 700);
      expect(await team().storageHeld()).toBe(before + 700);
      budget.release(`${file}/u1`);
      budget.release(`${file}/u1`);
      expect(released).toBe(1);
      expect(budget.reserve(`${file}/u1`, 700)).toBe(false);
      expect(await budget.settle(source)).toBe(0);
      expect(budget.pendingSettles()).toBe(0);
    });
    expect(await team().storageHeld()).toBe(before);
  });

  it("keeps a release to settle when the Team does not answer, and settles it on the next try", async () => {
    const file = crypto.randomUUID();
    await inRoom(async store => {
      let up = false;
      const source: GrantSource = {
        grant: async (_f, _id, bytes) => ({ granted: bytes }),
        settle: async () => { if (!up) throw new Error("Team away"); },
      };
      const budget = new GrantBudget(store, file);
      await budget.prepare(source, "u1", 10);
      budget.release(`${file}/u1`);
      await expect(budget.settle(source)).rejects.toThrow("Team away");
      expect(budget.pendingSettles()).toBe(1);
      up = true;
      expect(await budget.settle(source)).toBe(0);
    });
  });

  it("refuses a grant past the Cloud's storage", async () => {
    const out = await team().grant(crypto.randomUUID(), "huge", 1024 ** 4);
    expect(out).toMatchObject({ error: "quota", status: 413 });
  });

  it("gives back, by the Team's reconcile alarm, a grant no Room holds", async () => {
    const file = crypto.randomUUID();
    const before = await team().storageHeld();
    await team().grant(file, "orphan", 900);
    expect(await team().storageHeld()).toBe(before + 900);
    await runInDurableObject(team(), async (t: Team, state) => {
      state.storage.sql.exec("UPDATE grant_meta SET at = ? WHERE key = ?", Date.now() - 7 * 3600_000, `${file}/orphan`);
      state.storage.sql.exec("UPDATE alarm_due SET at = ? WHERE kind = 'grant-reconcile'", Date.now() - 1);
      await t.alarm();
    });
    expect(await team().storageHeld()).toBe(before);
  });
});
