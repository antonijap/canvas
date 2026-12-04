// The share-link and Cloudflare Cloud contract shared by the Canvas app (src/), the shell (apps/macos, by hand) and the
// Worker (cloud/adapters/cloudflare). Plain types, constants and pure helpers. No node:* imports, no Buffer: it runs
// in Node and in workerd.

import type { Anchor, Iso, Uuid } from "./protocol.ts";

// ---------- ids ----------

/** A share id: 16 random bytes (128 bits) as 22 base64url characters. It is the only secret in a link URL. */
export const SHARE_ID = /^[A-Za-z0-9_-]{22}$/;
/** An installation id: the Cloud's address is canvas-cloud://<installId>. */
export const INSTALL_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A guest's per-comment nonce, made by the viewer page; the same nonce twice is one comment. */
export const GUEST_NONCE = /^[A-Za-z0-9_-]{16,64}$/;
/** An opaque layer id in a published version (l1..lN), fresh for every version. */
export const LAYER_ID = /^l[1-9][0-9]{0,5}$/;

export const isShareId = (s: unknown): s is string => typeof s === "string" && SHARE_ID.test(s);
export const isInstallId = (s: unknown): s is string => typeof s === "string" && INSTALL_ID.test(s);
export const isGuestNonce = (s: unknown): s is string => typeof s === "string" && GUEST_NONCE.test(s);

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export function newShareId(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(16)));
}

/**
 * A stable UUID for one guest comment: the first 16 bytes of SHA-256("canvas-guest\0" + shareId + "\0" + nonce), with
 * the RFC 9562 version 8 and variant bits set. The Room uses it as the op id, so a retried POST is a no-op.
 */
export async function uuidFromHash(shareId: string, nonce: string): Promise<Uuid> {
  const input = new TextEncoder().encode(`canvas-guest\u0000${shareId}\u0000${nonce}`);
  const b = new Uint8Array(await crypto.subtle.digest("SHA-256", input)).slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------- origins and invites ----------

const CF_ORIGIN = /^https:\/\/([a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.workers\.dev)\/?$/;

/** A Worker's origin, "https://<script>.<subdomain>.workers.dev", or null. No path, port, query or user. Custom domains are out of v1. */
export function cleanCfOrigin(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 200) return null;
  const m = CF_ORIGIN.exec(raw);
  return m ? `https://${m[1]}` : null;
}

/** canvas://cloud/join?v=2&host=<installId>&o=<origin>&code=ccj_…&name=… : an invite to a Cloudflare Cloud. */
export interface InviteV2 { name: string; hostId: string; origin: string; code: string }

const JOIN_CODE = /^ccj_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/;
const cleanName = (raw: string, max: number) =>
  raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max);

export function formatInviteV2(inv: InviteV2): string {
  const q = new URLSearchParams({ v: "2", host: inv.hostId, o: inv.origin, code: inv.code, name: inv.name });
  return `canvas://cloud/join?${q}`;
}

export function parseInviteV2(raw: unknown): InviteV2 | null {
  if (typeof raw !== "string" || raw.length > 8192) return null;
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return null; }
  if (u.protocol !== "canvas:" || u.host !== "cloud" || u.pathname !== "/join") return null;
  const q = u.searchParams;
  if (q.get("v") !== "2") return null;
  const hostId = (q.get("host") ?? "").toLowerCase();
  const origin = cleanCfOrigin(q.get("o") ?? "");
  const code = q.get("code") ?? "";
  if (!isInstallId(hostId) || !origin || !JOIN_CODE.test(code)) return null;
  return { name: cleanName(q.get("name") ?? "", 60) || "Cloud", hostId, origin, code };
}

// ---------- guest text ----------

const GUEST_NAME_CHARS = 60;
const GUEST_BODY_CHARS = 2000;

/** A guest's display name: one line, controls and bidi marks removed, trimmed, at most 60 characters. Null when empty or longer. */
export function cleanGuestName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, " ").replace(/\s+/g, " ").trim();
  return name && name.length <= GUEST_NAME_CHARS ? name : null;
}

/** A guest's comment: plain text, line breaks kept, other controls and bidi marks removed, trimmed, at most 2,000 characters. */
export function cleanGuestBody(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const body = raw.replace(/\r\n?/g, "\n").replace(/\t/g, " ")
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, "")
    .replace(/[^\S\n]+\n/g, "\n").trim();
  return body && body.length <= GUEST_BODY_CHARS ? body : null;
}

// ---------- caps ----------

