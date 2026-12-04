// Share links on a Cloud file in a Cloudflare Cloud: /api/share/* (spec 5.2). Publishing draws the boards (src/share-render.ts)
// and sends them to the Worker's owner routes with this Mac's device token; the Worker serves the public page.
//
//   GET  /api/share?file=            { shared: false } or { shared: true, ...ShareInfo }
//   POST /api/share/publish|update   draw and upload a new version (first time: make the share)
//   POST /api/share/access           mode, comments, expiry
//   POST /api/share/stop             stop sharing one file
//   POST /api/share/stop-all         stop every share of this Mac's Cloudflare Clouds
//
// Every POST needs x-canvas: 1. Publish, update, a widening access change, setting a password and stop-all pass the native
// approval (src/native-confirm.ts) first, for exactly {file, mode, boards, expiresDays, comments}. A password is never in a
// body: Node reads Keychain share-pw:<shareId> (or share-pw:pending:<file id> before the share exists). Answers hold no secret.

import type http from "node:http";
import { createHash } from "node:crypto";
import fs from "node:fs";
import {
  isShareId, keychainAccount, type ApprovalAction, type ApprovalParams, type AppShareError, type ExpiresDays, type ShareInfo, type ShareMode, type VersionLayers,
} from "../cloud/protocol-share.ts";
import { readBodyText } from "./body.ts";
import { cloudConfigs, hostedId } from "./cloud-config.ts";
import { cloudPackagePath, cloudRequest, fileInfo } from "./cloud-files.ts";
import { deleteSecret, readJoined, readSecret } from "./cloud-secrets.ts";
import { confirmInApp, type Confirm } from "./native-confirm.ts";
import { renderShare } from "./share-render.ts";

export class ShareError extends Error {
  status: number;
  code: AppShareError;
  constructor(status: number, code: AppShareError, message: string) { super(message); this.status = status; this.code = code; }
}

export interface ShareDeps {
  /** A path or a Cloud file id to the cached package, the Cloud and the file id; null when it is not a Cloud file. */
  fileOf(file: string): { docFile: string; cloud: string; id: string; title: string } | null;
  /** The boards of a page (the first page when none is named) or exactly the named boards, with the page each is on. */
  boards(docFile: string, scope?: { page?: string; boards?: string[] }): { id: string; page: string; pageLabel: string; name?: string }[];
  /** A request to the Cloud: JSON in and out, or PNG bytes in. Throws with .status and .message on a refusal. */
  call(cloud: string, method: string, path: string, body?: unknown): Promise<any>;
  origin(cloud: string): Promise<string | null>;
  confirm(action: ApprovalAction, params: ApprovalParams): Promise<Confirm>;
  password(account: string): Promise<string | null>;
  dropPassword(account: string): Promise<void>;
  port(): number;
  render: typeof renderShare;
  /** The Clouds this Mac is in (stop all walks each one's share index). */
  clouds?(): string[];
  /** Keeps links current by themselves (src/share-auto.ts): told what the person allowed, changed and stopped. */
  auto?: AutoHooks;
}

/** What a link was allowed to show: a whole page (new boards on it join) or exactly these boards. */
export type ShareScope = { page: string } | { boards: string[] };

export interface AllowedLink {
  file: string; docFile: string; shareId: string; scope: ShareScope; mode: ShareMode; comments: boolean; expiresAt: string | null;
  /** The version just published and what it looks like (versionHash), when known. */
  version?: number; hash?: string;
}

export interface AutoHooks {
  published(link: AllowedLink): void;
  accessChanged(file: string, share: Pick<ShareInfo, "mode" | "comments" | "expiresAt">): void;
  stopped(file: string): void;
  stoppedAll(): void;
  status(file: string): unknown;
}

// One publish per file at a time, whether the person, an agent or the link's own update started it.
const locks = new Map<string, Promise<unknown>>();
export function withPublishLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(file) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(() => {}, () => {});
  locks.set(file, tail);
  void tail.then(() => { if (locks.get(file) === tail) locks.delete(file); });
  return run;
}
export const publishInFlight = (file: string) => locks.has(file);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES = ["private", "link", "password"] as const;
const rank: Record<ShareMode, number> = { private: 0, password: 1, link: 2 };

