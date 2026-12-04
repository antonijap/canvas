// Installing, updating, repairing and removing a Cloud on the person's own Cloudflare account (spec section 5.1,
// v5.1 amendments 3, 4, 6 and 12). The Cloudflare credential only ever comes from the Keychain (cf-api:<id>, or
// cf-api:pending:<nonce> while installing): a sign-in from Connect Cloudflare (src/cloudflare-auth.ts writes it and
// refreshes it before use) or an API token the shell wrote. Every administrative route passes a native confirm
// first (src/native-confirm.ts). Steps are journaled before and after in stateDir()/cloudflare/<installId>.json (0600,
// no secrets), so an install or uninstall that stops halfway resumes by the ids it recorded.
//
// The Worker uploaded is exactly the packaged bundle: cloud/adapters/cloudflare/dist/worker.json lists its modules, each
// with a sha256 that is checked before upload.

import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  CF_LIMITS, checkBundleManifest, cleanCfOrigin, formatInviteV2, GUEST_NONCE, isInstallId,
  type ApprovalParams, type CfInstallRequest, type CfUsage, type CfInstallResult, type CfPerson, type CfPlan, type CfStatus, type CfVerifyResult,
  type InstallRecord, type WorkerBundleManifest,
} from "../cloud/protocol-share.ts";
import { newSecret } from "../cloud/adapters/mac/host.ts";
import { CfApi, CfError, uploadForm, type CfFetch } from "./cloudflare-api.ts";
import { AuthError, usableToken } from "./cloudflare-auth.ts";
import { hostedUrl } from "./cloud-config.ts";
import { deleteSecret, readJoined, writeSecret } from "./cloud-secrets.ts";
import { confirmInApp, type Confirm } from "./native-confirm.ts";
import { stateDir } from "./usage-counts.ts";
import { dueNotices, periodOf, readUsage, summarize, USAGE_TTL_MS } from "./cloudflare-usage.ts";

/** A failure the routes answer with, in the person's words. Never carries a token. */
export class InstallError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

export interface Deps {
  fetch: CfFetch;
  /** The credential in a Keychain item: an OAuth sign-in (refreshed if it runs out soon) or an API token. */
  readToken: (account: string) => Promise<{ kind: "api" | "oauth"; token: string } | null>;
  confirm: (action: Parameters<typeof confirmInApp>[0], params: ApprovalParams) => Promise<Confirm>;
  bundleDir: string;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  /** How long to wait for the new Worker to answer /v1/info. */
  readyMs: number;
  /** A Cloud added or removed in this process (src/cloud-config.ts). */
  addCloud: (url: string) => void;
  removeCloud: (url: string) => Promise<void> | void;
}

export const defaultBundleDir = () => process.env.CANVAS_WORKER_BUNDLE_DIR || path.resolve(import.meta.dirname, "..", "cloud", "adapters", "cloudflare", "dist");

export function defaultDeps(): Deps {
  return {
    fetch: (...a) => fetch(...a),
    readToken: (account) => usableToken(account),
    confirm: (action, params) => confirmInApp(action, params),
    bundleDir: defaultBundleDir(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => new Date(),
    readyMs: 60_000,
    addCloud: () => {},
    removeCloud: () => {},
  };
}

// ---------- state file ----------

const cfDir = () => path.join(stateDir(), "cloudflare");
const statePath = (id: string) => path.join(cfDir(), `${id}.json`);

export function readRecord(installId: string): InstallRecord | null {
  if (!isInstallId(installId)) return null;
  try { return JSON.parse(fs.readFileSync(statePath(installId), "utf8")) as InstallRecord; } catch { return null; }
}

function saveRecord(rec: InstallRecord): void {
  fs.mkdirSync(cfDir(), { recursive: true, mode: 0o700 });
  const tmp = statePath(rec.installId) + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, statePath(rec.installId));
}

function records(): InstallRecord[] {
  try { return fs.readdirSync(cfDir()).filter((f) => f.endsWith(".json")).map((f) => readRecord(f.slice(0, -5))).filter((r): r is InstallRecord => !!r); } catch { return []; }
}

const has = (rec: InstallRecord, step: string) => rec.journal.some((j) => j.step === step);
const idOf = (rec: InstallRecord, step: string) => rec.journal.find((j) => j.step === step)?.id;

/** Runs a step unless its completion is already journaled; journals before ("<step>:begin") and after ("<step>"). */
async function step<T>(rec: InstallRecord, d: Deps, name: string, fn: () => Promise<{ id?: string; value: T }>, again?: () => T | undefined): Promise<T | undefined> {
  if (has(rec, name)) return again?.();
  rec.journal.push({ step: `${name}:begin`, at: d.now().toISOString() });
  saveRecord(rec);
  const { id, value } = await fn();
  rec.journal.push({ step: name, ...(id ? { id } : {}), at: d.now().toISOString() });
  saveRecord(rec);
  return value;
}