/** What a Cloudflare Cloud refuses past. Served as ServerInfo.limits; the app checks before it uploads. MB are binary. */
export interface CloudLimits {
  plan: "free" | "paid";
  assetBytes: number;
  fontBytes: number;
  shaderBytes: number;
  /** One file, all its blobs. */
  fileBytes: number;
  /** The whole Cloud. */
  storageBytes: number;
  partBytes: number;
  jsonBytes: number;
  opsJsonBytes: number;
  /** The blob-batch answer is streamed up to this size. */
  blobBatchBytes: number;
  /** One board's snapshot JSON, uncompressed; one board in memory at a time. */
  snapshotJsonBytes: number;
  /** Upload bytes in flight per Room. */
  uploadInFlightBytes: number;
  files: number;
  people: number;
  devicesPerPerson: number;
  roomSockets: number;
  liveShares: number;
  boardsPerShare: number;
  pngBytes: number;
  pngSide: number;
  /** One version, all its PNGs. */
  publishBytes: number;
  /** Every share's live and staged versions together. */
  allSharesBytes: number;
  layerBoxesPerBoard: number;
  layersJsonBytes: number;
  stagedVersionMs: number;
  guestName: number;
  guestBody: number;
  guestThreadsPerShare: number;
  guestThreadsPerShareDay: number;
  /** Rate-limit bindings, per IP per `periodSec`. */
  rate: { comment: number; view: number; unlock: number; auth: number; periodSec: number };
  /** Counted in the Share DO before any hashing. */
  unlockPerShareHour: number;
  /** Public requests per UTC day, leased from the Team in blocks of publicLeaseBlock. */
  publicPerDay: number;
  publicLeaseBlock: number;
  /** Past publicPerDay: Free pauses until 00:00 UTC ("busy"), Paid answers 503. */
  publicExhausted: "busy" | "503";
  /** Worker limits.cpu_ms (Paid only). */
  cpuMs?: number;
}

const MB = 1024 * 1024;
const shared = () => ({
  assetBytes: 25 * MB, fontBytes: 10 * MB, shaderBytes: 1 * MB,
  partBytes: 8 * MB, jsonBytes: 1 * MB, opsJsonBytes: 8 * MB, blobBatchBytes: 24 * MB, snapshotJsonBytes: 16 * MB,
  uploadInFlightBytes: 48 * MB,
  files: 500, people: 50, devicesPerPerson: 5, roomSockets: 64,
  liveShares: 50, boardsPerShare: 40, pngBytes: 6 * MB, pngSide: 4096, publishBytes: 40 * MB, allSharesBytes: 500 * MB,
  layerBoxesPerBoard: 5000, layersJsonBytes: 1 * MB, stagedVersionMs: 3600_000,
  guestName: GUEST_NAME_CHARS, guestBody: GUEST_BODY_CHARS, guestThreadsPerShare: 300, guestThreadsPerShareDay: 100,
  rate: { comment: 6, view: 300, unlock: 5, auth: 30, periodSec: 60 },
  unlockPerShareHour: 30, publicLeaseBlock: 500,
});

/** The defaults the installer passes as the CAPS binding. They fail closed: no partial write past a cap. */
export const CF_LIMITS: { readonly free: CloudLimits; readonly paid: CloudLimits } = {
  free: { ...shared(), plan: "free", fileBytes: 250 * MB, storageBytes: 2048 * MB, publicPerDay: 40_000, publicExhausted: "busy" },
  paid: { ...shared(), plan: "paid", fileBytes: 500 * MB, storageBytes: 4096 * MB, publicPerDay: 100_000, publicExhausted: "503", cpuMs: 50 },
};

/** Cloudflare usage against the plan's included amounts (src/cloudflare-usage.ts). */
export type UsageKey = "workerRequests" | "workerCpuMs" | "doRequests" | "doDurationGbs" | "doRowsRead" | "doRowsWritten" | "doStoredBytes";
export interface CfUsageItem { key: UsageKey; label: string; unit: "count" | "ms" | "GB-s" | "bytes"; used: number; cloud: number; limit: number; pct: number }
export interface CfUsageNotice { key: UsageKey; level: 80 | 95; text: string }
export interface CfUsage {
  plan: CfPlan;
  /** Whose included amounts the items compare against; an unknown plan gets Free's, the smaller ones. */
  limitsOf: "free" | "paid";
  period: { kind: "day" | "month"; from: Iso; to: Iso };
  items: CfUsageItem[];
  readAt: Iso;
  /** New since the last answer: each level once per period. */
  notices: CfUsageNotice[];
}