export function defaultDeps(boards: ShareDeps["boards"], port: () => number): ShareDeps {
  return {
    fileOf(file) {
      let pkg = file;
      if (UUID.test(file)) {
        const hit = cloudConfigs().map((c) => ({ c, p: cloudPackagePath(c.url, file.toLowerCase()) })).find((x) => fs.existsSync(x.p));
        if (!hit) return null;
        pkg = hit.p;
      }
      const info = fileInfo(pkg, false) ?? fileInfo(pkg);
      return info ? { docFile: pkg, cloud: info.cloud, id: info.file, title: String(info.name ?? "Untitled") } : null;
    },
    boards,
    call: (cloud, method, path, body) => cloudRequest(cloud, path, method, body).then(async (r) => (r.status === 204 ? null : r.json().catch(() => null))),
    origin: async (cloud) => { const id = hostedId(cloud); return id ? ((await readJoined(id))?.origin ?? null) : null; },
    confirm: (action, params) => confirmInApp(action, params),
    password: async (account) => {
      const raw = await readSecret(account);
      if (!raw) return null;
      try { const p = JSON.parse(raw)?.password; return typeof p === "string" && p ? p : null; } catch { return null; }
    },
    dropPassword: (account) => deleteSecret(account),
    port,
    render: renderShare,
    clouds: () => cloudConfigs().map((c) => c.url),
  };
}

const refusal = (e: unknown): never => {
  if (e instanceof ShareError) throw e;
  const x = e as { status?: number; code?: string; message?: string };
  if (typeof x.status === "number") {
    if (x.status === 413 || x.status === 409 && x.code === "quota" || x.code === "quota_asset" || x.code === "quota") throw new ShareError(409, "quota", x.message ?? "The Cloud's limit was reached.");
    if (x.status === 403 || x.status === 401) throw new ShareError(403, "denied", "Only the file's owner or creator, or the Cloud's owner, can share it.");
    if (x.status === 404) throw new ShareError(404, "not_found", x.message ?? "Not found.");
    if (x.status === 503 || x.status === 502 || x.status === 0) throw new ShareError(502, "down", "The Cloud did not answer.");
    throw new ShareError(502, "down", x.message ?? "The Cloud refused the request.");
  }
  throw e;
};

interface Ctx { docFile: string; cloud: string; id: string; title: string; origin: string }

async function context(file: unknown, d: ShareDeps): Promise<Ctx> {
  if (typeof file !== "string" || !file) throw new ShareError(400, "invalid", "file is required");
  const f = d.fileOf(file);
  if (!f) throw new ShareError(400, "not_cloudflare", "Move this file to a Cloudflare Cloud to share a link.");
  const origin = await d.origin(f.cloud);
  if (!origin) throw new ShareError(400, "not_cloudflare", "Move this file to a Cloudflare Cloud to share a link.");
  return { ...f, origin };
}

const clean = (v: unknown): { mode?: ShareMode; comments?: boolean; expiresDays?: ExpiresDays } => {
  const b = (v ?? {}) as Record<string, unknown>;
  if (b.mode !== undefined && !MODES.includes(b.mode as ShareMode)) throw new ShareError(400, "invalid", "mode must be private, link or password");
  if (b.comments !== undefined && typeof b.comments !== "boolean") throw new ShareError(400, "invalid", "comments must be true or false");
  if (b.expiresDays !== undefined && b.expiresDays !== null && b.expiresDays !== 7 && b.expiresDays !== 30) throw new ShareError(400, "invalid", "expiresDays must be 7, 30 or null");
  return { mode: b.mode as ShareMode | undefined, comments: b.comments as boolean | undefined, expiresDays: b.expiresDays as ExpiresDays | undefined };
};

// The Worker answers the link's address: on the Cloud's origin, or on its custom domain (SHARE_DOMAIN) as exactly
// https://<hostname>/s/<id>. Anything else falls back to the origin.
const CUSTOM = /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}\/s\//;
const urlOf = (c: Ctx, s: ShareInfo) =>
  s.url && (s.url.startsWith(c.origin + "/") || (CUSTOM.test(s.url) && s.url.endsWith(`/s/${s.id}`) && s.url.split("/").length === 5)) ? s.url : `${c.origin}/s/${s.id}`;

async function currentShare(c: Ctx, d: ShareDeps): Promise<ShareInfo | null> {
  let list: any;
  try { list = await d.call(c.cloud, "GET", `/v1/files/${c.id}/shares`); } catch (e) { return refusal(e); }
  const shares: ShareInfo[] = Array.isArray(list) ? list : Array.isArray(list?.shares) ? list.shares : [];
  return shares.find((s) => isShareId(s.id)) ?? null;
}