const locks = new Map<string, Promise<unknown>>();
/** One update, uninstall or repair at a time per installation. */
function serialized<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(id) ?? Promise.resolve()).catch(() => {}).then(fn);
  locks.set(id, run);
  void run.catch(() => {}).finally(() => { if (locks.get(id) === run) locks.delete(id); });
  return run;
}

// ---------- the bundle ----------

export interface Bundle { manifest: WorkerBundleManifest; files: Map<string, Uint8Array> }

/** Reads dist/worker.json and every module it lists, checking each sha256. Throws InstallError when anything is off. */
export function loadBundle(dir: string): Bundle {
  let manifest: unknown;
  try { manifest = JSON.parse(fs.readFileSync(path.join(dir, "worker.json"), "utf8")); }
  catch { throw new InstallError(500, "bundle_missing", "This Canvas has no Cloud Worker to install. Update Canvas."); }
  const bad = checkBundleManifest(manifest);
  if (bad) throw new InstallError(500, "bundle_invalid", `The Cloud Worker bundle is not valid (${bad}). Update Canvas.`);
  const m = manifest as WorkerBundleManifest;
  const files = new Map<string, Uint8Array>();
  for (const mod of m.modules) {
    const bytes = fs.readFileSync(path.join(dir, mod.name));
    if (createHash("sha256").update(bytes).digest("hex") !== mod.sha256) throw new InstallError(500, "bundle_invalid", `The Cloud Worker file ${mod.name} does not match its checksum. Update Canvas.`);
    files.set(mod.name, bytes);
  }
  return { manifest: m, files };
}

// ---------- the script's metadata ----------

type RlIds = InstallRecord["rateLimitIds"];
const capsFor = (plan: CfPlan) => (plan === "free" ? CF_LIMITS.free : CF_LIMITS.paid);

function metadata(b: Bundle, rec: Pick<InstallRecord, "installId" | "plan" | "rateLimitIds">, o: { secrets?: Record<string, string>; update?: boolean }): Record<string, unknown> {
  // Unknown plan: the Free caps (the smaller ones) with the Paid wording shown to the person.
  const caps = capsFor(rec.plan === "unknown" ? "free" : rec.plan);
  const r = caps.rate;
  const rl = (name: keyof RlIds, limit: number) => ({ type: "ratelimit", name, namespace_id: String(rec.rateLimitIds[name]), simple: { limit, period: r.periodSec } });
  const bindings: Record<string, unknown>[] = [
    { type: "durable_object_namespace", name: "TEAM", class_name: "Team" },
    { type: "durable_object_namespace", name: "ROOM", class_name: "Room" },
    { type: "durable_object_namespace", name: "SHARE", class_name: "Share" },
    rl("RL_AUTH", r.auth), rl("RL_VIEW", r.view), rl("RL_COMMENT", r.comment), rl("RL_UNLOCK", r.unlock),
    { type: "plain_text", name: "INSTALL_ID", text: rec.installId },
    { type: "plain_text", name: "PLAN", text: rec.plan },
    { type: "plain_text", name: "CAPS", text: JSON.stringify(caps) },
    { type: "plain_text", name: "SERVER_VERSION", text: b.manifest.version },
    ...Object.entries(o.secrets ?? {}).map(([name, text]) => ({ type: "secret_text", name, text })),
  ];
  return {
    main_module: b.manifest.main_module,
    compatibility_date: b.manifest.compatibility_date,
    bindings,
    // First install creates the three classes at the fresh tag; an update only adds, so it sends no migration.
    ...(o.update ? { keep_bindings: ["secret_text"] } : { migrations: { new_tag: "cf1", new_sqlite_classes: ["Team", "Room", "Share"] } }),
    observability: { enabled: false },
    logpush: false,
    ...(rec.plan === "paid" && caps.cpuMs ? { limits: { cpu_ms: caps.cpuMs } } : {}),
  };
}

const randomInt31 = () => (randomBytes(4).readUInt32BE() & 0x7fffffff) || 1;
const base32 = (n: number) => { const a = "abcdefghijklmnopqrstuvwxyz234567"; return Array.from(randomBytes(n), (b) => a[b % 32]).join(""); };
const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");
const ACCOUNT_ID = /^[0-9a-f]{32}$/i;
const SUBDOMAIN = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

