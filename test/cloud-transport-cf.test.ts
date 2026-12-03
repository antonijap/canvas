// A Cloud on Cloudflare uses the app's hosted-Cloud path with one difference: its transport is HTTPS to a pinned
// workers.dev origin with the device bearer. Fake fetch stands in for the Worker; a 0600 file stands in for the Keychain.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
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
    if (String(input).startsWith("http://127.0.0.1")) return realFetch(input, init);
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

const app = http.createServer(async (req, res) => {
  const u = new URL(req.url ?? "/", "http://127.0.0.1");
  if (!(await Cl.handleCloudRoute(req, res, u))) { res.writeHead(404); res.end(); }
});
await new Promise<void>((r) => app.listen(0, "127.0.0.1", r));
after(() => { app.closeAllConnections(); app.close(); });
const base = `http://127.0.0.1:${(app.address() as { port: number }).port}`;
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

// ---- people routes ----

const post = (p: string, body: unknown) => realFetch(base + p, { method: "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: JSON.stringify(body) });

test("the people list of a Cloudflare Cloud is a GET, answered before the POST-only gate", async () => {
  await addCf();
  answer = (c) => c.url.endsWith("/v1/admin/people") ? json([{ id: "p1", label: "Anna", role: "owner", devices: [] }]) : json({});
  const r = await realFetch(`${base}/api/cloud/cloudflare/people?hostId=${HOST}`);
  assert.equal(r.status, 200);
  assert.deepEqual(((await r.json()) as any).people.map((p: any) => p.label), ["Anna"]);
  assert.equal(calls[0].headers.authorization, `Bearer ${TOKEN}`);
});

test("an invite without the app's approval is needs_app and the Worker is never asked", async () => {
  await addCf();
  const r = await post("/api/cloud/cloudflare/invite", { hostId: HOST, label: "ben@studio.test" });
  assert.equal(r.status, 409);
  assert.equal(((await r.json()) as any).code, "needs_app");
  assert.equal(calls.length, 0);
});

test("an approved invite answers the v2 link to the caller and removal asks the Worker with the person id", async () => {
  await addCf();
  Cl.testHooks.confirm = async () => ({ ok: true });
  try {
    answer = (c) => c.url.endsWith("/v1/admin/invites") ? json({ personId: "p2", code: CODE, expiresAt: "2026-12-06T00:00:00.000Z" }) : json({ ok: true });
    const r = await post("/api/cloud/cloudflare/invite", { hostId: HOST, label: "ben@studio.test", role: "editor" });
    const j = (await r.json()) as any;
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.match(j.link, /^canvas:\/\/cloud\/join\?v=2&host=/);
    assert.ok(j.link.includes(encodeURIComponent(ORIGIN)));
    assert.deepEqual(JSON.parse(calls[0].body), { label: "ben@studio.test", role: "editor" });
    calls = [];
    const d = await post("/api/cloud/cloudflare/remove", { hostId: HOST, personId: "p2" });
    assert.equal(d.status, 200);
    assert.equal(calls[0].method, "DELETE");
    assert.ok(calls[0].url.endsWith("/v1/admin/people/p2"));
  } finally { Cl.testHooks.confirm = undefined; }
});
