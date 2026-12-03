import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { newSecret, parseSecret, sameHash, sha256Hex } from "../src/auth.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/env.ts";
import type { Team } from "../src/team.ts";
import { bindings, call, invite, join, member, ORIGIN, owner, ownerToken } from "./helpers.ts";

const UNIFORM = { code: "unauthenticated", message: "A valid device token is required" };

describe("route screening", () => {
  it("serves /v1/info without a token, with the install id and limits and no secrets", async () => {
    const r = await call("/v1/info", { token: null });
    expect(r.status).toBe(200);
    const info = await r.json<any>();
    expect(info.hostId).toBe(bindings.INSTALL_ID);
    expect(info.limits.assetBytes).toBe(25 * 1024 * 1024);
    expect(JSON.stringify(info)).not.toMatch(/pepper|cookie|bootstrap|ccd_/i);
  });
  it("refuses a browser on the API before any auth", async () => {
    const r = await call("/v1/me", { headers: { origin: "https://example.com" } });
    expect(r.status).toBe(403);
    expect((await call("/v1/me", { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);
  });
  it("answers 404 for a path outside /v1 and the share routes", async () => {
    expect((await call("/admin", { token: null })).status).toBe(404);
  });
});

describe("owner bootstrap", () => {
  it("bootstraps the owner once and answers the same owner for the same token again", async () => {
    const first = await call("/v1/bootstrap", { method: "POST", body: { device: { name: "Anna's Mac" } } });
    expect(first.status).toBe(200);
    const a = await first.json<any>();
    const again = await call("/v1/bootstrap", { method: "POST", body: { device: { name: "Anna's Mac" } } });
    expect(again.status).toBe(200);
    const b = await again.json<any>();
    expect(b.me).toEqual(a.me);
    expect(a.me.role).toBe("owner");
    expect(a.hostId).toBe(bindings.INSTALL_ID);
  });
  it("refuses another token once the owner is bootstrapped", async () => {
    await owner();
    const r = await call("/v1/bootstrap", { method: "POST", token: newSecret("ccd"), body: { device: "A Mac" } });
    expect(r.status).toBe(401);
    expect(await r.json()).toEqual(UNIFORM);
  });
  it("makes the bootstrap token the owner's device token", async () => {
    await owner();
    const me = await (await call("/v1/me")).json<any>();
    expect(me.role).toBe("owner");
  });
});

describe("join codes", () => {
  it("lets a ccj code join once, and answers the same person again for the same device token (a lost answer)", async () => {
    const inv = await invite("Ben", "commenter");
    expect(inv.code).toMatch(/^ccj_/);
    const token = newSecret("ccd");
    const first = await join(inv.code, token);
    expect(first.status).toBe(200);
    expect(first.body.me.role).toBe("commenter");
    const again = await join(inv.code, token);
    expect(again.status).toBe(200);
    expect(again.body.me).toEqual(first.body.me);
    const other = await join(inv.code);
    expect(other.status).toBe(401);
    expect(other.body).toEqual(UNIFORM);
  });
  it("enrols only one of two devices that join with the same code at once", async () => {
    await owner();
    const inv = await invite("Finn");
    const results = await runInDurableObject(bindings.TEAM.getByName("team"), (t: Team) => Promise.all([
      t.join(inv.code, { token: newSecret("ccd"), device: { name: "Finn's Mac" } }),
      t.join(inv.code, { token: newSecret("ccd"), device: { name: "Finn's other Mac" } }),
    ]));
    expect(results.filter(r => !("error" in r))).toHaveLength(1);
  });
  it("refuses a code past 48 hours", async () => {
    const inv = await invite("Cleo");
    const until = Date.parse(inv.expiresAt) - Date.now();
    expect(until).toBeGreaterThan(47.9 * 3600_000);
    expect(until).toBeLessThanOrEqual(48 * 3600_000);
    await runInDurableObject(bindings.TEAM.getByName("team"), (_team, state) => {
      state.storage.sql.exec("UPDATE invites SET expires_at = ? WHERE id = ?", Date.now() - 1, parseSecret("ccj", inv.code)!.id);
    });
    expect((await join(inv.code)).status).toBe(401);
  });
  it("drops expired codes by alarm", async () => {
    const inv = await invite("Dora");
    const team = bindings.TEAM.getByName("team");
    await runInDurableObject(team, (_t, state) => {
      state.storage.sql.exec("UPDATE invites SET expires_at = ? WHERE id = ?", Date.now() - 1, parseSecret("ccj", inv.code)!.id);
      state.storage.sql.exec("UPDATE alarm_due SET at = ? WHERE kind = 'invite-expiry'", Date.now() - 1);
    });
    await runInDurableObject(team, t => t.alarm());
    const left = await runInDurableObject(team, (_t, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM invites WHERE id = ?", parseSecret("ccj", inv.code)!.id).one().n);
    expect(left).toBe(0);
  });
  it("is the bearer for /v1/join only: a ccj code is not a device token", async () => {
    const inv = await invite("Emil");
    expect((await call("/v1/me", { token: inv.code })).status).toBe(401);
  });
});

describe("device bearer", () => {
  it("answers the same 401 for a malformed, an unknown and a removed device token", async () => {
    const ben = await member("editor");
    expect((await call("/v1/me", { token: ben.token })).status).toBe(200);
    const removed = await call(`/v1/admin/people/${ben.id}`, { method: "DELETE", body: {} });
    expect(removed.status).toBe(200);
    const answers = await Promise.all([
      call("/v1/me", { token: "not-a-token" }),
      call("/v1/me", { token: newSecret("ccd") }),
      call("/v1/me", { token: ben.token }),
      call("/v1/me", { token: null }),
    ]);
    for (const r of answers) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual(UNIFORM);
    }
  });
  it("counts a malformed bearer on RL_AUTH and never asks the Team", async () => {
    const calls: string[] = [];
    let limited = 0;
    const team = new Proxy({}, { get: (_t, name) => (...args: unknown[]) => { calls.push(String(name)); return Promise.resolve(null); } });
    const env = { ...bindings, TEAM: { getByName: () => team } as unknown as Env["TEAM"], RL_AUTH: { limit: async () => { limited++; return { success: true }; } } } as Env;
    const r = await worker.fetch(new Request(ORIGIN + "/v1/me", { headers: { authorization: "Bearer ccd_short" } }), env);
    expect(r.status).toBe(401);
    expect(limited).toBe(1);
    expect(calls).toEqual([]);
  });
  it("answers 429 once RL_AUTH refuses", async () => {
    const env = { ...bindings, RL_AUTH: { limit: async () => ({ success: false }) } } as Env;
    const r = await call("/v1/me", { token: newSecret("ccd"), env });
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
  });
  it("needs the owner role for admin routes", async () => {
    const ben = await member("editor");
    expect((await call("/v1/admin/people", { token: ben.token })).status).toBe(403);
    expect((await call("/v1/admin/people")).status).toBe(200);
  });
});

describe("hashes", () => {
  it("compares a secret with its stored hash, and refuses a malformed stored value", async () => {
    const s = newSecret("ccd");
    expect(await sameHash(await sha256Hex(s), s)).toBe(true);
    expect(await sameHash(await sha256Hex(s), newSecret("ccd"))).toBe(false);
    expect(await sameHash("zz", s)).toBe(false);
    expect(await sameHash(undefined, s)).toBe(false);
  });
});

// Last: it replaces the owner token every other test bootstraps with.
describe("owner repair", () => {
  it("repairs the owner with a higher OWNER_RESET generation, and the old owner token stops working for good", async () => {
    await owner();
    const fresh = newSecret("ccd");
    const reset = JSON.stringify({ gen: 1, hash: await sha256Hex(fresh) });
    const env = { ...bindings, OWNER_RESET: reset } as Env;
    const r = await call("/v1/bootstrap", { method: "POST", token: fresh, body: { device: "Anna's new Mac" }, env });
    expect(r.status).toBe(200);
    expect((await r.json<any>()).me.role).toBe("owner");
    expect((await call("/v1/me", { token: fresh })).status).toBe(200);
    expect((await call("/v1/me", { token: ownerToken() })).status).toBe(401);
    // The original bootstrap token cannot come back either.
    expect((await call("/v1/bootstrap", { method: "POST", body: { device: "x" }, env })).status).toBe(401);
  });
});