async function token(d: Deps, account: string): Promise<{ kind: "api" | "oauth"; token: string }> {
  let t: Awaited<ReturnType<Deps["readToken"]>>;
  try { t = await d.readToken(account); } catch (e) { return refusal(e); }
  if (!t) throw new InstallError(401, "no_token", "Canvas is not connected to Cloudflare for this Cloud. Click Connect Cloudflare.");
  return t;
}
const apiFor = async (d: Deps, account: string) => new CfApi((await token(d, account)).token, d.fetch);

const refusal = (e: unknown): never => {
  if (e instanceof InstallError) throw e;
  if (e instanceof AuthError) throw new InstallError(e.status, e.code, e.message);
  if (e instanceof CfError) throw new InstallError(e.status === 0 ? 502 : e.status === 401 || e.status === 403 ? 403 : 502, e.status === 0 ? "down" : "cloudflare", e.message);
  throw e;
};

// ---------- verify ----------

/**
 * Checks the sign-in (or pasted token) and lists the accounts it can use, with what each can do and its plan. An OAuth
 * sign-in is checked with /memberships (Cloudflare's /user/tokens/verify is for API tokens only).
 */
export async function verify(nonce: string, d: Deps): Promise<CfVerifyResult> {
  if (!GUEST_NONCE.test(nonce)) throw new InstallError(400, "invalid", "nonce is not valid");
  const t = await token(d, `cf-api:pending:${nonce}`);
  const api = new CfApi(t.token, d.fetch);
  try {
    if (t.kind === "oauth" ? !(await api.signedIn()) : !(await api.verify())) {
      throw new InstallError(401, "bad_token", t.kind === "oauth"
        ? "Cloudflare no longer accepts Canvas's sign-in. Click Connect Cloudflare and allow it again."
        : "Cloudflare does not accept this token. Create a new one and paste it again.");
    }
    const accounts: CfVerifyResult["accounts"] = [];
    for (const a of await api.accounts()) {
      const canDeploy = await api.canDeploy(a.id);
      accounts.push({
        id: a.id, name: a.name, canDeploy,
        plan: canDeploy ? await api.plan(a.id) : "unknown",
        turnstile: canDeploy ? await api.canTurnstile(a.id) : false,
        subdomain: canDeploy ? await api.subdomain(a.id) : null,
      });
    }
    return { accounts };
  } catch (e) { return refusal(e); }
}

// ---------- install ----------

async function readyAt(origin: string, installId: string, d: Deps): Promise<void> {
  const end = d.now().getTime() + d.readyMs;
  for (let tries = 0; ; tries++) {
    try {
      const r = await d.fetch(`${origin}/v1/info`, { redirect: "error", signal: AbortSignal.timeout(10_000) });
      const j = r.ok ? await r.json().catch(() => null) as { hostId?: string } | null : null;
      if (j) {
        if (j.hostId !== installId) throw new InstallError(409, "wrong_cloud", "The new Worker answers as a different Cloud. Nothing was set up.");
        return;
      }
    } catch (e) { if (e instanceof InstallError) throw e; }
    if (d.now().getTime() >= end && tries > 0) throw new InstallError(504, "not_ready", "The Worker was uploaded but does not answer yet. Try Install again in a minute: it picks up where it stopped.");
    await d.sleep(2000);
  }
}

async function bootstrapOwner(origin: string, ownerToken: string, deviceName: string, installId: string, d: Deps): Promise<void> {
  let last: unknown;
  // Bootstrap is idempotent for the same token, so a lost answer is simply asked again.
  for (let i = 0; i < 3; i++) {
    try {
      const r = await d.fetch(`${origin}/v1/bootstrap`, {
        method: "POST",
        headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ device: { name: deviceName } }),
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const j = await r.json().catch(() => null) as { hostId?: string } | null;
      if (r.ok && j?.hostId === installId) return;
      if (r.status >= 400 && r.status < 500) throw new InstallError(409, "bootstrap_refused", "The new Worker did not accept this Mac as its owner. Remove it from Cloudflare and install again.");
      last = new Error(`status ${r.status}`);
    } catch (e) { if (e instanceof InstallError) throw e; last = e; }
    await d.sleep(1000);
  }
  throw new InstallError(502, "down", `The new Worker did not answer when Canvas became its owner (${(last as Error)?.message ?? "no answer"}). Try Install again: it picks up where it stopped.`);
}

/** The install a pasted token (its nonce) started, so the shell can show its journal while it runs. */
const progress = new Map<string, string>();
export function installProgress(nonce: string): { journal: { step: string; at: string }[]; done: boolean } {
  const id = progress.get(nonce);
  const rec = id ? readRecord(id) : null;
  return { journal: (rec?.journal ?? []).map((j) => ({ step: j.step, at: j.at })), done: !!rec && has(rec, "done") };
}

