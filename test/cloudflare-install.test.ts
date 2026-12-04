// The Cloudflare installer against a fake account (test/helpers-cloudflare.ts): token rules, the journal, the packaged
// bundle, update identity checks, the uninstall order and the Keychain encoding Swift writes.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { encodeKeychainValue } from "../cloud/protocol-share.ts";
import { ACCOUNT, API_TOKEN, FakeCloudflare, fakeBundle, OAUTH_TOKEN, sha } from "./helpers-cloudflare.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-cf-install-"));
const secretsFile = path.join(tmp, "secrets.json");
Object.assign(process.env, { CANVAS_CLOUD_SECRETS_FILE: secretsFile, CANVAS_STATE_DIR: path.join(tmp, "state") });
const Sec = await import("../src/cloud-secrets.ts");
const Inst = await import("../src/cloudflare-install.ts");
const Api = await import("../src/cloudflare-api.ts");
const Auth = await import("../src/cloudflare-auth.ts");

const NONCE = "n".repeat(20);
const bundleDir = path.join(tmp, "dist");
const bundle = fakeBundle(bundleDir);
let cf: FakeCloudflare;
let confirms: { action: string; params: any }[] = [];
let answer: { ok: true } | { ok: false; code: "needs_app" | "denied"; message: string } = { ok: true };
let added: string[] = [];
let removed: string[] = [];

const deps = (over: Partial<import("../src/cloudflare-install.ts").Deps> = {}): import("../src/cloudflare-install.ts").Deps => ({
  fetch: cf.fetch as typeof fetch,
  readToken: (a) => Auth.usableToken(a),
  confirm: async (action, params) => { confirms.push({ action, params }); return answer; },
  bundleDir, sleep: async () => {}, now: () => new Date(), readyMs: 5000,
  addCloud: (u) => { added.push(u); }, removeCloud: (u) => { removed.push(u); },
  ...over,
});
const state = () => path.join(tmp, "state", "cloudflare");
const records = () => (fs.existsSync(state()) ? fs.readdirSync(state()).filter((f) => f.endsWith(".json")) : []);
const readState = () => JSON.parse(fs.readFileSync(path.join(state(), records()[0]), "utf8"));

