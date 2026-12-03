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
const Files = await import("../src/cloud-files.ts");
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
  if (await Files.handleCloudFiles(req, res, u)) return;
  if (await Cl.handleCloudRoute(req, res, u)) return;
  res.writeHead(404); res.end();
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

test("the test-only loopback origin is used only when it is exactly CANVAS_TEST_CF_ORIGIN on 127.0.0.1", async () => {
  const local = "http://127.0.0.1:8799";
  await Sec.writeJoined(HOST, { token: TOKEN, origin: local });
  Cfg.addCloud(URL_);
  try {
    assert.deepEqual(await Cl.target(URL_), { fail: "signedOut" }, "no override: a loopback origin is refused");
    process.env.CANVAS_TEST_CF_ORIGIN = "http://127.0.0.1:8800";
    assert.deepEqual(await Cl.target(URL_), { fail: "signedOut" }, "another port is refused");
    process.env.CANVAS_TEST_CF_ORIGIN = local;
    const t = await Cl.target(URL_);
    assert.equal((t as any).base, local);
    assert.equal((t as any).direct, true);
    process.env.CANVAS_TEST_CF_ORIGIN = "http://example.com:8799";
    assert.equal(Sec.testOriginOk("http://example.com:8799"), false, "only 127.0.0.1 can be overridden");
  } finally { delete process.env.CANVAS_TEST_CF_ORIGIN; }
});

