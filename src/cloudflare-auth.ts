// Connect Cloudflare: the person signs in on Cloudflare's own consent page and clicks Allow. Canvas runs the open-source
// wrangler CLI's OAuth login (PKCE, Cloudflare's consent page, wrangler's own client) rather than an OAuth client of its
// own. wrangler runs with the app's Node and a PRIVATE config folder (HOME and XDG_CONFIG_HOME point into
// stateDir()/cloudflare-signin/<random>, mode 0700), so the person's own wrangler login is never read or changed.
// When the login finishes, the access token, refresh token and expiry go to the Keychain (cf-api:pending:<nonce>, JSON
// {kind:"oauth", token, refresh, expires}) and the folder with wrangler's file is deleted.
//
// Before a sign-in is used, one that runs out within 5 minutes is refreshed the same way: a private folder gets the
// stored sign-in (marked expired, so wrangler refreshes it), `wrangler whoami` runs, the new tokens go back to the
// Keychain and the folder is deleted. Nothing here logs a token or puts one in an error message.
//
// Tests point CANVAS_WRANGLER_CLI (or deps.cli) at a fake wrangler.

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { decodeKeychainValue, GUEST_NONCE } from "../cloud/protocol-share.ts";
import { readSecret, writeSecret } from "./cloud-secrets.ts";
import { stateDir } from "./usage-counts.ts";

/** A refusal in the person's words. Never carries a token. */
export class AuthError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}

/** What the installer needs, by wrangler's scope names (wrangler adds offline_access itself). */
// zone:read and workers_routes:write: a custom domain for share links (cloudflare-install.ts setDomain) finds its zone
// and attaches as a Workers Custom Domain.
export const SCOPES = ["account:read", "user:read", "workers:write", "workers_scripts:write", "challenge-widgets.write", "zone:read", "workers_routes:write"] as const;

/** Refresh a sign-in that runs out sooner than this. */
export const REFRESH_EARLY_MS = 5 * 60_000;

export interface AuthDeps {
  /** wrangler's cli.js, or null when this Canvas has none. */
  cli: () => string | null;
  /** Opens a checked https://dash.cloudflare.com/oauth2/auth address in the default browser. */
  open: (url: string) => void;
  /** How long Canvas waits for the person on Cloudflare's page (wrangler itself gives up after 2 minutes). */
  loginMs: number;
  /** How long a refresh may take. */
  refreshMs: number;
}

const root = path.resolve(import.meta.dirname, "..");
/** The packaged copy (scripts/pack-wrangler.ts, inside the app) first, then a checkout's dev dependency. */
export function wranglerCli(): string | null {
  if (process.env.CANVAS_WRANGLER_CLI) return process.env.CANVAS_WRANGLER_CLI;
  for (const base of [path.join(root, "cloud", "adapters", "cloudflare", "wrangler"), path.join(root, "cloud", "adapters", "cloudflare")]) {
    const cli = path.join(base, "node_modules", "wrangler", "wrangler-dist", "cli.js");
    if (fs.existsSync(cli)) return cli;
  }
  return null;
}

export function defaultAuthDeps(): AuthDeps {
  return {
    cli: wranglerCli,
    open: (url) => { spawn("/usr/bin/open", [url], { stdio: "ignore", detached: true }).on("error", () => {}).unref(); },
    loginMs: 180_000,
    refreshMs: 30_000,
  };
}

/**
 * The whole environment wrangler gets: nothing of Canvas's own (no CLOUDFLARE_API_TOKEN, no WRANGLER_* overrides), a
 * private home, the plain-file credential store (never the person's keyring) and no telemetry, banners or prompts.
 */
export function wranglerEnv(home: string): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: home,
    XDG_CONFIG_HOME: path.join(home, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
    TMPDIR: path.join(home, "tmp"),
    LANG: "en_US.UTF-8",
    CLOUDFLARE_AUTH_USE_KEYRING: "false",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_SEND_ERROR_REPORTS: "false",
    WRANGLER_NO_SKILLS_UPDATE_PROMPTS: "true",
    WRANGLER_HIDE_BANNER: "true",
    DO_NOT_TRACK: "1",
    NO_COLOR: "1",
    FORCE_COLOR: "0",
  };
}