async function approve(action: ApprovalAction, params: ApprovalParams, d: ShareDeps): Promise<void> {
  const ok = await d.confirm(action, params);
  if (!ok.ok) throw new ShareError(ok.code === "needs_app" ? 409 : 403, ok.code, ok.message);
}

/** The approval shown for a publish or an access change: exactly these fields, so the app's own intent hashes the same. */
const paramsFor = (c: Ctx, mode: ShareMode, boards: string[], expiresDays: ExpiresDays, comments: boolean): ApprovalParams =>
  ({ file: c.id, mode, boards, expiresDays, comments });

export async function state(file: unknown, d: ShareDeps) {
  const c = await context(file, d);
  const s = await currentShare(c, d);
  if (!s) return { shared: false as const };
  return { shared: true as const, ...s, url: urlOf(c, s), autoUpdate: d.auto?.status(c.id) ?? null };
}

/** Publishes the file's boards. A first publish makes the share; any later one is a new version of it. */
export async function publish(body: Record<string, any>, d: ShareDeps) {
  const c = await context(body.file, d);
  return withPublishLock(c.id, () => publishLocked(c, body, d));
}

/** The scope the person allowed: a whole page when the boards are all of one page, else exactly the boards. */
function scopeOf(c: Ctx, asked: unknown, boards: { id: string; page: string }[], d: ShareDeps): ShareScope {
  const a = (asked && typeof asked === "object" ? asked : {}) as { page?: unknown; boards?: unknown };
  const ids = boards.map((b) => b.id);
  const page = boards[0].page;
  if (!(Array.isArray(a.boards) && a.boards.length) && (typeof a.page !== "string" || a.page === page)) return { page };
  const whole = boards.every((b) => b.page === page) && d.boards(c.docFile, { page }).filter((b) => b.page === page).map((b) => b.id);
  return whole && whole.length === ids.length && whole.every((id) => ids.includes(id)) ? { page } : { boards: ids };
}

async function publishLocked(c: Ctx, body: Record<string, any>, d: ShareDeps) {
  const want = clean(body);
  if (!want.mode || want.mode === ("private" as ShareMode)) throw new ShareError(400, "invalid", "mode must be link or password");
  const boards = d.boards(c.docFile, body.scope && typeof body.scope === "object" ? body.scope : undefined);
  if (!boards.length) throw new ShareError(400, "invalid", "There is nothing to share: this page has no boards.");
  let share = await currentShare(c, d);
  const comments = want.comments ?? share?.comments ?? true;
  const expiresDays = want.expiresDays !== undefined ? want.expiresDays : null;
  // The dialog names the file, its page and the boards, so a wrong page never hides behind the same board count.
  await approve(share ? "update-link" : "publish", {
    ...paramsFor(c, want.mode, boards.map((b) => b.id), expiresDays, comments),
    title: c.title, pages: [...new Set(boards.map((b) => b.pageLabel))], boardNames: boards.map((b) => b.name ?? b.id),
  }, d);
  let pwAccount: string | null = null, password: string | null = null;
  if (want.mode === "password") {
    pwAccount = (share && keychainAccount("sharePw", share.id)) || keychainAccount("sharePwPending", c.id);
    password = pwAccount ? await d.password(pwAccount) : null;
    if (!password && share) { pwAccount = keychainAccount("sharePwPending", c.id); password = pwAccount ? await d.password(pwAccount) : null; }
    // A share that is already in password mode keeps the password it has.
    if (!password && share?.mode !== "password") throw new ShareError(400, "invalid", "Type a password in the app first.");
  }
  try {
    const rendered = await d.render({ port: d.port(), docFile: c.docFile, boards });
    if (!share) {
      // Made private: the link opens only once the pictures are in and the access is set, last.
      const made = await d.call(c.cloud, "POST", `/v1/files/${c.id}/shares`, { title: c.title, mode: "private", comments, expiresDays });
      share = (made?.share ?? made) as ShareInfo;
      if (!isShareId(share?.id)) throw new ShareError(502, "down", "The Cloud did not make the share.");
    }
    const { v } = await d.call(c.cloud, "POST", `/v1/shares/${share.id}/versions`, { boards: rendered.manifest });
    for (const [n, png] of rendered.pngs.entries()) await d.call(c.cloud, "PUT", `/v1/shares/${share.id}/versions/${v}/boards/${n}`, new Uint8Array(png));
    await d.call(c.cloud, "PUT", `/v1/shares/${share.id}/versions/${v}/layers`, rendered.layers);
    // What narrows a live link (a password, a narrower mode, comments off) lands before the new boards go live, so a
    // link holder never sees them under the old access, and a failure leaves the previous version and access as they were.
    const live = share.liveVersion != null;
    const early = live && (password || rank[want.mode] < rank[share.mode] || (share.comments && !comments));
    if (early) await d.call(c.cloud, "PATCH", `/v1/shares/${share.id}`, { mode: want.mode, ...(password ? { password } : {}), comments });
    const done = await d.call(c.cloud, "POST", `/v1/shares/${share.id}/versions/${v}/commit`, { expect: share.liveVersion ?? null });
    let info = (done?.share ?? done ?? share) as ShareInfo;
    if (!early && (info.mode !== want.mode || (password && pwAccount) || info.comments !== comments) || want.expiresDays !== undefined) {
      info = await d.call(c.cloud, "PATCH", `/v1/shares/${share.id}`, {
        ...(early ? {} : { mode: want.mode, ...(password ? { password } : {}), comments }), ...(want.expiresDays !== undefined ? { expiresDays: want.expiresDays } : {}),
      });
    }
    if (password && pwAccount?.startsWith("share-pw:pending:")) await d.dropPassword(pwAccount);
    d.auto?.published({
      file: c.id, docFile: c.docFile, shareId: share.id, scope: scopeOf(c, body.scope, boards, d), mode: want.mode, comments,
      expiresAt: info && "expiresAt" in info ? info.expiresAt ?? null : share.expiresAt ?? null, version: v as number, hash: versionHash(rendered),
    });
    return { url: urlOf(c, share), mode: want.mode, version: v as number, ...(rendered.warnings.length ? { warnings: rendered.warnings } : {}) };
  } catch (e) { return refusal(e); }
}