test("the loopback override is ignored when secrets come from the Keychain, as in the app", () => {
  const file = process.env.CANVAS_CLOUD_SECRETS_FILE;
  process.env.CANVAS_TEST_CF_ORIGIN = "http://127.0.0.1:8799";
  assert.equal(Sec.testOriginOk("http://127.0.0.1:8799"), true);
  delete process.env.CANVAS_CLOUD_SECRETS_FILE;
  try { assert.equal(Sec.testOriginOk("http://127.0.0.1:8799"), false); }
  finally { process.env.CANVAS_CLOUD_SECRETS_FILE = file; delete process.env.CANVAS_TEST_CF_ORIGIN; }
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

test("scrubSecrets blanks a Cloudflare sign-in's refresh token and wrangler's file lines", () => {
  const out = Sec.scrubSecrets(`{"kind":"oauth","refresh":"oauthRefresh.secret1"} oauth_token = "oauthAccess.secret2" refresh_token = "oauthRefresh.secret3"`);
  assert.ok(!/secret[123]/.test(out), out);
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

test("removing a member sends a JSON body with its content type, which the Worker requires", async () => {
  await addCf();
  Cl.testHooks.confirm = async () => ({ ok: true });
  try {
    answer = (c) => c.headers["content-type"] === "application/json" ? json({ ok: true }) : json({ code: "invalid", message: "JSON required" }, 415);
    const d = await post("/api/cloud/cloudflare/remove", { hostId: HOST, personId: "p2" });
    assert.equal(d.status, 200);
  } finally { Cl.testHooks.confirm = undefined; }
});

test("invite and removal approvals name the installation they act on", async () => {
  await addCf();
  const seen: { action: string; params: any }[] = [];
  Cl.testHooks.confirm = async (action: any, params: any) => { seen.push({ action, params }); return { ok: true }; };
  try {
    answer = (c) => c.url.endsWith("/v1/admin/invites") ? json({ personId: "p2", code: CODE, expiresAt: "2026-12-06T00:00:00.000Z" }) : json({ ok: true });
    await post("/api/cloud/cloudflare/invite", { hostId: HOST, label: "ben@studio.test" });
    await post("/api/cloud/cloudflare/remove", { hostId: HOST, personId: "p2" });
    assert.deepEqual(seen.map((c) => [c.action, c.params.installId]), [["invite", HOST], ["remove-member", HOST]]);
  } finally { Cl.testHooks.confirm = undefined; }
});

// ---- moving a file in ----

const INFO = (limits: object) => ({ protocol: 1, filesProtocol: 4, server: "1.0.0", hostId: HOST, capabilities: ["comments", "hosted", "files", "file-transfer-v1", "file-transfer-parts", "extended-blob-paths", "whiteboard"], limits });
const tree = (dir: string): Record<string, string> => {
  const out: Record<string, string> = {};
  const walk = (d: string) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, f.name); if (f.isDirectory()) walk(p); else out[path.relative(dir, p)] = String(fs.statSync(p).size) + ":" + fs.readFileSync(p).toString("base64").slice(0, 40); } };
  walk(dir);
  return out;
};
const movePost = (pkg: string) => realFetch(`${base}/api/cloud/files/move?file=${encodeURIComponent(pkg)}`, { method: "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: JSON.stringify({ cloud: URL_ }) });

test("a move that the Cloud's caps would refuse stops before anything is created, and the source stays", async () => {
  await addCf();
  const pkg = path.join(tmp, "Design.canvas");
  fs.cpSync(path.resolve(import.meta.dirname, "..", "demos", "playground.canvas"), pkg, { recursive: true });
  const before = tree(pkg);
  answer = (c) => c.url.endsWith("/v1/info") ? json(INFO({ assetBytes: 1, fileBytes: 10, partBytes: 1024 })) : json({});
  const r = await movePost(pkg);
  const j = (await r.json()) as any;
  assert.equal(r.status, 413, JSON.stringify(j));
  assert.equal(j.code, "quota_asset");
  assert.ok(!calls.some((c) => c.method === "POST" && c.url.endsWith("/v1/files")), "no file was made in the Cloud");
  assert.deepEqual(tree(pkg), before);
});

test("a move cut off mid-upload leaves the source file exactly as it was, and tidies the Cloud's half import", async () => {
  await addCf();
  const pkg = path.join(tmp, "Design2.canvas");
  fs.cpSync(path.resolve(import.meta.dirname, "..", "demos", "playground.canvas"), pkg, { recursive: true });
  const before = tree(pkg);
  const origFetch = globalThis.fetch;
  answer = (c) => {
    if (c.url.endsWith("/v1/info")) return json(INFO({}));
    if (c.method === "POST" && c.url.endsWith("/v1/files")) return json({ id: "x" });
    if (c.method === "PUT") throw new TypeError("fetch failed");
    return json({});
  };
  const r = await movePost(pkg);
  assert.ok(r.status >= 400, `status ${r.status}`);
  assert.deepEqual(tree(pkg), before, "every byte of the source is still there");
  assert.ok(calls.some((c) => c.method === "DELETE" && /\/import$/.test(c.url)), "the half import was asked to go");
  assert.equal(globalThis.fetch, origFetch);
});

test("moveLimitProblem names the cap that is hit: one asset, or the file's media together", () => {
  const MB = 1048576;
  const limits = { assetBytes: 25 * MB, fileBytes: 250 * MB };
  assert.equal(Files.moveLimitProblem([MB, 25 * MB], limits), null);
  assert.equal(Files.moveLimitProblem([25 * MB + 1], limits)?.code, "quota_asset");
  assert.equal(Files.moveLimitProblem(Array(11).fill(24 * MB), limits)?.code, "quota_file");
  assert.equal(Files.moveLimitProblem([999 * MB], undefined), null, "a Cloud that states no caps is not second-guessed");
});

// ---- Connect Cloudflare: the routes the sheet uses (a fake wrangler, test/fixtures/fake-wrangler.mjs) ----

function fakeWrangler(mode: string): string {
  const file = path.join(tmp, `wrangler-${mode}.mjs`);
  fs.writeFileSync(file, fs.readFileSync(path.join(import.meta.dirname, "fixtures", "fake-wrangler.mjs"), "utf8").replace('const mode = "allow";', `const mode = ${JSON.stringify(mode)};`));
  return file;
}
const NONCE = "C".repeat(24);
const signInOf = async () => ((await (await realFetch(`${base}/api/cloud/cloudflare/status?nonce=${NONCE}`)).json()) as any).signIn;
const waitFor = async (ok: (s: any) => boolean) => { for (let i = 0; i < 250; i++) { const s = await signInOf(); if (s && ok(s)) return s; await new Promise((r) => setTimeout(r, 20)); } throw new Error("timed out"); };

test("Connect Cloudflare starts without a native approval, shows waiting, then signed in with the sign-in in the Keychain", async () => {
  const opened: string[] = [];
  Cl.testHooks.authDeps = { cli: () => fakeWrangler("allow"), open: (u) => { opened.push(u); } };
  try {
    const r = await post("/api/cloud/cloudflare/connect", { nonce: NONCE });
    assert.equal(r.status, 200);
    assert.equal(((await r.json()) as any).state, "waiting");
    await waitFor((s) => s.state === "signed_in");
    assert.equal(new URL(opened[0]).host, "dash.cloudflare.com");
    assert.equal(JSON.parse((await Sec.readSecret(`cf-api:pending:${NONCE}`))!).kind, "oauth");
  } finally { Cl.testHooks.authDeps = undefined; await Sec.deleteSecret(`cf-api:pending:${NONCE}`); }
});

test("Cancel on the sheet stops a sign-in that waits for the browser", async () => {
  Cl.testHooks.authDeps = { cli: () => fakeWrangler("hang"), open: () => {} };
  try {
    await post("/api/cloud/cloudflare/connect", { nonce: NONCE });
    await waitFor((s) => s.state === "waiting" && !!s.url);
    const c = await post("/api/cloud/cloudflare/connect/cancel", { nonce: NONCE });
    assert.equal(c.status, 200);
    await waitFor((s) => s.state === "cancelled");
    assert.equal(await Sec.readSecret(`cf-api:pending:${NONCE}`), null);
  } finally { Cl.testHooks.authDeps = undefined; }
});

test("Connect Cloudflare refuses a bad nonce and a request without the app's header", async () => {
  assert.equal((await post("/api/cloud/cloudflare/connect", { nonce: "bad" })).status, 400);
  const r = await realFetch(base + "/api/cloud/cloudflare/connect", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ nonce: NONCE }) });
  assert.equal(r.status, 403);
});