// ---------- the private folder and wrangler's file ----------

const signInRoot = () => path.join(stateDir(), "cloudflare-signin");

function privateHome(): string {
  fs.mkdirSync(signInRoot(), { recursive: true, mode: 0o700 });
  const home = path.join(signInRoot(), randomBytes(12).toString("hex"));
  fs.mkdirSync(home, { mode: 0o700 });
  for (const d of ["config", "cache", "tmp"]) fs.mkdirSync(path.join(home, d), { mode: 0o700 });
  return home;
}
const removeHome = (home: string) => fs.rmSync(home, { recursive: true, force: true });

/** Where wrangler 4 keeps its OAuth sign-in under this home (getGlobalConfigPath, then config/default.toml). */
function configFile(home: string): string {
  const legacy = path.join(home, ".wrangler");
  const dir = fs.existsSync(legacy) ? legacy : path.join(home, "config", ".wrangler");
  return path.join(dir, "config", "default.toml");
}

interface WranglerAuth { oauth_token?: string; refresh_token?: string; expiration_time?: string }

/** The string keys of wrangler's TOML file (basic strings only; arrays and the rest are skipped). */
export function parseAuthToml(text: string): WranglerAuth {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_]+)\s*=\s*("(?:[^"\\]|\\.)*")\s*$/.exec(line);
    if (!m) continue;
    try { out[m[1]] = JSON.parse(m[2]); } catch { /* not a plain string */ }
  }
  return out;
}

function writeAuthToml(home: string, c: OAuthCredential, expiry: string): void {
  const file = configFile(home);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const q = JSON.stringify;
  fs.writeFileSync(file, `oauth_token = ${q(c.token)}\nexpiration_time = ${q(expiry)}\nrefresh_token = ${q(c.refresh)}\n`, { mode: 0o600 });
}

// ---------- the credential in the Keychain ----------

export interface OAuthCredential { kind: "oauth"; token: string; refresh: string; expires: string }
export type CfCredential = { kind: "api"; token: string } | OAuthCredential;

const API_TOKEN = /^[A-Za-z0-9_-]{20,200}$/;
/** OAuth tokens are opaque: any header-safe text of a sane length. */
const OAUTH_TOKEN = /^[A-Za-z0-9._~+/=-]{20,4096}$/;

/**
 * The stored value: JSON {kind:"oauth", token, refresh, expires} from Connect Cloudflare, or {token} pasted. readSecret
 * decoded the Keychain's base64 once; older writes are base64 of the JSON once more.
 */
export function parseCredential(raw: string | null): CfCredential | null {
  if (!raw) return null;
  let v: any;
  try { v = JSON.parse(raw); } catch { v = decodeKeychainValue(raw); }
  if (!v || typeof v !== "object") return null;
  if (v.kind === "oauth") {
    return typeof v.token === "string" && OAUTH_TOKEN.test(v.token) && typeof v.refresh === "string" && OAUTH_TOKEN.test(v.refresh)
      && typeof v.expires === "string" && Number.isFinite(Date.parse(v.expires))
      ? { kind: "oauth", token: v.token, refresh: v.refresh, expires: v.expires } : null;
  }
  return typeof v.token === "string" && API_TOKEN.test(v.token) ? { kind: "api", token: v.token } : null;
}

const credentialFrom = (a: WranglerAuth): OAuthCredential | null =>
  parseCredential(JSON.stringify({ kind: "oauth", token: a.oauth_token, refresh: a.refresh_token, expires: a.expiration_time })) as OAuthCredential | null;

const readAuth = (home: string): WranglerAuth => {
  try { return parseAuthToml(fs.readFileSync(configFile(home), "utf8")); } catch { return {}; }
};

// ---------- running wrangler ----------

interface Ended { code: number | null; output: string; timedOut: boolean }