/** Mode, comments or expiry. Widening, or setting a password, asks the app first; narrowing does not. */
export async function access(body: Record<string, any>, d: ShareDeps) {
  const c = await context(body.file, d);
  return withPublishLock(c.id, () => accessLocked(c, body, d));
}

async function accessLocked(c: Ctx, body: Record<string, any>, d: ShareDeps) {
  const want = clean(body);
  const share = await currentShare(c, d);
  if (!share) throw new ShareError(404, "not_found", "This file is not shared.");
  const mode = want.mode ?? share.mode;
  const comments = want.comments ?? share.comments;
  const expiresDays = want.expiresDays !== undefined ? want.expiresDays : null;
  let password: string | null = null;
  const pw = mode === "password" && (want.mode === "password" || body.password === true);
  if (pw) {
    const account = keychainAccount("sharePw", share.id);
    password = account ? await d.password(account) : null;
    if (!password) throw new ShareError(400, "invalid", "Type a password in the app first.");
  }
  // Any expiry past the stored one is an extension and asks, so renewals cannot keep a link alive without the app.
  const until = share.expiresAt === null ? null : Date.parse(share.expiresAt);
  const widens = rank[mode] > rank[share.mode] || (comments && !share.comments)
    || (want.expiresDays !== undefined && until !== null && (expiresDays === null || Date.now() + expiresDays * 86_400_000 > until));
  if (widens || password) {
    const boards = d.boards(c.docFile).map((b) => b.id);
    await approve(password ? "set-password" : "access-widen", paramsFor(c, mode, boards, expiresDays, comments), d);
  }
  try {
    const info = await d.call(c.cloud, "PATCH", `/v1/shares/${share.id}`, {
      ...(want.mode ? { mode: want.mode } : {}), ...(password ? { password } : {}),
      ...(want.comments !== undefined ? { comments } : {}), ...(want.expiresDays !== undefined ? { expiresDays } : {}),
    }) as ShareInfo;
    const now = { ...share, ...(info ?? {}) };
    d.auto?.accessChanged(c.id, { mode: now.mode, comments: now.comments, expiresAt: now.expiresAt ?? null });
    return { ...(info ?? share), url: urlOf(c, share) };
  } catch (e) { return refusal(e); }
}