/** The API token's permission groups for the prefilled token page. Confirm against GET /user/tokens/permission_groups. */
export const PERMISSION_KEYS: readonly { key: string; type: "edit" | "read"; optional?: true }[] = [
  { key: "workers_scripts", type: "edit" },
  { key: "turnstile_sites", type: "edit", optional: true },
  { key: "billing", type: "read", optional: true },
];

// ---------- shares ----------

export type ShareMode = "private" | "link" | "password";
export type ExpiresDays = 7 | 30 | null;

/** A file's share as the owner sees it. Never carries a password or a verifier. */
export interface ShareInfo {
  id: string;
  file: Uuid;
  title: string;
  mode: ShareMode;
  /** Bumped by any widening or password change; old cookies stop working. */
  gen: number;
  expiresAt: Iso | null;
  comments: boolean;
  liveVersion: number | null;
  created: Iso;
  updatedAt: Iso | null;
  url: string;
  guestThreads: number;
}

/** One board's picture in a staged version. */
export interface BoardManifest {
  n: number;
  pageLabel: string;
  /** PNG pixels, at most CloudLimits.pngSide. */
  w: number;
  h: number;
  /** The board's size in canvas units. */
  logicalW: number;
  logicalH: number;
  bytes: number;
  sha256: string;
}

/** POST /v1/shares/:s/versions body. The answer is { v } once the bytes are reserved. */
export interface VersionManifest { boards: BoardManifest[] }

/** A hit-test box on a published board, as fractions of the board. `l` is opaque (LAYER_ID); higher z is on top. */
export interface LayerBox { l: string; x: number; y: number; w: number; h: number; z: number }

/** The private side of a layer box, sent only on the owner route and never served. */
export interface PrivateLayer { l: string; page: string; board: string; node: string }

/** PUT /v1/shares/:s/versions/:v/layers body. */
export interface VersionLayers { boards: { n: number; boxes: LayerBox[] }[]; map: PrivateLayer[] }

/** POST /v1/shares/:s/versions/:v/commit body: compare-and-swap on the live version. */
export interface VersionCommit { expect: number | null }

/** POST /s/:id/comments from the viewer page. fx and fy are fractions of the layer's box. */
export interface GuestCommentRequest {
  csrf: string;
  nonce: string;
  name: string;
  body: string;
  /** Board number in the version. */
  n: number;
  layer: string;
  fx: number;
  fy: number;
  version: number;
  turnstile?: string;
}

/** What the Room records for a guest comment (Operations.submitGuest). Internal: never sent to the browser. */
export interface GuestRoomReceipt { thread: Uuid; comment: Uuid; seq: number }

/**
 * The browser's receipt for a guest comment: only the guest's own pin, so the viewer can show what this tab posted.
 * No thread id, no seq, nothing about other comments. The same nonce again gets the same receipt.
 */
export interface GuestReceipt { id: Uuid; nonce: string; version: number; n: number; layer: string; fx: number; fy: number; at: Iso }

export function publicReceipt(room: GuestRoomReceipt, req: Pick<GuestCommentRequest, "nonce" | "version" | "n" | "layer" | "fx" | "fy">, at: Iso): GuestReceipt {
  return { id: room.comment, nonce: req.nonce, version: req.version, n: req.n, layer: req.layer, fx: req.fx, fy: req.fy, at };
}

/** The Share DO's private-map lookup for a guest comment: bound to the share's live version, board and opaque layer. */
export interface GuestLookup { share: string; version: number; n: number; layer: string }

/** "share|version|n|layer", or null when a part is malformed. */
export function guestLookupKey(k: GuestLookup): string | null {
  if (!isShareId(k.share) || !Number.isSafeInteger(k.version) || k.version < 1 || !Number.isSafeInteger(k.n) || k.n < 0 || !LAYER_ID.test(k.layer)) return null;
  return `${k.share}|${k.version}|${k.n}|${k.layer}`;
}

/**
 * Stop sharing, in order (v5.1 #2): the Share DO persists `revoked` first (public reads die), then the Room persists the
 * disabled generation, then the Team drops the index. Each later step is retried by alarm until done; the state stays
 * `revoking` until all three are true.
 */
export type ShareRevocation =
  | { state: "live" }
  | { state: "revoking"; since: Iso; gen: number; steps: { share: boolean; room: boolean; team: boolean }; attempts: number; nextAt: Iso }
  | { state: "revoked"; at: Iso; gen: number };