function runWrangler(cli: string, args: string[], home: string, ms: number, onLine?: (line: string) => void): { child: ChildProcess; done: Promise<Ended> } {
  const child = spawn(process.execPath, ["--no-warnings", cli, ...args], { cwd: home, env: wranglerEnv(home), stdio: ["ignore", "pipe", "pipe"] });
  let output = "", partial = "", timedOut = false;
  const take = (b: Buffer) => {
    const s = b.toString("utf8");
    if (output.length < 64 * 1024) output += s;
    const lines = (partial + s).split("\n");
    partial = lines.pop() ?? "";
    for (const l of lines) onLine?.(l);
  };
  child.stdout!.on("data", take);
  child.stderr!.on("data", take);
  const timer = setTimeout(() => { timedOut = true; stop(child); }, ms);
  const done = new Promise<Ended>((resolve) => {
    child.on("error", () => { clearTimeout(timer); resolve({ code: -1, output, timedOut }); });
    child.on("close", (code) => { clearTimeout(timer); if (partial) onLine?.(partial); resolve({ code, output, timedOut }); });
  });
  return { child, done };
}

function stop(child: ChildProcess): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 2000).unref();
}

/** The consent page wrangler names, only when it is Cloudflare's: nothing else is ever opened. */
export function consentUrl(line: string): string | null {
  const m = /(https:\/\/\S+)/.exec(line);
  if (!m) return null;
  try {
    const u = new URL(m[1]);
    return u.protocol === "https:" && u.host === "dash.cloudflare.com" && u.pathname === "/oauth2/auth" && !u.username && !u.password ? u.toString() : null;
  } catch { return null; }
}

const AGAIN = "Click Connect Cloudflare to try again.";
const FAILURES: [RegExp, string, string][] = [
  [/consent denied|access_denied/i, "denied", `You did not allow Canvas on Cloudflare. ${AGAIN}`],
  [/timed out waiting for authorization/i, "timeout", `Cloudflare's page was not finished in time. ${AGAIN}`],
  [/already in use|EADDRINUSE/i, "port_busy", "Another Cloudflare sign-in is running on this Mac. Finish or close it, then click Connect Cloudflare again."],
];
const TIMEOUT = FAILURES[1];

// ---------- Connect Cloudflare ----------

export interface SignIn { state: "waiting" | "signed_in" | "failed" | "cancelled"; url?: string; code?: string; message?: string }
interface Session { state: SignIn; child?: ChildProcess; cancelled: boolean }

const sessions = new Map<string, Session>();

export function signInState(nonce: string): SignIn | null {
  const s = sessions.get(nonce);
  return s ? { ...s.state } : null;
}

/** Stops a waiting sign-in. Nothing is kept. */
export async function cancel(nonce: string): Promise<void> {
  const s = sessions.get(nonce);
  if (!s || s.state.state !== "waiting") return;
  s.cancelled = true;
  if (s.child) stop(s.child);
}

/**
 * Runs wrangler's login and answers when it ended: signed in (the sign-in is in the Keychain as cf-api:pending:<nonce>),
 * failed (with a code and the words to show) or cancelled. One sign-in at a time: wrangler's callback port is fixed,
 * so a new one cancels any other.
 */