/** Installs the Worker in the account, or picks an interrupted install of that account up where it stopped. */
export async function install(req: CfInstallRequest, d: Deps, deviceName = "This Mac"): Promise<CfInstallResult> {
  if (!GUEST_NONCE.test(req.nonce ?? "")) throw new InstallError(400, "invalid", "nonce is not valid");
  if (!ACCOUNT_ID.test(req.accountId ?? "")) throw new InstallError(400, "invalid", "accountId is not valid");
  if (req.subdomain !== undefined && !SUBDOMAIN.test(req.subdomain)) throw new InstallError(400, "invalid", "That is not a valid workers.dev name: use letters, digits and dashes.");
  const bundle = loadBundle(d.bundleDir);
  const api = await apiFor(d, `cf-api:pending:${req.nonce}`);
  try {
    const account = (await api.accounts()).find((a) => a.id === req.accountId);
    if (!account) throw new InstallError(404, "not_found", "Canvas's Cloudflare access does not reach that account.");
    if (!(await api.canDeploy(account.id))) throw new InstallError(403, "scope", "Canvas's Cloudflare access cannot deploy Workers in that account.");
    // The plan is read again now (v5.1 #11): Paid and unknown need the person's tick.
    const plan = await api.plan(account.id);
    if (plan !== "free" && req.planAck !== true) throw new InstallError(400, "plan_ack", "Tick \"I understand\" to install on a Paid or unknown plan.");
    const unfinished = records().find((r) => r.accountId === account.id && !has(r, "done"));
    const rec: InstallRecord = unfinished ?? {
      installId: randomUUID(), accountId: account.id, accountName: account.name, scriptName: "", scriptId: "", scriptTag: "", deploymentId: "", versionId: "", etag: "",
      subdomain: "", origin: "", ownerGen: 0, plan, planAckAt: null, workerVersion: bundle.manifest.version,
      rateLimitIds: { RL_AUTH: randomInt31(), RL_VIEW: randomInt31(), RL_COMMENT: randomInt31(), RL_UNLOCK: randomInt31() }, journal: [],
    };
    rec.plan = plan;
    if (plan !== "free") rec.planAckAt = d.now().toISOString();
    const ok = await d.confirm("install", { account: account.name, accountId: account.id, plan });
    if (!ok.ok) throw new InstallError(ok.code === "needs_app" ? 409 : 403, ok.code, ok.message);
    saveRecord(rec);
    progress.set(req.nonce, rec.installId);
    return await serialized(rec.installId, () => runInstall(rec, req, api, bundle, d, deviceName));
  } catch (e) { return refusal(e); }
}