/** What the Share DO hands the Room (room.guestComment), after mapping the opaque layer to the private anchor. */
export interface GuestThreadInput { shareId: string; nonce: string; name: string; body: string; anchor: Anchor }

/**
 * POST /s/:id/move: a guest drags a pin they posted to another layer. The nonce is the proof: it never leaves the
 * guest's tab and the Room keeps only hashes of it, so only the tab that posted the comment can name its thread.
 */
export interface GuestMoveRequest { csrf: string; nonce: string; n: number; layer: string; fx: number; fy: number; version: number }

/** What the Share DO hands the Room (room.guestMove): the thread is the one the nonce made, never one named. */
export interface GuestMoveInput { shareId: string; nonce: string; anchor: Anchor }

/** POST /s/:id/pins: where the guest's own comments are now (a member may have moved them in the app). */
export interface GuestPinsRequest { csrf: string; nonces: string[] }

/** The Room's answer per nonce (internal: the anchor is private). */
export type GuestPin = { nonce: string; anchor: Anchor; resolved: boolean } | { nonce: string; gone: true };

/** The browser's answer per nonce: a spot on the link's layers, or hidden when the pin is off them. Gone ones are left out. */
export type PublicPin = { nonce: string; n: number; layer: string; fx: number; fy: number; version: number } | { nonce: string; hidden: true };

/** At most this many nonces in one pins request. */
export const GUEST_PINS_MAX = 50;

/** GET /s/:id/data: the viewer's published version. */
export interface ShareData {
  title: string;
  version: number;
  /** When the live version went live; the viewer shows "Updated <time ago>" and checks for a newer one. */
  updatedAt?: Iso | null;
  comments: boolean;
  turnstile?: string;
  csrf: string;
  /** Boxes are absent when the viewer loads them per board (SHARE_ROUTES.public.layers). */
  boards: (Omit<BoardManifest, "bytes" | "sha256"> & { boxes?: LayerBox[] })[];
}

/** PATCH /v1/shares/:s body. Widening or a password change bumps gen. A password reaches the Worker only here. */
export interface ShareAccessPatch { mode?: ShareMode; password?: string; expiresDays?: ExpiresDays; comments?: boolean }

export interface RouteSpec { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string }
const route = (method: RouteSpec["method"], path: string): RouteSpec => ({ method, path });

/** Worker routes for shares. `owner` takes a device bearer (file owner or creator, or the Cloud's owner); `public` is open. */
export const SHARE_ROUTES = {
  owner: {
    list: route("GET", "/v1/files/:f/shares"),
    /** Every share in the Team's index the caller may manage, files in Trash or moved out included (stop all). */
    all: route("GET", "/v1/shares"),
    create: route("POST", "/v1/files/:f/shares"),
    access: route("PATCH", "/v1/shares/:s"),
    stage: route("POST", "/v1/shares/:s/versions"),
    /** The live version's boards from the private map: { version, count, boards: { n, page, board }[] }. */
    liveBoards: route("GET", "/v1/shares/:s/versions"),
    board: route("PUT", "/v1/shares/:s/versions/:v/boards/:n"),
    layers: route("PUT", "/v1/shares/:s/versions/:v/layers"),
    commit: route("POST", "/v1/shares/:s/versions/:v/commit"),
    stop: route("DELETE", "/v1/shares/:s"),
  },
  public: {
    page: route("GET", "/s/:id"),
    data: route("GET", "/s/:id/data"),
    /** { version, updatedAt }: the open viewer checks for a newer version without spending the daily budget. */
    version: route("GET", "/s/:id/version"),
    png: route("GET", "/s/:id/v/:v/b/:n.png"),
    layers: route("GET", "/s/:id/v/:v/l/:n"),
    unlock: route("POST", "/s/:id/unlock"),
    comments: route("POST", "/s/:id/comments"),
    move: route("POST", "/s/:id/move"),
    pins: route("POST", "/s/:id/pins"),
    viewerJs: route("GET", "/_s/viewer.js"),
    viewerCss: route("GET", "/_s/viewer.css"),
    robots: route("GET", "/robots.txt"),
  },
} as const;

// ---------- app routes (Node server, src/) ----------

/** Codes the app routes answer with besides the Cloud's own. */
export type AppShareError = "needs_app" | "denied" | "not_cloudflare" | "not_found" | "invalid" | "quota" | "down" | "changed_outside"
  // A link's own update (src/share-auto.ts): its access changed elsewhere, its page or boards are gone, another update landed first.
  | "changed" | "scope_gone" | "stale" | "unverified";