export async function connect(nonce: string, over: Partial<AuthDeps> = {}): Promise<SignIn> {
  if (!GUEST_NONCE.test(nonce)) throw new AuthError(400, "invalid", "nonce is not valid");
  const d = { ...defaultAuthDeps(), ...over };
  const cli = d.cli();
  if (!cli) throw new AuthError(500, "no_wrangler", "This Canvas cannot connect to Cloudflare. Update Canvas.");
  for (const [n, s] of sessions) {
    if (s.state.state === "waiting") { s.cancelled = true; if (s.child) stop(s.child); }
    if (n !== nonce && s.state.state !== "waiting") sessions.delete(n);
  }
  sweep();
  const session: Session = { state: { state: "waiting" }, cancelled: false };
  sessions.set(nonce, session);
  const end = (state: SignIn): SignIn => { session.state = state; return { ...state }; };
  const home = privateHome();
  try {
    let refused = false;
    const run = runWrangler(cli, ["login", "--browser=false", "--scopes", ...SCOPES], home, d.loginMs, (line) => {
      // wrangler's own line for the consent page (`--browser=false`); other addresses it prints are ignored.
      if (session.state.url || refused || !/Visit this link to authenticate:/i.test(line)) return;
      const url = consentUrl(line);
      if (!url) { refused = true; stop(run.child); return; }
      session.state = { state: "waiting", url };
      try { d.open(url); } catch { /* the sheet offers the address too */ }
    });
    session.child = run.child;
    const r = await run.done;
    session.child = undefined;
    if (session.cancelled) return end({ state: "cancelled" });
    if (refused) return end({ state: "failed", code: "failed", message: "Cloudflare's sign-in page did not look right, so Canvas did not open it." });
    if (r.timedOut) return end({ state: "failed", code: TIMEOUT[1], message: TIMEOUT[2] });
    if (r.code !== 0) {
      const f = FAILURES.find(([re]) => re.test(r.output));
      return end({ state: "failed", code: f?.[1] ?? "failed", message: f?.[2] ?? `Cloudflare sign-in did not finish. ${AGAIN}` });
    }
    const cred = credentialFrom(readAuth(home));
    if (!cred) return end({ state: "failed", code: "failed", message: `Cloudflare sign-in did not finish. ${AGAIN}` });
    if (!(await writeSecret(`cf-api:pending:${nonce}`, JSON.stringify(cred)))) return end({ state: "failed", code: "keychain", message: "Canvas could not save the sign-in in the Keychain." });
    return end({ state: "signed_in" });
  } finally {
    removeHome(home);
  }
}

const refreshing = new Map<string, Promise<OAuthCredential>>();

/** Private folders a crash left behind are deleted before the next sign-in. */
function sweep(): void {
  if (refreshing.size || [...sessions.values()].some((s) => s.child)) return;
  let names: string[] = [];
  try { names = fs.readdirSync(signInRoot()); } catch { return; }
  for (const n of names) removeHome(path.join(signInRoot(), n));
}

// ---------- using a sign-in ----------

/**
 * The token to call Cloudflare with, from the Keychain item `account`: an API token as it is, an OAuth sign-in
 * refreshed first when it runs out within 5 minutes. Null when there is no usable item.
 */
export async function usableToken(account: string, over: Partial<AuthDeps> = {}): Promise<{ kind: "api" | "oauth"; token: string } | null> {
  const cred = parseCredential(await readSecret(account));
  if (!cred) return null;
  if (cred.kind === "api") return { kind: "api", token: cred.token };
  if (Date.parse(cred.expires) - Date.now() > REFRESH_EARLY_MS) return { kind: "oauth", token: cred.token };
  // One refresh per item at a time: refresh tokens may be single use.
  let p = refreshing.get(account);
  if (!p) {
    p = refresh(account, cred, { ...defaultAuthDeps(), ...over });
    refreshing.set(account, p);
    void p.catch(() => {}).finally(() => refreshing.delete(account));
  }
  return { kind: "oauth", token: (await p).token };
}

async function refresh(account: string, cred: OAuthCredential, d: AuthDeps): Promise<OAuthCredential> {
  const cli = d.cli();
  if (!cli) throw new AuthError(500, "no_wrangler", "This Canvas cannot connect to Cloudflare. Update Canvas.");
  const home = privateHome();
  try {
    // Marked as expired, so wrangler exchanges the refresh token now rather than at the real expiry.
    writeAuthToml(home, cred, "2000-01-01T00:00:00.000Z");
    const r = await runWrangler(cli, ["whoami"], home, d.refreshMs).done;
    const next = credentialFrom(readAuth(home));
    if (r.timedOut) throw new AuthError(504, "down", "Cloudflare did not answer when Canvas renewed its sign-in. Try again.");
    if (!next || Date.parse(next.expires) <= Date.now()) {
      throw new AuthError(401, "signin_expired", "Canvas's Cloudflare sign-in has run out. Click Connect Cloudflare and allow it again.");
    }
    if (!(await writeSecret(account, JSON.stringify(next)))) throw new AuthError(500, "keychain", "Canvas could not save the renewed sign-in in the Keychain.");
    return next;
  } finally {
    removeHome(home);
  }
}