async function runInstall(rec: InstallRecord, req: CfInstallRequest, api: CfApi, b: Bundle, d: Deps, deviceName: string): Promise<CfInstallResult> {
  const a = rec.accountId;
  // 1. the workers.dev subdomain
  await step(rec, d, "subdomain", async () => {
    let sub = await api.subdomain(a);
    if (!sub) {
      if (!req.subdomain) throw new InstallError(422, "needs_subdomain", "This account has no workers.dev name yet. Choose one.");
      sub = await api.setSubdomain(a, req.subdomain);
    }
    rec.subdomain = sub;
    return { id: sub, value: sub };
  }, () => { rec.subdomain = idOf(rec, "subdomain") ?? rec.subdomain; return undefined; });
  // 2. a name that does not exist yet (random, so a collision is unlikely; checked, not assumed)
  await step(rec, d, "name", async () => {
    for (let i = 0; i < 8; i++) {
      const name = `canvas-cloud-${base32(6)}`;
      if (!(await api.scriptExists(a, name))) { rec.scriptName = name; rec.origin = `https://${name}.${rec.subdomain}.workers.dev`; return { id: name, value: name }; }
    }
    throw new InstallError(502, "name_taken", "Could not find a free Worker name. Try again.");
  });
  if (!cleanCfOrigin(rec.origin)) throw new InstallError(500, "invalid", "The Worker's address is not a workers.dev address.");
  // 3. the owner token goes to the Keychain before anything is uploaded: a crash after the upload still has it
  await step(rec, d, "keychain", async () => {
    const t = newSecret("ccd");
    if (!(await writeSecret(`hosted:${rec.installId}`, JSON.stringify({ token: t, origin: rec.origin })))) throw new InstallError(500, "keychain", "Could not save to the Keychain.");
    return { value: t };
  });
  const owner = await readJoined(rec.installId);
  if (!owner?.token || owner.origin !== rec.origin) throw new InstallError(500, "keychain", "Could not read the owner token back from the Keychain.");
  // 4. upload, with the secrets made here
  if (has(rec, "upload:begin") && !has(rec, "upload")) {
    // Stopped during the upload: if the script is there and is ours, it counts as uploaded. One that answers as
    // another installation is never uploaded over.
    const id = await api.identity(a, rec.scriptName);
    if (id && id.installId !== rec.installId) throw new InstallError(409, "changed_outside", "A Worker of this name was made outside Canvas. Nothing was changed.");
    if (id) {
      Object.assign(rec, { scriptId: id.scriptId, scriptTag: id.scriptTag, etag: id.etag });
      rec.journal.push({ step: "upload", id: id.scriptId, at: d.now().toISOString() });
      saveRecord(rec);
    }
  }
  await step(rec, d, "upload", async () => {
    // Create only: the name was free when it was chosen and must still be free now.
    if (await api.scriptExists(a, rec.scriptName)) throw new InstallError(409, "changed_outside", "A Worker of this name was made outside Canvas. Nothing was changed.");
    const secrets = { PEPPER: randomBytes(32).toString("base64url"), COOKIE_KEY: randomBytes(32).toString("base64url"), OWNER_BOOTSTRAP_HASH: sha256Hex(owner.token) };
    const r = await api.upload(a, rec.scriptName, uploadForm(metadata(b, rec, { secrets }), b.manifest, b.files));
    if (!r.id || !r.tag || !r.etag) throw new InstallError(502, "cloudflare", "Cloudflare did not say what it recorded for the Worker.");
    Object.assign(rec, { scriptId: r.id, scriptTag: r.tag, etag: r.etag, workerVersion: b.manifest.version });
    return { id: r.id, value: r };
  });
  await recordIdentity(rec, api, d);
  // 5. workers.dev on, previews off
  await step(rec, d, "workersdev", async () => { await api.enableSubdomain(a, rec.scriptName); return { value: true }; });
  // 6. optional Turnstile for guest comments
  if (req.turnstile && !has(rec, "turnstile") && !has(rec, "turnstile:skipped")) {
    try {
      await step(rec, d, "turnstile", async () => {
        const w = await api.createTurnstile(a, new URL(rec.origin).host);
        if (!w.sitekey || !w.secret) throw new InstallError(502, "cloudflare", "Cloudflare did not make the Turnstile widget.");
        rec.turnstile = { widgetId: w.sitekey, sitekey: w.sitekey };
        saveRecord(rec);
        await api.setSecret(a, rec.scriptName, "TURNSTILE_SECRET", w.secret);
        await api.setSecret(a, rec.scriptName, "TURNSTILE_SITEKEY", w.sitekey);
        return { id: w.sitekey, value: true };
      });
      await recordIdentity(rec, api, d);
    } catch (e) {
      if (!(e instanceof CfError || e instanceof InstallError)) throw e;
      rec.journal.push({ step: "turnstile:skipped", at: d.now().toISOString() });
      saveRecord(rec);
    }
  }
  // 7. wait for the Worker, then become its owner
  await step(rec, d, "ready", async () => { await readyAt(rec.origin, rec.installId, d); return { value: true }; });
  await step(rec, d, "bootstrap", async () => { await bootstrapOwner(rec.origin, owner.token, deviceName, rec.installId, d); return { value: true }; });
  rec.journal.push({ step: "done", at: d.now().toISOString() });
  saveRecord(rec);
  d.addCloud(hostedUrl(rec.installId));
  return { url: hostedUrl(rec.installId), hostId: rec.installId, origin: rec.origin };
}

/** Reads back what Cloudflare now holds for the script and records it, so the next update compares against it. */
async function recordIdentity(rec: InstallRecord, api: CfApi, d: Deps): Promise<void> {
  const id = await api.identity(rec.accountId, rec.scriptName);
  if (!id || id.installId !== rec.installId) throw new InstallError(409, "changed_outside", "This Worker was changed outside Canvas. Nothing was changed.");
  Object.assign(rec, { scriptId: id.scriptId, scriptTag: id.scriptTag || rec.scriptTag, etag: id.etag || rec.etag, deploymentId: id.deploymentId, versionId: id.versionId });
  saveRecord(rec);
}

/** Refuses unless Cloudflare still holds the Worker Canvas recorded: same script, tag, content and deployment (v5.1 #4). */
async function checkIdentity(rec: InstallRecord, api: CfApi): Promise<void> {
  const id = await api.identity(rec.accountId, rec.scriptName);
  const same = id && id.scriptId === rec.scriptId && id.scriptTag === rec.scriptTag && id.etag === rec.etag && id.installId === rec.installId
    && (!rec.deploymentId || id.deploymentId === rec.deploymentId) && (!rec.versionId || id.versionId === rec.versionId);
  if (!same) throw new InstallError(409, "changed_outside", "This Worker was changed outside Canvas. Nothing was changed.");
}