/** Every POST needs the header x-canvas: 1. Publish, update and any widening pass the native confirm. */
export const APP_SHARE_ROUTES = {
  get: route("GET", "/api/share"),
  publish: route("POST", "/api/share/publish"),
  update: route("POST", "/api/share/update"),
  access: route("POST", "/api/share/access"),
  stop: route("POST", "/api/share/stop"),
  stopAll: route("POST", "/api/share/stop-all"),
} as const;

/** GET /api/share?file= */
export type AppShareState = { shared: false } | ({ shared: true } & ShareInfo);
/** POST /api/share/publish and /update. Scope defaults to the current page's boards. */
export interface AppSharePublish { file: Uuid; mode: Exclude<ShareMode, "private">; scope?: { page?: string; boards?: string[] }; comments?: boolean; expiresDays?: ExpiresDays }
export interface AppSharePublished { url: string; mode: ShareMode; version: number }
/** POST /api/share/access. A password is never in the body: Node reads Keychain share-pw:<shareId>. */
export interface AppShareAccess { file: Uuid; mode?: ShareMode; comments?: boolean; expiresDays?: ExpiresDays }
/** POST /api/share/stop. stop-all takes no body. */
export interface AppShareStop { file: Uuid }
export interface AppShareFailure { code: AppShareError; message: string }

/** Every POST needs x-canvas: 1; install, update, uninstall and repair-owner pass the native confirm. */
export const APP_CLOUDFLARE_ROUTES = {
  /** Connect Cloudflare: starts wrangler's OAuth login (Cloudflare's consent page opens). No approval: it installs nothing. */
  connect: route("POST", "/api/cloud/cloudflare/connect"),
  connectCancel: route("POST", "/api/cloud/cloudflare/connect/cancel"),
  verify: route("POST", "/api/cloud/cloudflare/verify"),
  install: route("POST", "/api/cloud/cloudflare/install"),
  update: route("POST", "/api/cloud/cloudflare/update"),
  uninstall: route("POST", "/api/cloud/cloudflare/uninstall"),
  repairOwner: route("POST", "/api/cloud/cloudflare/repair-owner"),
  status: route("GET", "/api/cloud/cloudflare/status"),
  domain: route("POST", "/api/cloud/cloudflare/domain"),
  usage: route("GET", "/api/cloud/cloudflare/usage"),
  people: route("GET", "/api/cloud/cloudflare/people"),
  invite: route("POST", "/api/cloud/cloudflare/invite"),
  remove: route("POST", "/api/cloud/cloudflare/remove"),
} as const;

export type CfPlan = "free" | "paid" | "unknown";

/** POST /connect and /connect/cancel. The sign-in lands in cf-api:pending:<nonce>. */
export interface CfConnectRequest { nonce: string }
/** GET /status?nonce= answers the install journal and `signIn`, how Connect Cloudflare is going. */
export interface CfSignIn {
  state: "waiting" | "signed_in" | "failed" | "cancelled";
  /** Cloudflare's consent page (https://dash.cloudflare.com/oauth2/auth...), once wrangler named it. */
  url?: string;
  code?: "denied" | "timeout" | "port_busy" | "keychain" | "failed";
  message?: string;
}
/** POST /api/cloud/cloudflare/verify. `nonce` names the Keychain item cf-api:pending:<nonce>; the token is never in the body. */
export interface CfVerifyRequest { nonce: string }
/** The pending token's items are `cf-api:pending:<nonce>`; the token itself is never sent in a body. */
export interface CfVerifyResult {
  accounts: { id: string; name: string; plan: CfPlan; canDeploy: boolean; turnstile: boolean; subdomain: string | null }[];
}
/** POST /api/cloud/cloudflare/install. planAck is required unless the plan is free. */
export interface CfInstallRequest { nonce: string; accountId: string; subdomain?: string; planAck?: boolean; turnstile?: boolean }
export interface CfInstallResult { url: string; hostId: string; origin: string }
/** POST /update, /uninstall and /repair-owner. */
export interface CfHostRequest { hostId: string; /** A fresh token pasted for this action (cf-api:pending:<nonce>); else cf-api:<hostId>. */ nonce?: string }
/** GET /api/cloud/cloudflare/status?hostId= (also MCP cloudflare_status). */
export interface CfStatus { installed: boolean; plan: CfPlan; workerVersion: string | null; updateAvailable: boolean; host: string | null; domain: string | null }
/** POST /domain: a custom domain for share links (a Workers Custom Domain on a zone in the same account), or null to remove it. */
export interface CfDomainRequest { hostId: string; domain: string | null; nonce?: string }
/** GET /people?hostId= answers the people list as a Mac Cloud does. */
export interface CfPerson {
  id: string; label: string; role: "owner" | "editor" | "commenter" | "viewer";
  devices: { id: string; name: string; joinedAt: Iso }[]; invite?: { expiresAt: Iso };
}
/** POST /invite answers the link to the shell only, never to MCP. */
export interface CfInviteRequest { hostId: string; label: string; role?: "editor" | "commenter" | "viewer" }
export interface CfInviteResult { link: string; expiresAt: Iso }
export interface CfRemoveRequest { hostId: string; personId: string }