/** What decides whether a version looks different to a visitor: pictures, page labels and layer boxes, not the random ids. */
export function versionHash(r: { manifest: { pageLabel: string; w: number; h: number; logicalW: number; logicalH: number; sha256: string }[]; layers: VersionLayers }): string {
  const node = new Map(r.layers.map.map((m) => [m.l, `${m.page}/${m.board}/${m.node}`]));
  const parts = r.manifest.map((b, n) => [b.pageLabel, b.w, b.h, b.logicalW, b.logicalH, b.sha256,
    (r.layers.boards.find((x) => x.n === n)?.boxes ?? []).map((x) => [x.x, x.y, x.w, x.h, x.z, node.get(x.l) ?? ""])]);
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

export type Republished = { version: number; hash: string } | { skipped: "same" | "private" | "gone"; hash?: string };
type AutoLinkLike = AllowedLink & { lastHash?: string | null; lastVersion?: number | null };

/**
 * A scope read back from disk must agree with what the Worker shows now, so editing the local record cannot widen a
 * link: an exact list names no live board's absence it could add, and a page holds every live board.
 */
function scopeMatchesLive(scope: ShareScope, live: { board: string; page: string }[], exists: (id: string) => boolean): boolean {
  if (!live.length) return false;
  if ("page" in scope) return live.every((b) => b.page === scope.page);
  const shown = new Set(live.map((b) => b.board));
  return scope.boards.every((id) => shown.has(id) || !exists(id));
}

/**
 * A new version of a link the person allowed, by itself after an edit: the same share, its own scope, its access as it
 * is. No approval and no access change, so nothing here can widen what the person allowed: a link whose access no longer
 * matches what was allowed, a page that is gone or a scope with no boards left is refused, never filled from elsewhere.
 */
export async function republish(file: string, current: () => AutoLinkLike | undefined, d: ShareDeps, opts: { verify?: boolean } = {}): Promise<Republished> {
  const c = await context(file, d);
  return withPublishLock(c.id, async () => {
    // Read under the lock: a publish the person made meanwhile may have changed the scope or stopped the link.
    const link = current();
    if (!link) return { skipped: "gone" };
    const share = await currentShare(c, d);
    if (!share || share.id !== link.shareId) throw new ShareError(404, "not_found", "This link was stopped.");
    if (share.mode === "private") return { skipped: "private" };
    if (share.mode !== link.mode || share.comments !== link.comments || (share.expiresAt ?? null) !== link.expiresAt)
      throw new ShareError(409, "changed", "The link's access changed outside this Mac. Press Update link once to keep it current.");
    if (opts.verify) {
      let r: any = null;
      try { r = await d.call(c.cloud, "GET", `/v1/shares/${share.id}/versions`); } catch { r = null; }
      const all = new Set("page" in link.scope ? [] : d.boards(c.docFile, { boards: link.scope.boards }).map((b) => b.id));
      if (!r || r.version !== share.liveVersion || !Array.isArray(r.boards) || !scopeMatchesLive(link.scope, r.boards, (id) => all.has(id)))
        throw new ShareError(409, "unverified", "Canvas could not confirm which boards this link may show. Press Update link once to keep it current.");
    }
    let boards: ReturnType<ShareDeps["boards"]>;
    if ("page" in link.scope) {
      const page = link.scope.page;
      boards = d.boards(c.docFile, { page }).filter((b) => b.page === page);
      if (!boards.length) throw new ShareError(409, "scope_gone", "The page this link shows is gone or has no boards.");
    } else {
      const ids = link.scope.boards;
      boards = d.boards(c.docFile, { boards: ids }).filter((b) => ids.includes(b.id));
      if (!boards.length) throw new ShareError(409, "scope_gone", "None of the boards this link shows are left.");
    }
    try {
      const rendered = await d.render({ port: d.port(), docFile: c.docFile, boards });
      const hash = versionHash(rendered);
      if (hash === link.lastHash && share.liveVersion === link.lastVersion) return { skipped: "same", hash };
      const { v } = await d.call(c.cloud, "POST", `/v1/shares/${share.id}/versions`, { boards: rendered.manifest });
      for (const [n, png] of rendered.pngs.entries()) await d.call(c.cloud, "PUT", `/v1/shares/${share.id}/versions/${v}/boards/${n}`, new Uint8Array(png));
      await d.call(c.cloud, "PUT", `/v1/shares/${share.id}/versions/${v}/layers`, rendered.layers);
      await d.call(c.cloud, "POST", `/v1/shares/${share.id}/versions/${v}/commit`, { expect: share.liveVersion ?? null });
      return { version: v as number, hash };
    } catch (e) {
      const x = e as { status?: number; code?: string; message?: string };
      if (x.code === "stale") throw new ShareError(409, "stale" as AppShareError, "Another update landed first.");
      if (!(e instanceof ShareError) && typeof x.status === "number" && x.status === 422) throw new ShareError(422, (x.code ?? "invalid") as AppShareError, x.message ?? "Could not draw the boards.");
      return refusal(e);
    }
  });
}

/**
 * The live version's boards as the Worker's private map names them, for a link made before links kept themselves
 * current. Null when the Worker cannot say (an older Worker).
 */
export async function liveBoards(link: { file: string; shareId: string }, d: ShareDeps): Promise<{ share: ShareInfo; boards: { n: number; page: string; board: string }[]; count: number } | null> {
  const c = await context(link.file, d);
  const share = await currentShare(c, d);
  if (!share || share.id !== link.shareId) return null;
  let r: any;
  try { r = await d.call(c.cloud, "GET", `/v1/shares/${share.id}/versions`); } catch { return null; }
  if (!r || r.version !== share.liveVersion || !Array.isArray(r.boards) || typeof r.count !== "number") return null;
  return { share, boards: r.boards, count: r.count };
}

/** The share of a file, if it has one (null when the file is not on a Cloudflare Cloud). */
export async function shareOf(file: string, d: ShareDeps): Promise<ShareInfo | null> {
  const c = await context(file, d).catch(() => null);
  return c ? currentShare(c, d) : null;
}

export async function stop(body: Record<string, any>, d: ShareDeps) {
  const c = await context(body.file, d);
  const share = await currentShare(c, d);
  if (!share) { d.auto?.stopped(c.id); return { ok: true }; }
  try { await d.call(c.cloud, "DELETE", `/v1/shares/${share.id}`); } catch (e) { return refusal(e); }
  d.auto?.stopped(c.id);
  return { ok: true };
}

/**
 * Stops every share in every Cloudflare Cloud this Mac is in, from each Team's share index (so files moved out or in
 * Trash are included). Answers what it stopped and what is still outstanding: a Cloud whose index could not be read
 * (named by its URL) or a share whose stop failed (its id). ok only when nothing is outstanding.
 */
export async function stopAll(d: ShareDeps) {
  await approve("stop-all", {}, d);
  let stopped = 0;
  const outstanding: string[] = [];
  for (const cloud of (d.clouds ?? (() => cloudConfigs().map((c) => c.url)))()) {
    const origin = await d.origin(cloud);
    if (!origin) continue;
    let list: any;
    try { list = await d.call(cloud, "GET", "/v1/shares"); } catch { outstanding.push(cloud); continue; }
    for (const s of (Array.isArray(list?.shares) ? list.shares : []) as { id: string }[]) {
      if (!isShareId(s?.id)) continue;
      try { await d.call(cloud, "DELETE", `/v1/shares/${s.id}`); stopped++; } catch { outstanding.push(s.id); }
    }
  }
  d.auto?.stoppedAll();
  return { ok: outstanding.length === 0, stopped, outstanding };
}

// ---------- HTTP ----------

export async function handleShareRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL, d: ShareDeps): Promise<boolean> {
  const p = url.pathname;
  if (p !== "/api/share" && !p.startsWith("/api/share/")) return false;
  const out = (status: number, body: unknown): true => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(body));
    return true;
  };
  try {
    if (p === "/api/share" && req.method === "GET") return out(200, await state(url.searchParams.get("file"), d));
    if (req.method !== "POST") return out(405, { error: "method not allowed" });
    if (req.headers["x-canvas"] !== "1") return out(403, { error: "forbidden", code: "forbidden" });
    if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return out(415, { error: "The request body must be JSON" });
    const raw = await readBodyText(req, 64 * 1024);
    if (raw === null) return out(413, { error: "too large" });
    let body: Record<string, any>;
    try { body = JSON.parse(raw || "{}"); } catch { return out(400, { error: "The request body must be JSON" }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) return out(400, { error: "The request body must be an object" });
    switch (p) {
      case "/api/share/publish":
      case "/api/share/update": return out(200, await publish(body, d));
      case "/api/share/access": return out(200, await access(body, d));
      case "/api/share/stop": return out(200, await stop(body, d));
      case "/api/share/stop-all": return out(200, await stopAll(d));
      default: return out(404, { error: "not found" });
    }
  } catch (e) {
    if (e instanceof ShareError) return out(e.status, { error: e.message, code: e.code, message: e.message });
    return out(500, { error: "Something went wrong while sharing.", code: "invalid" });
  }
}