// ---------- update, repair, uninstall ----------

async function load(hostId: string, nonce: string | undefined, d: Deps): Promise<{ rec: InstallRecord; api: CfApi }> {
  const rec = readRecord(hostId);
  if (!rec || !has(rec, "done")) throw new InstallError(404, "not_found", "Canvas did not install this Cloud, so it cannot manage it.");
  if (nonce !== undefined && !GUEST_NONCE.test(nonce)) throw new InstallError(400, "invalid", "nonce is not valid");
  return { rec, api: await apiFor(d, nonce ? `cf-api:pending:${nonce}` : `cf-api:${hostId}`) };
}

/** Uploads the packaged Worker over the installed one, keeping its secrets. Refuses if the Worker was changed outside Canvas. */
export function update(hostId: string, nonce: string | undefined, d: Deps): Promise<{ workerVersion: string }> {
  return serialized(hostId, async () => {
    try {
      const { rec, api } = await load(hostId, nonce, d);
      const b = loadBundle(d.bundleDir);
      await checkIdentity(rec, api); // before anything is asked or changed
      const plan = await api.plan(rec.accountId);
      const ok = await d.confirm("update", { account: rec.accountName, host: new URL(rec.origin).host, installId: rec.installId, plan });
      if (!ok.ok) throw new InstallError(ok.code === "needs_app" ? 409 : 403, ok.code, ok.message);
      rec.plan = plan;
      const r = await api.upload(rec.accountId, rec.scriptName, uploadForm(metadata(b, rec, { update: true }), b.manifest, b.files));
      rec.workerVersion = b.manifest.version;
      Object.assign(rec, { scriptId: r.id || rec.scriptId, scriptTag: r.tag || rec.scriptTag, etag: r.etag || rec.etag });
      saveRecord(rec);
      await recordIdentity(rec, api, d);
      return { workerVersion: rec.workerVersion };
    } catch (e) { return refusal(e); }
  });
}

/** Gives this Mac a new owner token and permanently retires the old owner devices (OWNER_RESET generation + 1). */
export function repairOwner(hostId: string, nonce: string | undefined, d: Deps, deviceName = "This Mac"): Promise<{ ok: true }> {
  return serialized(hostId, async () => {
    try {
      const { rec, api } = await load(hostId, nonce, d);
      await checkIdentity(rec, api);
      const ok = await d.confirm("repair", { account: rec.accountName, host: new URL(rec.origin).host, installId: rec.installId });
      if (!ok.ok) throw new InstallError(ok.code === "needs_app" ? 409 : 403, ok.code, ok.message);
      const next = newSecret("ccd");
      const gen = rec.ownerGen + 1;
      // The new token is in the Keychain before the Worker learns its hash.
      if (!(await writeSecret(`cf-repair:${hostId}`, JSON.stringify({ token: next, origin: rec.origin })))) throw new InstallError(500, "keychain", "Could not save to the Keychain.");
      await api.setSecret(rec.accountId, rec.scriptName, "OWNER_RESET", JSON.stringify({ gen, hash: sha256Hex(next) }));
      rec.ownerGen = gen;
      saveRecord(rec);
      await recordIdentity(rec, api, d);
      await bootstrapOwner(rec.origin, next, deviceName, hostId, d);
      if (!(await writeSecret(`hosted:${hostId}`, JSON.stringify({ token: next, origin: rec.origin })))) throw new InstallError(500, "keychain", "Could not save to the Keychain.");
      await deleteSecret(`cf-repair:${hostId}`);
      return { ok: true } as const;
    } catch (e) { return refusal(e); }
  });
}

/**
 * Removes the Cloud from the account. Order (v5.1 #4): the identity is checked first and a mismatch refuses before
 * anything is locked; then the Worker closes its public routes; then an ordinary delete of the script (Cloudflare's
 * reason is shown if it refuses, and the journal keeps the step); then the Turnstile widget, the Keychain items and the
 * state file. A step already journaled is not repeated, so a stopped uninstall resumes.
 */