/** stateDir()/cloudflare/<installId>.json (mode 0600). Non-secret. */
export interface InstallRecord {
  installId: string;
  accountId: string;
  accountName: string;
  scriptName: string;
  /** Recorded at install and after each update; read back and compared before any update or uninstall (v5.1 #4). */
  scriptId: string;
  scriptTag: string;
  deploymentId: string;
  versionId: string;
  /** The script content etag. */
  etag: string;
  subdomain: string;
  /** Pinned at install (or at first contact on join); never changes for this installId. */
  origin: string;
  /** OWNER_RESET generation; repair bumps it and the old owner devices stop working for good. */
  ownerGen: number;
  plan: CfPlan;
  planAckAt: Iso | null;
  workerVersion: string;
  rateLimitIds: Record<"RL_AUTH" | "RL_VIEW" | "RL_COMMENT" | "RL_UNLOCK", number>;
  turnstile?: { widgetId: string; sitekey: string };
  /** The custom domain share links use (a Workers Custom Domain); the app keeps talking to `origin`. */
  domain?: string;
  /** Cloudflare's id of that Custom Domain, to detach it. */
  domainId?: string;
  /** Usage notices already shown: "<period>:<item>:<level>", this period only. */
  usageSeen?: string[];
  journal: { step: string; id?: string; at: Iso }[];
}

// ---------- route auth (v5.1 #1, #3) ----------

/** How a Worker route authenticates. `app` marks the Node server's own routes. */
export type RouteAuthKind = "none" | "ccj" | "owner-bootstrap" | "ccd-member" | "ccd-owner" | "app";
/** Gates on an app route: the x-canvas: 1 header, and a single-use native approval from the shell. */
export type AppGate = "x-canvas" | "native-approval";

export interface RouteAuth {
  method: RouteSpec["method"];
  /** ":x" matches one segment; a trailing "*" matches the rest. */
  path: string;
  auth: RouteAuthKind;
  /** ccd-member routes that further need the file's owner or creator, or the Cloud's owner. */
  check?: "file-owner";
  gate?: AppGate[];
}

const W = (method: RouteSpec["method"], path: string, auth: RouteAuthKind, check?: "file-owner"): RouteAuth =>
  check ? { method, path, auth, check } : { method, path, auth };
const A = (spec: RouteSpec, approval: boolean): RouteAuth =>
  ({ ...spec, auth: "app", gate: spec.method === "GET" ? [] : approval ? ["x-canvas", "native-approval"] : ["x-canvas"] });

/**
 * Every route and who may call it. The Worker checks in this order: public, then /v1/info, /v1/bootstrap and
 * /v1/join (before any ccd_ check, as mac/host.ts does), then the ccd_ bearer. A route not listed is a 404.
 */