beforeEach(async () => {
  cf = new FakeCloudflare();
  confirms = []; added = []; removed = []; answer = { ok: true };
  fs.rmSync(secretsFile, { force: true });
  fs.rmSync(path.join(tmp, "state"), { recursive: true, force: true });
  await Sec.writeSecret(`cf-api:pending:${NONCE}`, JSON.stringify({ token: API_TOKEN }));
  cf.hasKeychain = () => { try { return Object.keys(JSON.parse(fs.readFileSync(secretsFile, "utf8"))).some((k) => k.startsWith("hosted:")); } catch { return false; } };
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const req = (over: object = {}) => ({ nonce: NONCE, accountId: ACCOUNT, planAck: false, ...over });

test("verify lists the accounts with deploy scope and plan; no billing access reads as unknown", async () => {
  cf.subscriptions = 403;
  const v = await Inst.verify(NONCE, deps());
  assert.deepEqual(v.accounts, [{ id: ACCOUNT, name: "Studio", canDeploy: true, plan: "unknown", turnstile: true, subdomain: "studio" }]);
  cf.subscriptions = [{ rate_plan: { id: "workers_paid" } }];
  assert.equal((await Inst.verify(NONCE, deps())).accounts[0].plan, "paid");
  cf.subscriptions = [{ rate_plan: { id: "free" } }];
  cf.canDeploy = false;
  const noScope = (await Inst.verify(NONCE, deps())).accounts[0];
  assert.equal(noScope.canDeploy, false);
});

test("a Free install uploads exactly the packaged modules, with the owner token already in the Keychain", async () => {
  const r = await Inst.install(req(), deps());
  assert.match(r.hostId, /^[0-9a-f-]{36}$/);
  assert.match(r.origin, /^https:\/\/canvas-cloud-[a-z2-7]{6}\.studio\.workers\.dev$/);
  assert.equal(r.url, `canvas-cloud://${r.hostId}`);
  assert.deepEqual(added, [r.url]);
  const up = cf.uploads[0];
  assert.deepEqual(up.modules, bundle.modules.map((m) => m.name), "the manifest's modules, no more, no fewer");
  assert.equal(up.metadata.main_module, "index.js");
  assert.deepEqual(up.metadata.migrations, { new_tag: "cf1", new_sqlite_classes: ["Team", "Room", "Share"] });
  assert.equal(up.metadata.observability.enabled, false);
  assert.equal(up.metadata.keep_bindings, undefined);
  assert.equal(cf.keychainAtUpload, true, "the owner token was in the Keychain before the upload");
  const owner = await Sec.readJoined(r.hostId);
  assert.equal(owner?.origin, r.origin);
  const script = cf.scripts.get(new URL(r.origin).host.split(".")[0])!;
  assert.equal(script.secrets.OWNER_BOOTSTRAP_HASH, sha(owner!.token), "the Worker holds only the hash");
  assert.ok(script.secrets.PEPPER && script.secrets.COOKIE_KEY);
  assert.equal(cf.bootstrapped?.hash, sha(owner!.token));
  assert.equal(JSON.parse(script.bindings.find((b) => b.name === "CAPS").text).plan, "free");
  assert.equal(up.metadata.limits, undefined, "no cpu limit on Free");
  const rl = up.metadata.bindings.filter((b: any) => b.type === "ratelimit");
  assert.equal(rl.length, 4);
  assert.equal(new Set(rl.map((b: any) => b.namespace_id)).size, 4);
});

test("the state file holds no secret, is private, and ends with done", async () => {
  const r = await Inst.install(req(), deps());
  const file = path.join(state(), `${r.hostId}.json`);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const text = fs.readFileSync(file, "utf8");
  const owner = await Sec.readJoined(r.hostId);
  assert.ok(!text.includes(owner!.token) && !text.includes(API_TOKEN));
  const j = JSON.parse(text);
  assert.equal(j.journal.at(-1).step, "done");
  assert.equal(j.plan, "free");
  assert.ok(j.scriptId && j.scriptTag === "cf1" && j.etag && j.deploymentId);
});

test("the API token only ever goes to api.cloudflare.com", async () => {
  await Inst.install(req(), deps());
  for (const c of cf.calls) if (!c.url.startsWith("https://api.cloudflare.com/")) assert.ok(!c.auth.includes(API_TOKEN), c.url);
  assert.ok(cf.calls.some((c) => c.url.startsWith("https://api.cloudflare.com/") && c.auth === `Bearer ${API_TOKEN}`));
});

test("a Paid or unknown plan needs the tick, and nothing is uploaded without it", async () => {
  cf.subscriptions = [{ rate_plan: { id: "workers_paid" } }];
  await assert.rejects(Inst.install(req(), deps()), (e: any) => e.code === "plan_ack");
  assert.equal(cf.uploads.length, 0);
  cf.subscriptions = 403;
  await assert.rejects(Inst.install(req(), deps()), (e: any) => e.code === "plan_ack");
  const r = await Inst.install(req({ planAck: true }), deps());
  assert.ok(r.hostId);
  assert.equal(readState().plan, "unknown");
  assert.notEqual(readState().planAckAt, null);
  assert.equal(JSON.parse(cf.uploads[0].metadata.bindings.find((b: any) => b.name === "CAPS").text).plan, "free", "unknown plan runs on the smaller caps");
});

test("a Paid install sets the cpu limit and the Paid caps", async () => {
  cf.subscriptions = [{ rate_plan: { id: "workers_paid" } }];
  await Inst.install(req({ planAck: true }), deps());
  assert.deepEqual(cf.uploads[0].metadata.limits, { cpu_ms: 50 });
  assert.equal(JSON.parse(cf.uploads[0].metadata.bindings.find((b: any) => b.name === "CAPS").text).plan, "paid");
});

test("Deny and needs_app change nothing in the account", async () => {
  answer = { ok: false, code: "denied", message: "You chose Deny in the app." };
  await assert.rejects(Inst.install(req(), deps()), (e: any) => e.code === "denied");
  answer = { ok: false, code: "needs_app", message: "This needs the Canvas app" };
  await assert.rejects(Inst.install(req(), deps()), (e: any) => e.code === "needs_app");
  assert.equal(cf.uploads.length, 0);
  assert.ok(!cf.log.some((l) => /^(PUT|POST|DELETE)/.test(l)), cf.log.join("\n"));
  assert.equal(confirms[0].action, "install");
  assert.deepEqual(confirms[0].params, { account: "Studio", accountId: ACCOUNT, plan: "free" });
});

test("a token without the Workers permission is refused before anything is changed", async () => {
  cf.canDeploy = false;
  await assert.rejects(Inst.install(req(), deps()), (e: any) => e.code === "scope");
  assert.equal(cf.uploads.length, 0);
});

test("no token in the Keychain is a clear refusal, not a crash", async () => {
  await Sec.deleteSecret(`cf-api:pending:${NONCE}`);
  await assert.rejects(Inst.install(req(), deps()), (e: any) => e.code === "no_token");
});

test("an account with no workers.dev name asks for one, then sets it", async () => {
  cf.subdomain = null;
  await assert.rejects(Inst.install(req(), deps()), (e: any) => e.code === "needs_subdomain");
  const r = await Inst.install(req({ subdomain: "anna-studio" }), deps());
  assert.match(r.origin, /\.anna-studio\.workers\.dev$/);
});

test("a name that already exists is never uploaded over", async () => {
  const first = new Set<string>();
  const orig = cf.fetch;
  cf.fetch = async (input: any, init: any = {}) => {
    const m = /workers\/scripts\/(canvas-cloud-[a-z2-7]{6})$/.exec(String(input));
    if (m && (init.method ?? "GET") === "GET" && first.size === 0) { first.add(m[1]); return new Response(JSON.stringify({ success: true, result: "x" }), { headers: { "content-type": "application/json" } }); }
    return orig(input, init);
  };
  const r = await Inst.install(req(), deps({ fetch: cf.fetch as typeof fetch }));
  assert.ok(!r.origin.includes([...first][0]), "picked another name");
  assert.equal(cf.uploads.length, 1);
});

test("an install that stopped after the upload resumes: same Worker, no second upload", async () => {
  cf.workerDown = 40; // the new Worker never answers
  await assert.rejects(Inst.install(req(), deps({ readyMs: 0 })), (e: any) => e.code === "not_ready");
  assert.equal(cf.uploads.length, 1);
  const first = readState();
  assert.ok(!first.journal.some((j: any) => j.step === "done"));
  cf.workerDown = 0;
  const r = await Inst.install(req(), deps());
  assert.equal(cf.uploads.length, 1, "no second upload");
  assert.equal(r.hostId, first.installId);
  assert.equal(r.origin, first.origin);
  assert.equal(records().length, 1);
  assert.equal(cf.bootstrapped?.hash, sha((await Sec.readJoined(r.hostId))!.token));
});

test("a lost bootstrap answer is asked again with the same token", async () => {
  cf.failNext.push({ match: /POST \/v1\/bootstrap/, times: 0, res: () => new Response("", { status: 503 }) });
  let drops = 1;
  const orig = cf.fetch;
  const f = async (input: any, init: any = {}) => {
    if (String(input).endsWith("/v1/bootstrap") && drops-- > 0) { await orig(input, init); throw new TypeError("fetch failed"); }
    return orig(input, init);
  };
  const r = await Inst.install(req(), deps({ fetch: f as typeof fetch }));
  assert.ok(r.hostId);
  assert.equal(cf.log.filter((l) => l === "WORKER POST /v1/bootstrap").length, 2);
});

test("an interrupted upload (script exists, not recorded) is adopted when it is ours, not uploaded over", async () => {
  // First run: Cloudflare took the upload but the answer was lost.
  const orig = cf.fetch;
  let lost = true;
  const f = async (input: any, init: any = {}) => {
    const res = await orig(input, init);
    if (lost && (init.method ?? "GET") === "PUT" && /workers\/scripts\/canvas-cloud-[a-z2-7]{6}$/.test(String(input))) { lost = false; throw new TypeError("fetch failed"); }
    return res;
  };
  await assert.rejects(Inst.install(req(), deps({ fetch: f as typeof fetch })));
  assert.equal(cf.uploads.length, 1);
  const r = await Inst.install(req(), deps({ fetch: f as typeof fetch }));
  assert.equal(cf.uploads.length, 1, "the script that is already there is adopted");
  assert.ok(r.hostId);
});

test("Turnstile asked for: the widget is made, its secret set, and it is journaled", async () => {
  const r = await Inst.install(req({ turnstile: true }), deps());
  const s = readState();
  assert.equal(s.turnstile.sitekey, [...cf.widgets][0]);
  const script = [...cf.scripts.values()][0];
  assert.ok(script.secrets.TURNSTILE_SECRET && script.secrets.TURNSTILE_SITEKEY);
  assert.ok(r.hostId);
});

// ---- update ----

async function installed() {
  const r = await Inst.install(req(), deps());
  await Sec.writeSecret(`cf-api:${r.hostId}`, JSON.stringify({ token: API_TOKEN }));
  return r;
}

test("an update keeps the secrets, sends no migration and records the new identity", async () => {
  const r = await installed();
  fakeBundle(bundleDir, "1.1.0");
  try {
    assert.equal(Inst.statusOf(r.hostId, { bundleDir }).updateAvailable, true);
    const before = readState();
    await Inst.update(r.hostId, undefined, deps());
    const up = cf.uploads.at(-1)!;
    assert.deepEqual(up.metadata.keep_bindings, ["secret_text"]);
    assert.equal(up.metadata.migrations, undefined);
    assert.ok(!up.metadata.bindings.some((b: any) => b.type === "secret_text"), "secrets are not sent again");
    const script = [...cf.scripts.values()][0];
    assert.equal(script.secrets.OWNER_BOOTSTRAP_HASH, sha((await Sec.readJoined(r.hostId))!.token), "the kept secrets survive");
    const after = readState();
    assert.equal(after.workerVersion, "1.1.0");
    assert.notEqual(after.etag, before.etag);
    assert.equal(Inst.statusOf(r.hostId, { bundleDir }).updateAvailable, false);
    assert.equal(confirms.at(-1)!.action, "update");
  } finally { fakeBundle(bundleDir, "1.0.0"); }
});

test("a Worker changed outside Canvas is never uploaded over: refused before the confirm", async () => {
  const r = await installed();
  const script = [...cf.scripts.values()][0];
  script.etag = "changed-by-someone-else";
  const uploads = cf.uploads.length, asked = confirms.length;
  await assert.rejects(Inst.update(r.hostId, undefined, deps()), (e: any) => e.code === "changed_outside" && /changed outside Canvas/.test(e.message));
  assert.equal(cf.uploads.length, uploads);
  assert.equal(confirms.length, asked);
  script.etag = readState().etag;
  script.tag = "someone-elses-tag";
  await assert.rejects(Inst.update(r.hostId, undefined, deps()), (e: any) => e.code === "changed_outside");
  script.tag = readState().scriptTag;
  const bindings = script.bindings.find((b) => b.name === "INSTALL_ID");
  bindings.text = "11111111-1111-4111-8111-111111111111";
  await assert.rejects(Inst.update(r.hostId, undefined, deps()), (e: any) => e.code === "changed_outside");
  assert.equal(cf.uploads.length, uploads);
});

test("an update with Deny changes nothing", async () => {
  const r = await installed();
  answer = { ok: false, code: "denied", message: "no" };
  const uploads = cf.uploads.length;
  await assert.rejects(Inst.update(r.hostId, undefined, deps()), (e: any) => e.code === "denied");
  assert.equal(cf.uploads.length, uploads);
});

test("repair owner sets OWNER_RESET at the next generation and the new token becomes the Mac's", async () => {
  const r = await installed();
  const old = (await Sec.readJoined(r.hostId))!.token;
  await Inst.repairOwner(r.hostId, undefined, deps());
  const script = [...cf.scripts.values()][0];
  const reset = JSON.parse(script.secrets.OWNER_RESET);
  const now = (await Sec.readJoined(r.hostId))!.token;
  assert.equal(reset.gen, 1);
  assert.notEqual(now, old);
  assert.equal(reset.hash, sha(now));
  assert.equal(readState().ownerGen, 1);
  assert.equal(await Sec.readSecret(`cf-repair:${r.hostId}`), null);
});

// ---- uninstall ----

test("uninstall locks, deletes the script, then the widget, the Keychain items and the state file, in that order", async () => {
  const r = await Inst.install(req({ turnstile: true }), deps());
  await Sec.writeSecret(`cf-api:${r.hostId}`, JSON.stringify({ token: API_TOKEN }));
  cf.log.length = 0;
  const out = await Inst.uninstall(r.hostId, undefined, deps());
  assert.equal(out.ok, true);
  const order = cf.log.filter((l) => /lock|DELETE/.test(l));
  assert.match(order[0], /WORKER POST \/v1\/admin\/lock/);
  assert.match(order[1], /DELETE .*workers\/scripts\/canvas-cloud-/);
  assert.match(order[2], /DELETE .*challenges\/widgets/);
  assert.ok(!cf.log.some((l) => l.includes("force")), "an ordinary delete, never force");
  assert.equal(cf.scripts.size, 0);
  assert.equal(cf.widgets.size, 0);
  assert.equal(await Sec.readSecret(`hosted:${r.hostId}`), null);
  assert.equal(await Sec.readSecret(`cf-api:${r.hostId}`), null);
  assert.equal(records().length, 0);
  assert.deepEqual(removed, [r.url]);
  assert.equal(confirms.at(-1)!.action, "uninstall");
});

test("a Worker changed outside Canvas is not locked or deleted", async () => {
  const r = await installed();
  [...cf.scripts.values()][0].etag = "other";
  cf.log.length = 0;
  await assert.rejects(Inst.uninstall(r.hostId, undefined, deps()), (e: any) => e.code === "changed_outside");
  assert.ok(!cf.log.some((l) => /lock|DELETE/.test(l)));
  assert.equal(cf.locked, false);
  assert.equal(cf.scripts.size, 1);
  assert.equal(records().length, 1);
});

test("a refused delete shows Cloudflare's reason, keeps the Keychain and the journal, and a retry resumes without locking again", async () => {
  const r = await installed();
  await Sec.writeSecret(`cf-api:${r.hostId}`, JSON.stringify({ token: API_TOKEN }));
  cf.refuseDelete = "This Worker has a Durable Object with data. Delete it first.";
  await assert.rejects(Inst.uninstall(r.hostId, undefined, deps()), (e: any) => /Durable Object with data/.test(e.message));
  assert.equal(cf.scripts.size, 1);
  assert.notEqual(await Sec.readSecret(`hosted:${r.hostId}`), null, "the owner token stays");
  assert.ok(readState().journal.some((j: any) => j.step === "uninstall:lock"));
  assert.ok(!readState().journal.some((j: any) => j.step === "uninstall:script"));
  cf.refuseDelete = null;
  cf.log.length = 0;
  await Inst.uninstall(r.hostId, undefined, deps());
  assert.ok(!cf.log.includes("WORKER POST /v1/admin/lock"), "the lock step was journaled, not repeated");
  assert.equal(cf.scripts.size, 0);
  assert.equal(records().length, 0);
});

test("uninstall's lock reaches the Worker as JSON and locks it", async () => {
  const r = await installed();
  await Inst.uninstall(r.hostId, undefined, deps());
  assert.equal(cf.locked, true);
});

test("a lock the Worker did not acknowledge is not journaled, so a retry after a refused delete locks again", async () => {
  const r = await installed();
  cf.lockDown = true;
  cf.refuseDelete = "This Worker has a Durable Object with data. Delete it first.";
  await assert.rejects(Inst.uninstall(r.hostId, undefined, deps()));
  assert.ok(!readState().journal.some((j: any) => j.step === "uninstall:lock"));
  cf.lockDown = false;
  cf.refuseDelete = null;
  await Inst.uninstall(r.hostId, undefined, deps());
  assert.equal(cf.locked, true);
});

test("a resumed uninstall checks the Worker again: one changed outside Canvas in between is not deleted", async () => {
  const r = await installed();
  cf.refuseDelete = "This Worker has a Durable Object with data. Delete it first.";
  await assert.rejects(Inst.uninstall(r.hostId, undefined, deps()));
  cf.refuseDelete = null;
  [...cf.scripts.values()][0].etag = "other";
  await assert.rejects(Inst.uninstall(r.hostId, undefined, deps()), (e: any) => e.code === "changed_outside");
  assert.equal(cf.scripts.size, 1);
});

test("an uninstall whose delete went through but whose answer was lost finishes on retry", async () => {
  const r = await installed();
  const orig = cf.fetch;
  let lost = true;
  const f = async (input: any, init: any = {}) => {
    const res = await orig(input, init);
    if (lost && init.method === "DELETE" && /workers\/scripts\/canvas-cloud-/.test(String(input))) { lost = false; throw new TypeError("fetch failed"); }
    return res;
  };
  await assert.rejects(Inst.uninstall(r.hostId, undefined, deps({ fetch: f as typeof fetch })));
  assert.equal(cf.scripts.size, 0);
  const out = await Inst.uninstall(r.hostId, undefined, deps({ fetch: f as typeof fetch }));
  assert.equal(out.ok, true);
  assert.equal(records().length, 0);
});

test("an interrupted upload whose name now belongs to another installation is refused, never uploaded over", async () => {
  const orig = cf.fetch;
  let lost = true;
  const f = async (input: any, init: any = {}) => {
    const res = await orig(input, init);
    if (lost && (init.method ?? "GET") === "PUT" && /workers\/scripts\/canvas-cloud-[a-z2-7]{6}$/.test(String(input))) { lost = false; throw new TypeError("fetch failed"); }
    return res;
  };
  await assert.rejects(Inst.install(req(), deps({ fetch: f as typeof fetch })));
  const script = [...cf.scripts.values()][0];
  script.bindings = script.bindings.map((b: any) => b.name === "INSTALL_ID" ? { ...b, text: "00000000-0000-4000-8000-000000000000" } : b);
  await assert.rejects(Inst.install(req(), deps({ fetch: f as typeof fetch })), (e: any) => e.code === "changed_outside");
  assert.equal(cf.uploads.length, 1, "not uploaded over");
});

test("every approval names the installation or the account it acts on, so it cannot approve another Cloud's", async () => {
  const r = await installed();
  assert.equal(confirms.find((c) => c.action === "install")!.params.accountId, ACCOUNT);
  await Inst.update(r.hostId, undefined, deps());
  await Inst.repairOwner(r.hostId, undefined, deps());
  await Inst.uninstall(r.hostId, undefined, deps());
  for (const action of ["update", "repair", "uninstall"]) assert.equal(confirms.find((c) => c.action === action)!.params.installId, r.hostId, action);
});

test("two updates at once run one after the other", async () => {
  const r = await installed();
  let running = 0, peak = 0;
  const orig = cf.fetch;
  const f = async (input: any, init: any = {}) => {
    if ((init.method ?? "GET") === "PUT" && /scripts\/canvas-cloud-[a-z2-7]{6}$/.test(String(input))) { running++; peak = Math.max(peak, running); await new Promise((x) => setTimeout(x, 20)); running--; }
    return orig(input, init);
  };
  await Promise.all([Inst.update(r.hostId, undefined, deps({ fetch: f as typeof fetch })), Inst.update(r.hostId, undefined, deps({ fetch: f as typeof fetch }))]);
  assert.equal(peak, 1);
});

// ---- a sign-in from Connect Cloudflare (OAuth) ----

const signIn = () => Sec.writeSecret(`cf-api:pending:${NONCE}`, JSON.stringify({ kind: "oauth", token: OAUTH_TOKEN, refresh: "oauthRefresh." + "R".repeat(30), expires: new Date(Date.now() + 3600_000).toISOString() }));

test("an OAuth sign-in lists the accounts through /memberships and /accounts, never /user/tokens/verify", async () => {
  await signIn();
  const v = await Inst.verify(NONCE, deps());
  assert.deepEqual(v.accounts.map((a) => [a.id, a.canDeploy]), [[ACCOUNT, true]]);
  assert.ok(cf.log.includes("GET /memberships"));
  assert.ok(!cf.log.some((l) => l.includes("tokens/verify")), cf.log.join("\n"));
});

test("an OAuth sign-in installs, with the Workers scope probed on the chosen account", async () => {
  await signIn();
  const r = await Inst.install(req({ planAck: true }), deps());
  assert.ok(r.hostId);
  assert.equal(cf.uploads.length, 1);
  assert.ok(cf.log.includes(`GET /accounts/${ACCOUNT}/workers/scripts`));
  assert.ok(!cf.log.some((l) => l.includes("tokens/verify")));
  assert.ok(cf.calls.filter((c) => c.url.startsWith("https://api.cloudflare.com/")).every((c) => c.auth === `Bearer ${OAUTH_TOKEN}`));
});

test("an OAuth sign-in without Turnstile access installs and skips the widget", async () => {
  await signIn();
  cf.canTurnstile = false;
  assert.equal((await Inst.verify(NONCE, deps())).accounts[0].turnstile, false);
  await Inst.install(req({ planAck: true, turnstile: true }), deps());
  assert.ok(readState().journal.some((j: any) => j.step === "turnstile:skipped"));
  assert.equal(cf.widgets.size, 0);
});

test("a sign-in Cloudflare no longer accepts asks to connect again", async () => {
  await signIn();
  cf.signedOut = true;
  await assert.rejects(Inst.verify(NONCE, deps()), (e: any) => e.code === "bad_token" && /Connect Cloudflare/.test(e.message));
});

// ---- the Keychain encoding Swift writes ----

test("a token written the way Swift writes it (base64 of UTF-8 JSON) is read through the real Keychain reader", async () => {
  const bin = path.join(tmp, "security-stub.sh");
  const stored = encodeKeychainValue({ token: API_TOKEN });
  fs.writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "find-generic-password" ]; then printf '%s\\n' '${stored}'; exit 0; fi\nexit 44\n`, { mode: 0o755 });
  const saved = { file: process.env.CANVAS_CLOUD_SECRETS_FILE };
  delete process.env.CANVAS_CLOUD_SECRETS_FILE;
  process.env.CANVAS_SECURITY_BIN = bin;
  try {
    assert.deepEqual(await Auth.usableToken("cf-api:pending:" + NONCE), { kind: "api", token: API_TOKEN });
    assert.equal(await Auth.usableToken("not an account!"), null);
  } finally {
    process.env.CANVAS_CLOUD_SECRETS_FILE = saved.file;
    delete process.env.CANVAS_SECURITY_BIN;
  }
});

test("the bundle is checked: a module that does not match its checksum stops the install", async () => {
  fs.appendFileSync(path.join(bundleDir, "viewer.client.js"), "// tampered");
  try {
    await assert.rejects(Inst.install(req(), deps()), (e: any) => e.code === "bundle_invalid");
    assert.equal(cf.uploads.length, 0);
  } finally { fakeBundle(bundleDir); }
});

const packaged = path.resolve(import.meta.dirname, "..", "cloud", "adapters", "cloudflare", "dist");
test("the packaged Worker bundle (dist/worker.json) installs against the fake account", { skip: fs.existsSync(path.join(packaged, "worker.json")) ? false : "the Worker bundle is not built here (pnpm --dir cloud/adapters/cloudflare build)" }, async () => {
  const r = await Inst.install(req(), deps({ bundleDir: packaged }));
  const names = JSON.parse(fs.readFileSync(path.join(packaged, "worker.json"), "utf8")).modules.map((m: { name: string }) => m.name);
  assert.deepEqual(cf.uploads[0].modules, names);
  assert.ok(r.hostId);
});

test("install progress by nonce shows the journal while and after the install runs", async () => {
  assert.deepEqual(Inst.installProgress(NONCE), { journal: [], done: false });
  cf.workerDown = 40;
  await assert.rejects(Inst.install(req(), deps({ readyMs: 0 })));
  const mid = Inst.installProgress(NONCE);
  assert.ok(mid.journal.some((j) => j.step === "upload") && !mid.done);
  cf.workerDown = 0;
  await Inst.install(req(), deps());
  assert.equal(Inst.installProgress(NONCE).done, true);
});

// ---- custom domain ----

async function installedWithTurnstile() {
  const r = await Inst.install(req({ turnstile: true }), deps());
  await Sec.writeSecret(`cf-api:${r.hostId}`, JSON.stringify({ token: API_TOKEN }));
  return r;
}

test("a custom domain attaches to the Worker, joins the Turnstile widget and becomes the share links' address", async () => {
  const r = await installedWithTurnstile();
  cf.zones.set("example.com", "active");
  const rec0 = readState(), workersHost = new URL(rec0.origin).host;
  const out = await Inst.setDomain(r.hostId, "share.example.com", deps());
  assert.deepEqual(out, { domain: "share.example.com" });
  assert.deepEqual(cf.domains.get("share.example.com"), { id: cf.domains.get("share.example.com")!.id, service: rec0.scriptName, zone: "zone-example.com" });
  assert.deepEqual(cf.widgetDomains.get(rec0.turnstile.sitekey), [workersHost, "share.example.com"]);
  assert.equal([...cf.scripts.values()][0].secrets.SHARE_DOMAIN, "share.example.com");
  assert.equal(readState().domain, "share.example.com");
  assert.equal(readState().origin, rec0.origin, "the app keeps talking to workers.dev");
  assert.equal(Inst.statusOf(r.hostId, { bundleDir }).domain, "share.example.com");
  assert.deepEqual(confirms.at(-1), { action: "set-domain", params: { account: "Studio", host: workersHost, installId: r.hostId, domain: "share.example.com" } });
});

test("a custom domain is refused before anything changes: bad name, no zone, zone not active yet, a record already there", async () => {
  const r = await installedWithTurnstile();
  const calls = () => cf.log.filter((l) => !l.startsWith("GET")).length;
  const before = calls();
  await assert.rejects(Inst.setDomain(r.hostId, "not a host", deps()), (e: any) => e.code === "invalid");
  await assert.rejects(Inst.setDomain(r.hostId, "x.workers.dev", deps()), (e: any) => e.code === "invalid");
  await assert.rejects(Inst.setDomain(r.hostId, "share.example.com", deps()), (e: any) => e.code === "no_zone" && /Add example\.com|add the domain/i.test(e.message));
  cf.zones.set("example.com", "pending");
  await assert.rejects(Inst.setDomain(r.hostId, "share.example.com", deps()), (e: any) => e.code === "zone_pending" && /Active/.test(e.message));
  assert.equal(calls(), before, "nothing was written");
  cf.zones.set("example.com", "active");
  cf.dnsTaken.add("share.example.com");
  await assert.rejects(Inst.setDomain(r.hostId, "share.example.com", deps()), (e: any) => e.code === "cloudflare" && /DNS/.test(e.message));
  assert.equal(readState().domain, undefined);
  assert.equal(cf.widgetDomains.size, 0, "the widget keeps its domains when the attach fails");
});

test("removing the custom domain detaches it, takes it off the widget and links go back to workers.dev", async () => {
  const r = await installedWithTurnstile();
  cf.zones.set("example.com", "active");
  await Inst.setDomain(r.hostId, "share.example.com", deps());
  const rec = readState();
  assert.deepEqual(await Inst.setDomain(r.hostId, null, deps()), { domain: null });
  assert.equal(cf.domains.size, 0);
  assert.deepEqual(cf.widgetDomains.get(rec.turnstile.sitekey), [new URL(rec.origin).host]);
  assert.equal([...cf.scripts.values()][0].secrets.SHARE_DOMAIN, undefined);
  assert.equal(readState().domain, undefined);
  assert.equal(confirms.at(-1)!.params.domain, null);
});

test("Deny in the app changes nothing on the domain", async () => {
  const r = await installedWithTurnstile();
  cf.zones.set("example.com", "active");
  answer = { ok: false, code: "denied", message: "You chose Deny in the app." };
  await assert.rejects(Inst.setDomain(r.hostId, "share.example.com", deps()), (e: any) => e.code === "denied");
  assert.equal(cf.domains.size, 0);
  assert.equal(readState().domain, undefined);
});

test("usage reads this month on a Paid account, once an hour, and hands each notice level out once", async () => {
  const r = await installed();
  cf.subscriptions = 403;
  cf.entitlements = [{ id: "containers.enabled", allocation: { value: true } }];
  const script = readState().scriptName;
  cf.namespaces = [{ id: "ns-room", script }];
  cf.analytics = { w: [{ sum: { requests: 8_500_000, cpuTimeUs: 0 }, dimensions: { scriptName: script } }], d: [], p: [], s: [], k: [] };
  let t = new Date("2026-12-04T09:00:00Z");
  const first = await Inst.usage(r.hostId, deps({ now: () => t }));
  assert.equal(first.plan, "paid");
  assert.equal(first.period.kind, "month");
  assert.equal(first.items.find((i) => i.key === "workerRequests")!.pct, 85);
  assert.deepEqual(first.notices.map((n) => n.level), [80]);
  const graphql = () => cf.log.filter((l) => l === "POST /graphql").length;
  assert.equal(graphql(), 1);
  t = new Date("2026-12-04T09:40:00Z");
  const cached = await Inst.usage(r.hostId, deps({ now: () => t }));
  assert.equal(graphql(), 1, "cached within the hour");
  assert.deepEqual(cached.notices, [], "a notice goes out once");
  t = new Date("2026-12-04T10:05:00Z");
  cf.analytics.w[0].sum.requests = 9_700_000;
  const later = await Inst.usage(r.hostId, deps({ now: () => t }));
  assert.equal(graphql(), 2);
  assert.deepEqual(later.notices.map((n) => n.level), [95]);
  assert.deepEqual((await Inst.usage(r.hostId, deps({ now: () => new Date("2026-12-04T11:10:00Z") }))).notices, [], "and the 95 once too");
});

test("usage says what to fix when the sign-in cannot read analytics", async () => {
  const r = await installed();
  cf.analyticsDenied = true;
  await assert.rejects(Inst.usage(r.hostId, deps()), (e: any) => e.code === "no_analytics" && /Account Analytics/.test(e.message));
});