export function uninstall(hostId: string, nonce: string | undefined, d: Deps): Promise<{ ok: true; warnings: string[] }> {
  return serialized(hostId, async () => {
    try {
      const rec = readRecord(hostId);
      if (!rec) throw new InstallError(404, "not_found", "Canvas did not install this Cloud, so it cannot remove it.");
      const api = await apiFor(d, nonce ? `cf-api:pending:${nonce}` : `cf-api:${hostId}`);
      const resuming = has(rec, "uninstall:begin");
      // Checked on every run, a resumed one too, until the script is deleted: a Worker changed outside Canvas meanwhile
      // is not locked or deleted.
      if (!has(rec, "uninstall:script")) {
        // A delete that went through with its answer lost: the script is gone, so that step is done.
        if (has(rec, "uninstall:script:begin") && !(await api.identity(rec.accountId, rec.scriptName))) {
          rec.journal.push({ step: "uninstall:script", at: d.now().toISOString() });
          saveRecord(rec);
        } else await checkIdentity(rec, api);
      }
      const ok = await d.confirm("uninstall", { account: rec.accountName, host: new URL(rec.origin).host, installId: rec.installId });
      if (!ok.ok) throw new InstallError(ok.code === "needs_app" ? 409 : 403, ok.code, ok.message);
      const warnings: string[] = [];
      if (!resuming) { rec.journal.push({ step: "uninstall:begin", at: d.now().toISOString() }); saveRecord(rec); }
      const owner = await readJoined(hostId);
      // The lock is journaled only once the Worker acknowledged it: a lock that failed is tried again on the next run.
      if (!has(rec, "uninstall:lock") && !has(rec, "uninstall:script")) {
        let locked = false;
        try {
          if (owner?.token) {
            const r = await d.fetch(`${rec.origin}/v1/admin/lock`, {
              method: "POST", headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" }, body: "{}",
              redirect: "error", signal: AbortSignal.timeout(15_000),
            });
            locked = r.ok;
            if (!r.ok) warnings.push("The Worker did not confirm it was locked; it is deleted next.");
          }
        } catch { warnings.push("The Worker could not be reached to lock it; it is deleted next."); }
        if (locked) { rec.journal.push({ step: "uninstall:lock", at: d.now().toISOString() }); saveRecord(rec); }
      }
      await step(rec, d, "uninstall:script", async () => {
        // Checked again right before the delete, so nothing changed in between is removed.
        await checkIdentity(rec, api);
        await api.deleteScript(rec.accountId, rec.scriptName);
        return { value: true };
      });
      if (rec.turnstile) {
        await step(rec, d, "uninstall:turnstile", async () => {
          try { await api.deleteTurnstile(rec.accountId, rec.turnstile!.widgetId); }
          catch (e) { if (!(e instanceof CfError)) throw e; warnings.push(`The Turnstile widget stays in your account: ${e.message}`); }
          return { value: true };
        });
      }
      await step(rec, d, "uninstall:keychain", async () => {
        for (const acct of [`hosted:${hostId}`, `cf-api:${hostId}`, `cf-repair:${hostId}`]) await deleteSecret(acct);
        return { value: true };
      });
      await d.removeCloud(hostedUrl(hostId));
      fs.rmSync(statePath(hostId), { force: true });
      return { ok: true, warnings };
    } catch (e) { return refusal(e); }
  });
}

// ---------- custom domain ----------

const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/**
 * Gives share links their own address: `domain` (a hostname on a zone in the Cloud's Cloudflare account, Active) is
 * attached to the Worker as a Workers Custom Domain, added to the Turnstile widget and set as SHARE_DOMAIN, which the
 * Worker uses for link addresses. The app keeps talking to workers.dev. null takes it off again. Nothing changes
 * before the checks pass and the person allows it; a failed attach leaves the widget and the Worker as they were.
 */