export const ROUTE_AUTH: readonly RouteAuth[] = [
  ...Object.values(SHARE_ROUTES.public).map(r => W(r.method, r.path, "none")),
  W("GET", "/v1/info", "none"),
  W("POST", "/v1/bootstrap", "owner-bootstrap"),
  W("POST", "/v1/join", "ccj"),
  W("POST", "/v1/admin/lock", "ccd-owner"),
  W("GET", "/v1/admin/people", "ccd-owner"),
  W("POST", "/v1/admin/invites", "ccd-owner"),
  W("DELETE", "/v1/admin/people/:p", "ccd-owner"),
  ...Object.values(SHARE_ROUTES.owner).map(r => W(r.method, r.path, "ccd-member", "file-owner")),
  W("GET", "/v1/me", "ccd-member"),
  W("GET", "/v1/members", "ccd-member"),
  W("GET", "/v1/usage", "ccd-member"),
  W("POST", "/v1/docs", "ccd-member"),
  W("PUT", "/v1/docs/:doc/vote-design", "ccd-member"),
  ...(["GET", "POST"] as const).flatMap(m => ["threads", "ops"].map(x => W(m, `/v1/docs/:doc/${x}`, "ccd-member"))),
  W("GET", "/v1/docs/:doc/socket", "ccd-member"),
  ...(["GET", "POST"] as const).map(m => W(m, "/v1/files", "ccd-member")),
  ...(["GET", "POST", "PUT", "PATCH", "DELETE"] as const).map(m => W(m, "/v1/files/:f/*", "ccd-member")),
  A(APP_SHARE_ROUTES.get, false),
  A(APP_SHARE_ROUTES.publish, true),
  A(APP_SHARE_ROUTES.update, true),
  // Access narrows or widens; the server asks for approval when it widens or sets a password.
  A(APP_SHARE_ROUTES.access, true),
  A(APP_SHARE_ROUTES.stop, false),
  A(APP_SHARE_ROUTES.stopAll, true),
  A(APP_CLOUDFLARE_ROUTES.connect, false),
  A(APP_CLOUDFLARE_ROUTES.connectCancel, false),
  A(APP_CLOUDFLARE_ROUTES.verify, false),
  A(APP_CLOUDFLARE_ROUTES.install, true),
  A(APP_CLOUDFLARE_ROUTES.update, true),
  A(APP_CLOUDFLARE_ROUTES.uninstall, true),
  A(APP_CLOUDFLARE_ROUTES.repairOwner, true),
  A(APP_CLOUDFLARE_ROUTES.status, false),
  A(APP_CLOUDFLARE_ROUTES.domain, true),
  A(APP_CLOUDFLARE_ROUTES.usage, false),
  A(APP_CLOUDFLARE_ROUTES.people, false),
  A(APP_CLOUDFLARE_ROUTES.invite, true),
  A(APP_CLOUDFLARE_ROUTES.remove, true),
];

const SEGMENT: Record<string, RegExp> = { ":id": SHARE_ID, ":s": SHARE_ID, ":f": INSTALL_ID, ":doc": INSTALL_ID };
const matches = (pattern: string, path: string) => {
  const want = pattern.split("/"), got = path.split("/");
  const rest = want.at(-1) === "*";
  if (rest ? got.length < want.length : got.length !== want.length) return false;
  return want.every((w, i) => {
    if (w === "*" && i === want.length - 1) return got.slice(i).every(Boolean);
    const g = got[i];
    if (w === ":n.png") return /^\d{1,3}\.png$/.test(g);
    if (w.startsWith(":")) return (SEGMENT[w] ?? /^[A-Za-z0-9_-]{1,64}$/).test(g);
    return w === g;
  });
};

/** The auth rule for a request, or null (refuse) when no route matches. */
export function routeAuth(method: string, path: string): RouteAuth | null {
  return ROUTE_AUTH.find(r => r.method === method && matches(r.path, path)) ?? null;
}

// ---------- native approval (v5.1 #1) ----------

export type ApprovalAction =
  | "install" | "update" | "uninstall" | "repair" | "publish" | "update-link" | "access-widen" | "set-password"
  | "invite" | "remove-member" | "stop-all" | "set-domain";

/** What the dialog shows, and so what the answer is bound to. Only the fields an action has. */
export interface ApprovalParams {
  account?: string;
  host?: string;
  /** The installation an action on a Cloud acts on, and the Cloudflare account an install goes into: bound into the
   * hash and into the app's intent, so an approval for one Cloud never answers a request for another. */
  installId?: Uuid;
  accountId?: string;
  /** Shown only: the page labels and board names being published, so two pages with the same count look different. */
  pages?: string[];
  boardNames?: string[];
  file?: Uuid;
  title?: string;
  mode?: ShareMode;
  boards?: string[];
  expiresDays?: ExpiresDays;
  comments?: boolean;
  label?: string;
  role?: string;
  personId?: string;
  plan?: CfPlan;
  /** set-domain: the custom domain asked for, or null to remove it. */
  domain?: string | null;
}

/** Node to shell (bridge op share.confirm). `id` is random and single use. */
export interface ApprovalRequest { id: string; action: ApprovalAction; params: ApprovalParams; paramsHash: string }

/** Shell to Node. shellSecret is the per-launch secret; Node accepts an answer once, for the same id and paramsHash. */
export interface ApprovalAnswer { id: string; action: ApprovalAction; paramsHash: string; allow: boolean; shellSecret: string }

