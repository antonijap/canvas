// Connect Cloudflare (src/cloudflare-auth.ts): Canvas runs wrangler's own OAuth login with a private config folder, keeps
// the sign-in in the Keychain and refreshes it through wrangler before it runs out. A fake wrangler
// (test/fixtures/fake-wrangler.mjs) writes its config file the way wrangler 4 does; the person's own wrangler login and
// ~/Library/Preferences/.wrangler are never read or changed. The last test runs the real, packaged wrangler without
// signing in.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import { promisify } from "node:util";

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-cf-auth-")));
const secretsFile = path.join(tmp, "secrets.json");
const stateDir = path.join(tmp, "state");
// A stand-in for the person's home, with their own wrangler login in both places wrangler looks.
const userHome = path.join(tmp, "you");
const userFiles = [path.join(userHome, ".wrangler", "config", "default.toml"), path.join(userHome, "Library", "Preferences", ".wrangler", "config", "default.toml")];
for (const f of userFiles) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'oauth_token = "theirs"\n'); }
Object.assign(process.env, { CANVAS_CLOUD_SECRETS_FILE: secretsFile, CANVAS_STATE_DIR: stateDir, HOME: userHome, CLOUDFLARE_API_TOKEN: "an-env-token-that-must-not-reach-wrangler" });
const Sec = await import("../src/cloud-secrets.ts");
const Auth = await import("../src/cloudflare-auth.ts");

const NONCE = "N".repeat(24);
const PENDING = `cf-api:pending:${NONCE}`;
const logFile = path.join(tmp, "wrangler.log");
let opened: string[] = [];

function fake(mode: string): string {
  const src = fs.readFileSync(path.join(import.meta.dirname, "fixtures", "fake-wrangler.mjs"), "utf8")
    .replace('const mode = "allow";', `const mode = ${JSON.stringify(mode)};`)
    .replace('const logFile = "";', `const logFile = ${JSON.stringify(logFile)};`);
  const file = path.join(tmp, `fake-wrangler-${mode}.mjs`);
  fs.writeFileSync(file, src);
  return file;
}
const runs = (): any[] => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const deps = (mode: string, over: Partial<import("../src/cloudflare-auth.ts").AuthDeps> = {}): Partial<import("../src/cloudflare-auth.ts").AuthDeps> =>
  ({ cli: () => fake(mode), open: (u) => { opened.push(u); }, ...over });
const stored = async (account = PENDING) => { const raw = await Sec.readSecret(account); return raw ? JSON.parse(raw) : null; };
const leftovers = () => { const d = path.join(stateDir, "cloudflare-signin"); return fs.existsSync(d) ? fs.readdirSync(d) : []; };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (ok: () => boolean, ms = 5000) => { const end = Date.now() + ms; while (!ok()) { if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 20)); } };