export function setDomain(hostId: string, domain: string | null, d: Deps, nonce?: string): Promise<{ domain: string | null }> {
  return serialized(hostId, async () => {
    try {
      const want = domain === null ? null : String(domain).trim().toLowerCase().replace(/\.$/, "");
      if (want !== null && (!HOSTNAME.test(want) || /(^|\.)workers\.dev$/.test(want) || /(^|\.)pages\.dev$/.test(want))) {
        throw new InstallError(400, "invalid", "Type a hostname on your own domain, like share.example.com.");
      }
      const { rec, api } = await load(hostId, nonce, d);
      if ((rec.domain ?? null) === want) return { domain: want };
      let zone: { id: string; status: string } | null = null;
      if (want) {
        const labels = want.split(".");
        for (let i = 0; i < labels.length - 1 && !zone; i++) zone = await api.zone(rec.accountId, labels.slice(i).join("."));
        const apex = labels.slice(-2).join(".");
        if (!zone) throw new InstallError(400, "no_zone", `Add ${apex} to the same Cloudflare account first (Cloudflare > Add a domain), then try again.`);
        if (zone.status !== "active") throw new InstallError(409, "zone_pending", `Cloudflare does not show ${apex} as Active yet. Once its nameservers point to Cloudflare and the domain shows Active, try again.`);
      }
      await checkIdentity(rec, api);
      const workersHost = new URL(rec.origin).host;
      const ok = await d.confirm("set-domain", { account: rec.accountName, host: workersHost, installId: rec.installId, domain: want });
      if (!ok.ok) throw new InstallError(ok.code === "needs_app" ? 409 : 403, ok.code, ok.message);
      const oldId = rec.domainId;
      let newId: string | undefined;
      if (want) newId = (await api.attachDomain(rec.accountId, want, rec.scriptName, zone!.id)).id;
      if (oldId) await api.detachDomain(rec.accountId, oldId);
      if (rec.turnstile) await api.setTurnstileDomains(rec.accountId, rec.turnstile.sitekey, want ? [workersHost, want] : [workersHost]);
      if (want) await api.setSecret(rec.accountId, rec.scriptName, "SHARE_DOMAIN", want);
      else await api.deleteSecret(rec.accountId, rec.scriptName, "SHARE_DOMAIN");
      if (want) Object.assign(rec, { domain: want, domainId: newId }); else { delete rec.domain; delete rec.domainId; }
      rec.journal.push({ step: want ? "domain:set" : "domain:removed", at: d.now().toISOString() });
      saveRecord(rec);
      await recordIdentity(rec, api, d);
      return { domain: want };
    } catch (e) { return refusal(e); }
  });
}

const usageCache = new Map<string, { at: number; usage: Omit<CfUsage, "notices"> }>();

/**
 * This Cloud's account usage against its plan, read from Cloudflare at most once an hour (cached here). Each notice
 * level (80%, 95%) of each item is handed out once per period; what was handed out is kept in the install record.
 */
export function usage(hostId: string, d: Deps, o: { claim?: boolean } = {}): Promise<CfUsage> {
  return serialized(hostId, async () => {
    try {
      const rec = readRecord(hostId);
      if (!rec || !has(rec, "done")) throw new InstallError(404, "not_found", "Canvas did not install this Cloud, so it cannot read its usage.");
      const now = d.now();
      let hit = usageCache.get(hostId);
      if (!hit || now.getTime() - hit.at >= USAGE_TTL_MS || now.getTime() < hit.at) {
        const api = await apiFor(d, `cf-api:${hostId}`);
        const plan = await api.plan(rec.accountId);
        let raw;
        try { raw = await readUsage(api, rec.accountId, rec.scriptName, periodOf(plan, now)); }
        catch (e) {
          if (e instanceof CfError && e.status === 403) throw new InstallError(403, "no_analytics",
            "This sign-in cannot read Cloudflare's analytics. Sign in to Cloudflare again in Settings > Cloud, or give the API token Account Analytics: Read.");
          throw e;
        }
        hit = { at: now.getTime(), usage: summarize(raw.account, raw.cloud, plan, now) };
        usageCache.set(hostId, hit);
      }
      const key = periodOf(hit.usage.plan, new Date(hit.usage.readAt)).key;
      if (o.claim === false) return { ...hit.usage, notices: [] };
      const due = dueNotices(hit.usage.items, rec.usageSeen ?? [], key, hit.usage.limitsOf === "paid" ? "Workers Paid" : "Workers Free");
      if (due.notices.length || (rec.usageSeen ?? []).length !== due.seen.length) { rec.usageSeen = due.seen; saveRecord(rec); }
      return { ...hit.usage, notices: due.notices };
    } catch (e) { return refusal(e); }
  });
}

/** What Settings and MCP show about an installed Cloud. */
export function statusOf(hostId: string, d: Pick<Deps, "bundleDir">): CfStatus {
  const rec = readRecord(hostId);
  if (!rec || !has(rec, "done")) return { installed: false, plan: "unknown", workerVersion: null, updateAvailable: false, host: null, domain: null };
  let bundle: string | null = null;
  try { bundle = (JSON.parse(fs.readFileSync(path.join(d.bundleDir, "worker.json"), "utf8")) as { version?: string }).version ?? null; } catch { /* no bundle shipped */ }
  return { installed: true, plan: rec.plan, workerVersion: rec.workerVersion, updateAvailable: !!bundle && bundle !== rec.workerVersion, host: new URL(rec.origin).host, domain: rec.domain ?? null };
}

/** The installation record of a Cloud this Mac installed (for share links and people routes), or null. */
export const installedRecord = (hostId: string): InstallRecord | null => {
  const rec = readRecord(hostId);
  return rec && has(rec, "done") ? rec : null;
};

export { formatInviteV2 };
export type { CfPerson };