/** JSON with object keys sorted at every depth and undefined dropped, so equal params give equal text. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(v => v === undefined ? "null" : canonicalJson(v)).join(",")}]`;
  if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return `{${Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** SHA-256 hex of action + "\n" + canonicalJson(params). */
export async function approvalHash(action: ApprovalAction, params: ApprovalParams): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${action}\n${canonicalJson(params)}`)));
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

// ---------- Keychain (v5.1 #6) ----------

/**
 * Items in service cc.getcanvas.canvas.cloud. Every value is base64(UTF-8 JSON), as src/cloud-secrets.ts writes it
 * (Buffer.from(json, "utf8").toString("base64") through `security -i`). Swift writes cf-api:pending:* and share-pw:*
 * the same way.
 */
export const KEYCHAIN_ITEMS = {
  /** Device token and pinned origin: { token, origin } (or a Mac Cloud's { token, addr, key, ... }). Written by Node. */
  hosted: { prefix: "hosted:", id: INSTALL_ID, writer: "node" },
  /**
   * The Cloudflare credential while installing: a sign-in from Connect Cloudflare, { kind: "oauth", token, refresh,
   * expires } (ISO), written and refreshed by Node; or a pasted API token, { token }, written by the shell.
   */
  cfApiPending: { prefix: "cf-api:pending:", id: GUEST_NONCE, writer: "node or shell" },
  /** The same credential after install. The shell promotes pending to this; Node refreshes a sign-in in place. */
  cfApi: { prefix: "cf-api:", id: INSTALL_ID, writer: "node or shell" },
  /** A link password: { password }. Written by the shell; Node reads it only when it sets access. */
  sharePw: { prefix: "share-pw:", id: SHARE_ID, writer: "shell" },
  /** A link password chosen before the share exists: { password }. */
  sharePwPending: { prefix: "share-pw:pending:", id: INSTALL_ID, writer: "shell" },
} as const;
export type KeychainItem = keyof typeof KEYCHAIN_ITEMS;

/** The same account rule as src/cloud-secrets.ts. */
const KEYCHAIN_ACCOUNT = /^[A-Za-z0-9._@:-]{1,80}$/;

export function keychainAccount(item: KeychainItem, id: string): string | null {
  const spec = KEYCHAIN_ITEMS[item];
  const account = spec.prefix + id;
  return spec.id.test(id) && KEYCHAIN_ACCOUNT.test(account) ? account : null;
}

export function encodeKeychainValue(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** The JSON value, or null when the text is not base64 of UTF-8 JSON. Surrounding whitespace is ignored, as Node trims. */
export function decodeKeychainValue(text: string): unknown {
  const t = text.trim();
  if (!t || !/^[A-Za-z0-9+/]*={0,2}$/.test(t) || t.length % 4) return null;
  try {
    const bin = atob(t);
    const json = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bin, c => c.charCodeAt(0)));
    return JSON.parse(json);
  } catch { return null; }
}

// ---------- Worker bundle (v5.1 #12) ----------

/** dist/worker.json: the installer uploads exactly these modules and checks each sha256. */
export interface WorkerBundleManifest {
  version: string;
  compatibility_date: string;
  main_module: string;
  modules: { name: string; type: "esm" | "text" | "data" | "wasm"; sha256: string }[];
}

export function checkBundleManifest(m: unknown): string | null {
  if (!m || typeof m !== "object") return "not an object";
  const x = m as Partial<WorkerBundleManifest>;
  if (typeof x.version !== "string" || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(x.version)) return "version is not semver";
  if (typeof x.compatibility_date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(x.compatibility_date)) return "compatibility_date is not a date";
  if (!Array.isArray(x.modules) || !x.modules.length || x.modules.length > 64) return "modules missing";
  const seen = new Set<string>();
  for (const mod of x.modules) {
    if (!mod || typeof mod.name !== "string" || !/^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}$/.test(mod.name) || mod.name.includes("..")) return "module name is not plain";
    if (seen.has(mod.name)) return "module listed twice";
    seen.add(mod.name);
    if (!["esm", "text", "data", "wasm"].includes(mod.type)) return "module type unknown";
    if (typeof mod.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(mod.sha256)) return "module sha256 is not hex";
  }
  const main = x.modules.find(mod => mod.name === x.main_module);
  return main?.type === "esm" ? null : "main_module is not an esm module in the list";
}