beforeEach(() => {
  opened = [];
  fs.rmSync(logFile, { force: true });
  fs.rmSync(secretsFile, { force: true });
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

test("Connect Cloudflare opens Cloudflare's consent page and keeps the sign-in in the Keychain, never in a file", async () => {
  const done = await Auth.connect(NONCE, deps("allow"));
  assert.equal(done.state, "signed_in", JSON.stringify(done));
  assert.equal(opened.length, 1);
  assert.equal(new URL(opened[0]).host, "dash.cloudflare.com");
  const v = await stored();
  assert.equal(v.kind, "oauth");
  assert.match(v.token, /^oauthAccessToken_/);
  assert.match(v.refresh, /^oauthRefreshToken_/);
  assert.ok(Date.parse(v.expires) > Date.now());
  // wrangler's config file is gone, with the folder it was in.
  assert.deepEqual(leftovers(), []);
  assert.equal(fs.existsSync(runs()[0].file), false);
});

test("wrangler runs with a private config folder under Canvas's state, the Cloudflare scopes and no keyring", async () => {
  await Auth.connect(NONCE, deps("allow"));
  const [run] = runs();
  assert.ok(run.env.HOME.startsWith(path.join(stateDir, "cloudflare-signin") + path.sep), run.env.HOME);
  assert.ok(run.env.XDG_CONFIG_HOME.startsWith(run.env.HOME));
  assert.ok(run.file.startsWith(run.env.HOME));
  assert.equal(run.env.CLOUDFLARE_API_TOKEN, null, "a token in Canvas's environment never reaches wrangler");
  assert.equal(run.env.CLOUDFLARE_AUTH_USE_KEYRING, "false");
  assert.equal(run.argv[0], "login");
  assert.ok(run.argv.includes("--browser=false"), "Canvas opens the page itself, after checking it");
  for (const s of ["account:read", "user:read", "workers_scripts:write", "challenge-widgets.write", "zone:read", "workers_routes:write"]) assert.ok(run.argv.includes(s), s);
});

test("the person's own wrangler login is never read or changed", async () => {
  await Auth.connect(NONCE, deps("allow"));
  const [run] = runs();
  assert.equal(run.before, null, "wrangler started from an empty private folder");
  for (const f of userFiles) assert.equal(fs.readFileSync(f, "utf8"), 'oauth_token = "theirs"\n');
});

test("a denied consent ends with a clear message and nothing in the Keychain", async () => {
  const done = await Auth.connect(NONCE, deps("deny"));
  assert.equal(done.state, "failed");
  assert.equal(done.code, "denied");
  assert.match(done.message ?? "", /did not allow/i);
  assert.equal(await stored(), null);
  assert.deepEqual(leftovers(), []);
});

test("the state reads waiting for the browser with the page's address, while wrangler waits", async () => {
  const done = Auth.connect(NONCE, deps("hang"));
  await until(() => Auth.signInState(NONCE)?.state === "waiting" && !!Auth.signInState(NONCE)?.url);
  assert.equal(new URL(Auth.signInState(NONCE)!.url!).host, "dash.cloudflare.com");
  await Auth.cancel(NONCE);
  await done;
});

test("Cancel stops wrangler, ends the wait and leaves no file or Keychain item", async () => {
  const done = Auth.connect(NONCE, deps("hang"));
  await until(() => runs().length > 0 && Auth.signInState(NONCE)?.state === "waiting");
  const pid = runs()[0].pid;
  await Auth.cancel(NONCE);
  const end = await done;
  assert.equal(end.state, "cancelled");
  await until(() => !alive(pid));
  assert.equal(await stored(), null);
  assert.deepEqual(leftovers(), []);
});

test("a browser left open is given up after the timeout, and wrangler is stopped", async () => {
  const done = await Auth.connect(NONCE, deps("hang", { loginMs: 400 }));
  assert.equal(done.state, "failed");
  assert.equal(done.code, "timeout");
  assert.match(done.message ?? "", /Connect Cloudflare/);
  await until(() => !alive(runs()[0].pid));
  assert.deepEqual(leftovers(), []);
});

test("a link that is not Cloudflare's consent page is never opened", async () => {
  const done = await Auth.connect(NONCE, deps("evil-url"));
  assert.deepEqual(opened, []);
  assert.equal(done.state, "failed");
  assert.equal(await stored(), null);
});

test("a bad nonce is refused before wrangler runs", async () => {
  await assert.rejects(Auth.connect("short", deps("allow")), (e: any) => e.status === 400);
  assert.deepEqual(runs(), []);
});

// ---- using the sign-in ----

const oauth = (expiresInMs: number) => JSON.stringify({ kind: "oauth", token: "oauthOldToken_" + "o".repeat(30), refresh: "oauthRefreshToken_" + "r".repeat(30), expires: new Date(Date.now() + expiresInMs).toISOString() });

test("a sign-in that runs out within 5 minutes is refreshed through wrangler before use, and the Keychain gets the new one", async () => {
  await Sec.writeSecret("cf-api:3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b", oauth(2 * 60_000));
  const t = await Auth.usableToken("cf-api:3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b", deps("allow"));
  assert.deepEqual(t, { kind: "oauth", token: "oauthFreshToken_" + "f".repeat(30) });
  const [run] = runs();
  assert.equal(run.argv[0], "whoami");
  assert.match(run.before, /oauth_token = "oauthOldToken_/, "wrangler got the stored sign-in, marked as expired so it refreshes");
  assert.ok(run.env.HOME.startsWith(path.join(stateDir, "cloudflare-signin")));
  const v = await stored("cf-api:3f2b8c1e-5d4a-4e6f-9a7b-1c2d3e4f5a6b");
  assert.equal(v.token, "oauthFreshToken_" + "f".repeat(30));
  assert.match(v.refresh, /^oauthRefreshToken2_/);
  assert.deepEqual(leftovers(), []);
});

test("a sign-in good for longer is used as it is, without running wrangler", async () => {
  await Sec.writeSecret(PENDING, oauth(30 * 60_000));
  assert.deepEqual(await Auth.usableToken(PENDING, deps("allow")), { kind: "oauth", token: "oauthOldToken_" + "o".repeat(30) });
  assert.deepEqual(runs(), []);
});

test("a refresh Cloudflare refuses says to connect again and keeps the old item", async () => {
  await Sec.writeSecret(PENDING, oauth(-60_000));
  await assert.rejects(Auth.usableToken(PENDING, deps("refresh-fail")), (e: any) => e.code === "signin_expired" && /Connect Cloudflare/.test(e.message));
  assert.equal((await stored()).token, "oauthOldToken_" + "o".repeat(30));
  assert.deepEqual(leftovers(), []);
});

test("a refresh that hands back the same expired token is a failure, not a success", async () => {
  await Sec.writeSecret(PENDING, oauth(-60_000));
  await assert.rejects(Auth.usableToken(PENDING, deps("refresh-same")), (e: any) => e.code === "signin_expired");
});

test("two uses at once refresh once", async () => {
  await Sec.writeSecret(PENDING, oauth(60_000));
  const [a, b] = await Promise.all([Auth.usableToken(PENDING, deps("allow")), Auth.usableToken(PENDING, deps("allow"))]);
  assert.equal(a?.token, b?.token);
  assert.equal(runs().length, 1);
});

test("an API token pasted the old way reads as an API token", async () => {
  await Sec.writeSecret(PENDING, JSON.stringify({ token: "cfut_" + "Zq9".repeat(12) }));
  assert.deepEqual(await Auth.usableToken(PENDING, deps("allow")), { kind: "api", token: "cfut_" + "Zq9".repeat(12) });
  assert.equal(await Auth.usableToken("cf-api:pending:" + "M".repeat(24), deps("allow")), null);
});

// ---- the real wrangler, packaged as the app ships it ----

const wranglerInstalled = fs.existsSync(path.resolve(import.meta.dirname, "..", "cloud", "adapters", "cloudflare", "node_modules", "wrangler", "package.json"));
test("the packaged wrangler runs from its own folder with a private home: version and whoami, no sign-in", { skip: wranglerInstalled ? false : "wrangler is not installed (pnpm --dir cloud/adapters/cloudflare install)" }, async () => {
  const out = path.join(tmp, "packed");
  const run = promisify(execFile);
  await run(process.execPath, [path.resolve(import.meta.dirname, "..", "scripts", "pack-wrangler.ts"), out], { timeout: 120_000 });
  const cli = path.join(out, "node_modules", "wrangler", "wrangler-dist", "cli.js");
  assert.ok(fs.existsSync(cli));
  // Nothing native: no .node modules and no Mach-O executables (workerd and esbuild are not needed to sign in).
  const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]);
  for (const f of walk(out)) {
    assert.ok(!f.endsWith(".node"), f);
    const head = fs.readFileSync(f).subarray(0, 4).toString("hex");
    assert.ok(!["cffaedfe", "cefaedfe", "cafebabe", "feedfacf"].includes(head), `native binary: ${f}`);
  }
  const home = fs.mkdtempSync(path.join(tmp, "home-"));
  const env = Auth.wranglerEnv(home);
  const v = await run(process.execPath, ["--no-warnings", cli, "--version"], { env, cwd: home, timeout: 60_000 });
  assert.match(v.stdout, /4\.163\.0/);
  const w = await run(process.execPath, ["--no-warnings", cli, "whoami"], { env, cwd: home, timeout: 60_000 }).catch((e) => e);
  assert.match(String(w.stdout) + String(w.stderr), /not authenticated/i);
  for (const f of userFiles) assert.equal(fs.readFileSync(f, "utf8"), 'oauth_token = "theirs"\n');
});
