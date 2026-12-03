// A Cloud on Cloudflare uses the app's hosted-Cloud path with one difference: its transport is HTTPS to a pinned
// workers.dev origin with the device bearer. Fake fetch stands in for the Worker; a 0600 file stands in for the Keychain.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-cf-transport-"));
Object.assign(process.env, { CANVAS_CLOUD_SECRETS_FILE: path.join(tmp, "secrets.json"), CANVAS_STATE_DIR: path.join(tmp, "state") });
delete process.env.CANVAS_CLOUD_URL;
const Cfg = await import("../src/cloud-config.ts");
const Cl = await import("../src/cloud.ts");
const Sec = await import("../src/cloud-secrets.ts");
const { formatInviteV2 } = await import("../cloud/protocol-share.ts");

const HOST = "6f1c1b6e-2f0a-4b53-9d0e-7c1a2b3c4d5e";
const ORIGIN = "https://canvas-cloud-abc234.studio.workers.dev";
const OTHER = "https://canvas-cloud-zzz999.studio.workers.dev";
const URL_ = `canvas-cloud://${HOST}`;
const TOKEN = "ccd_0123456789abcdef." + "A".repeat(43);
const CODE = "ccj_0123456789abcdef." + "B".repeat(43);
const realFetch = globalThis.fetch;
type Call = { url: string; method: string; headers: Record<string, string>; body: string; redirect?: string };
let calls: Call[] = [];
let answer: (c: Call) => Response = () => new Response("{}", { headers: { "content-type": "application/json" } });
const json = (b: unknown, status = 200, h: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", ...h } });

beforeEach(() => {
  calls = [];
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const c: Call = { url: String(input), method: init.method ?? "GET", headers: Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)])), body: String(init.body ?? ""), redirect: init.redirect };
    calls.push(c);
    return answer(c);
  }) as typeof fetch;
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  Cfg.resetCloudConfig();
  await Sec.deleteJoined(HOST);
});
after(() => { Cl.stopAll(); fs.rmSync(tmp, { recursive: true, force: true }); });

const addCf = async (origin = ORIGIN) => {
  assert.ok(await Sec.writeJoined(HOST, { token: TOKEN, origin }));
  Cfg.addCloud(URL_);
};

test("a Cloudflare Cloud is reached at its pinned origin with the device bearer and no tunnel", async () => {
  await addCf();
  const t = await Cl.target(URL_);
  assert.ok(!("fail" in t), JSON.stringify(t));
  assert.equal((t as any).base, ORIGIN);
  assert.equal((t as any).headers.authorization, `Bearer ${TOKEN}`);
  assert.equal((t as any).direct, true);
  assert.equal(Cl.tunnelPath(URL_), "https");
});

test("a saved origin that is not a workers.dev origin is not used", async () => {
  await Sec.writeJoined(HOST, { token: TOKEN, origin: "https://evil.example.com" });
  Cfg.addCloud(URL_);
  assert.deepEqual(await Cl.target(URL_), { fail: "signedOut" });
  await Sec.writeJoined(HOST, { token: TOKEN, origin: `${ORIGIN}/path` });
  assert.deepEqual(await Cl.target(URL_), { fail: "signedOut" });
});

test("a redirect from the Worker means the Cloud is down, and nothing follows it", async () => {
  await addCf();
  answer = () => new Response(null, { status: 302, headers: { location: "https://evil.example.com/v1/info" } });
  const st = await Cl.checkServer(URL_, true);
  assert.equal(st.status, "down");
  assert.ok(calls.every((c) => c.url.startsWith(ORIGIN)), "no request went anywhere else");
  assert.ok(calls.every((c) => c.redirect === "manual" || c.redirect === "error"));
});

test("Cloudflare's own busy page (429, 1027) reads as down, not as signed out", async () => {
  await addCf();
  answer = () => new Response("<html>error code: 1027</html>", { status: 429, headers: { "content-type": "text/html" } });
  assert.equal((await Cl.checkServer(URL_, true)).status, "down");
});

test("status of a Cloudflare Cloud says kind cloudflare and connected when the Worker names this installation", async () => {
  await addCf();
  answer = (c) => c.url.endsWith("/v1/info") ? json({ protocol: 1, server: "1.0.0", hostId: HOST }) : json({ id: "p1", hostId: HOST, name: "Anna", role: "owner", email: "anna@studio.test" });
  const s = await Cl.cloudStatus(URL_, true);
  assert.equal(s.kind, "cloudflare");
  assert.equal(s.status, "connected");
  assert.equal(s.hosted, true);
  assert.equal(s.via, "https");
});

const inviteLink = (origin = ORIGIN) => formatInviteV2({ name: "Studio", hostId: HOST, origin, code: CODE });

test("joining with an invite v2 redeems the code at the pinned origin and saves token and origin", async () => {
  answer = (c) => c.url.endsWith("/v1/join") ? json({ hostId: HOST, id: "p2", role: "editor", name: "Ben" }) : json({});
  const r = await Cl.join(inviteLink(), "Anna's Mac");
  assert.equal(r.url, URL_);
  const call = calls.find((c) => c.url === `${ORIGIN}/v1/join`)!;
  assert.equal(call.method, "POST");
  assert.equal(call.headers.authorization, `Bearer ${CODE}`);
  const body = JSON.parse(call.body);
  assert.match(body.token, /^ccd_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/);
  assert.equal(body.device.name, "Anna's Mac");
  assert.equal(call.redirect, "error");
  const saved = await Sec.readJoined(HOST);
  assert.equal(saved?.origin, ORIGIN);
  assert.equal(saved?.token, body.token);
  assert.equal(saved?.addr, undefined);
  assert.equal(Cfg.isConfigured(URL_), true);
});

test("a join answer that names another Cloud saves nothing", async () => {
  answer = () => json({ hostId: "00000000-0000-4000-8000-000000000000", id: "p2", role: "editor" });
  await assert.rejects(Cl.join(inviteLink(), "A Mac"), /not the one in the invite/);
  assert.equal(await Sec.readJoined(HOST), null);
  assert.equal(Cfg.isConfigured(URL_), false);
});

test("an invite for an id this Mac knows at another origin is refused before the code is sent", async () => {
  await Sec.writeJoined(HOST, { token: TOKEN, origin: ORIGIN });
  await assert.rejects(Cl.join(inviteLink(OTHER), "A Mac"), /another address/);
  assert.equal(calls.length, 0, "the code never left");
  assert.equal((await Sec.readJoined(HOST))?.origin, ORIGIN, "the pinned origin stands");
});

test("a Worker that moves to a new origin after the join is not followed", async () => {
  await addCf();
  answer = (c) => c.url.endsWith("/v1/info") ? json({ protocol: 1, server: "1.0.0", hostId: "00000000-0000-4000-8000-000000000000" }) : json({});
  const st = await Cl.checkServer(URL_, true);
  assert.equal(st.status, "down", "an installation id that is not the pinned one is not this Cloud");
});

test("scrubSecrets blanks Cloudflare API tokens and password fields", () => {
  const out = Sec.scrubSecrets(`token cfut_${"a1".repeat(20)} {"password":"hunter2 with spaces","token":"abc"} {"name":"x"}`);
  assert.ok(!out.includes("cfut_a1"));
  assert.ok(!out.includes("hunter2"));
  assert.ok(out.includes('"name":"x"'));
});
