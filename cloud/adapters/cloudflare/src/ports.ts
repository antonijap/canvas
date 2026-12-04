// The seams between the Worker's parts, so the Worker core (Team, Room, router) and the share package (src/share/*)
// can be written apart. Each Durable Object class implements its port; callers use the port through a stub
// (env.TEAM.getByName("team"), env.ROOM.getByName(fileId), env.SHARE.getByName(shareId)). RPC results are plain data.
// Nothing here may import node:* or the Mac adapter.

import type { Applied, ErrorCode, Iso, Role, Uuid } from "../../../protocol.ts";
import type {
  CfPerson, CloudLimits, ExpiresDays, GuestCommentRequest, GuestMoveInput, GuestMoveRequest, GuestPin, GuestPinsRequest, GuestReceipt, GuestRoomReceipt, GuestThreadInput, LayerBox, PrivateLayer,
  PublicPin, ShareAccessPatch, ShareData, ShareInfo, ShareMode, ShareRevocation, VersionManifest,
} from "../../../protocol-share.ts";

/** A failure an RPC answers instead of throwing, so the router maps it to one HTTP status without leaking detail. */
export interface PortError { error: ErrorCode | "gone" | "busy" | "locked" | "stale"; message: string; status: number }
export type Port<T> = T | PortError;
export const isPortError = (x: unknown): x is PortError =>
  !!x && typeof x === "object" && "error" in x && typeof (x as PortError).status === "number";

/** The caller of an owner route, after the bearer passed `team.identify`. */
export interface Me {
  /** Person id: random, never reused. */
  id: string;
  device: string;
  /** The person's label, unverified. */
  name: string;
  email: string;
  role: Role;
  /** The Team's role generation; a Room re-checks it before every write and broadcast. */
  gen: number;
}

// ---------- Team DO ("team") ----------

export interface TeamPort {
  // people and devices (port of mac/host.ts:143-330)
  /**
   * POST /v1/bootstrap. sha256(ownerToken) must equal OWNER_BOOTSTRAP_HASH, or OWNER_RESET's hash at a higher gen
   * (repair: the old owner devices stop working for good). Consumed once; the same token again after a lost response
   * answers the same Me, any other token is refused.
   */
  bootstrap(ownerToken: string, device: { name: string }, reset: { gen: number; hash: string } | null): Promise<Port<Me & { hostId: string }>>;
  /** A device bearer (ccd_) to its person, or null. Constant time; unknown and removed look the same. */
  identify(token: string): Promise<Me | null>;
  /**
   * POST /v1/join with a ccj_ code as bearer, checked before any ccd_ route. Single use, 48 h. The same code and the
   * same new device token again after a lost response answers the same Me; anything else is refused.
   */
  join(code: string, body: { token: string; device: { name: string } }): Promise<Port<Me & { hostId: string }>>;
  invite(label: string, role?: Exclude<Role, "owner">): Promise<Port<{ personId: string; code: string; expiresAt: Iso }>>;
  people(): Promise<CfPerson[]>;
  remove(personId: string): Promise<boolean>;
  /** The current role generation for a person, or null once removed. */
  roleGen(personId: string): Promise<{ role: Role; gen: number } | null>;

  // files and storage
  registerFile(file: Uuid, me: Me, title: string): Promise<Port<{ file: Uuid }>>;
  fileOwner(file: Uuid): Promise<{ owner: string; creator: string } | null>;
  /** Idempotent by reservationId: a Room asks again after a crash and gets the same answer. */
  grant(file: Uuid, reservationId: string, bytes: number): Promise<Port<{ granted: number }>>;
  settle(file: Uuid, reservationId: string, usedBytes: number): Promise<void>;

  // shares
  /** Adds a share to the index; refuses past CloudLimits.liveShares. */
  addShare(share: { id: string; file: Uuid; by: string }): Promise<Port<{ id: string }>>;
  /** Stop sharing, step 3. Idempotent; retried by the Share DO's alarm. */
  removeShare(id: string): Promise<void>;
  sharesFor(file: Uuid): Promise<string[]>;
  /** Every share in the index, whatever state its file is in. */
  allShares(): Promise<{ id: string; file: Uuid }[]>;
  /** Byte reservation across every share (CloudLimits.allSharesBytes); 0 bytes releases. */
  reserveShareBytes(id: string, version: number, bytes: number): Promise<Port<{ reserved: number }>>;
  /** Leases a block of the day's public request budget to one Share DO. 0 means the day is spent. */
  leasePublic(day: string, want: number): Promise<{ granted: number; day: string }>;

  // install state
  locked(): Promise<boolean>;
  /** POST /v1/admin/lock (uninstall): closes public routes and sockets. */
  lock(): Promise<void>;
  limits(): Promise<CloudLimits>;
}

// ---------- Room DO (one per file id) ----------

/** The Room's mirror of a share, so it can re-check generation and comments-on without calling the Share DO. */
export interface ShareMirror { id: string; gen: number; active: boolean; comments: boolean }

export interface RoomPort {
  /** Upserts the mirror; called by the owner route after create, access change and commit. */
  setShare(mirror: ShareMirror): Promise<void>;
  /**
   * Stop sharing, step 2: persists the share as disabled at `gen` (kept, not deleted, so a late guest comment fails the
   * generation check). Idempotent; the Share DO retries it by alarm until it answers.
   */
  disableShare(id: string, gen: number): Promise<void>;
  /**
   * From the Share DO only. Re-checks the mirror (active, comments on, same gen), then Operations.submitGuest, then
   * broadcasts `applied` to member sockets. A duplicate nonce answers the first receipt and broadcasts nothing.
   */
  guestComment(gen: number, input: GuestThreadInput): Promise<Port<{ receipt: GuestRoomReceipt; entries: Applied[] }>>;
  /** From the Share DO only. Same mirror check, then Operations.moveGuest (the nonce's own thread), then broadcasts. */
  guestMove(gen: number, input: GuestMoveInput): Promise<Port<{ entries: Applied[] }>>;
  /** From the Share DO only. Where the nonces' threads are now (private anchors), while the share is active. */
  guestPins(gen: number, shareId: string, nonces: string[]): Promise<Port<GuestPin[]>>;
  /**
   * Drops sockets of a removed device or a lowered role. The Team persists the push and retries it by alarm until a
   * Room answers; idempotent for the same (personId, gen).
   */
  revoke(personId: string, gen: number): Promise<void>;
  /** Drops every socket (uninstall lock). */
  closeAll(): Promise<void>;
}

// ---------- Share DO (one per share id) ----------

/** The access answer for one public request. Every refusal is the same 404 to the browser. */
export type ShareAccess =
  | { ok: true; file: Uuid; gen: number; version: number; comments: boolean }
  | { ok: false; reason: "password"; gen: number }
  | { ok: false; reason: "not_found" | "busy" };

export interface SharePort {
  // owner side (routeShareOwner)
  create(meta: { id: string; file: Uuid; title: string; mode: ShareMode; comments: boolean; expiresDays: ExpiresDays; by: string }): Promise<Port<ShareInfo>>;
  info(): Promise<ShareInfo | null>;
  /** Widening or a password change bumps gen. The password is hashed here (PBKDF2) and never stored in clear. */
  setAccess(patch: ShareAccessPatch): Promise<Port<ShareInfo>>;
  /** Reserves bytes and answers the staged version; staged versions die after CloudLimits.stagedVersionMs. */
  stage(manifest: VersionManifest): Promise<Port<{ v: number }>>;
  /** PNG checks: signature, IHDR size, byte length and sha256 equal to the manifest, at most 2 attempts per board. */
  putBoard(v: number, n: number, png: ReadableStream<Uint8Array> | ArrayBuffer): Promise<Port<{ n: number }>>;
  putLayers(v: number, boards: { n: number; boxes: LayerBox[] }[], map: PrivateLayer[]): Promise<Port<{ v: number }>>;
  /** Compare-and-swap on the live version; the old version is deleted in the same transaction. */
  commit(v: number, expect: number | null): Promise<Port<ShareInfo>>;
  /**
   * The live version's boards as its private map names them (owner route only, never served): what a link shows, so
   * the app can keep a link made before it kept links current. `count` is the version's number of boards.
   */
  liveBoards(): Promise<{ version: number | null; count: number; boards: { n: number; page: string; board: string }[] }>;
  /**
   * Stop sharing, step 1: persists `revoked` (every public read is a 404 from here), then tries room.disableShare and
   * team.removeShare in that order. A step that fails or loses its answer is retried by alarm; the DO keeps the
   * revocation row until all steps are done, then runs deleteAll(). Calling it again answers the current state.
   */
  revoke(): Promise<ShareRevocation>;
  revocation(): Promise<ShareRevocation>;

  // public side (routePublic)
  /** Checks mode, expiry, revocation and the cookie's gen. `cookie` is the raw __Host-s<id> value or null. */
  access(cookie: string | null): Promise<ShareAccess>;
  data(cookie: string | null): Promise<ShareData | null>;
  /** The live version and when it went live, for the viewer's check; not counted against the public budget. */
  version(cookie: string | null): Promise<{ version: number; updatedAt: string | null } | null>;
  png(cookie: string | null, v: number, n: number): Promise<ReadableStream<Uint8Array> | null>;
  /** One board's hit-test boxes of the live version, loaded by the viewer per board (v5.1 #10). */
  layers(cookie: string | null, v: number, n: number): Promise<LayerBox[] | null>;
  /** Counts the attempt before PBKDF2 runs. Answers the cookie value on success. */
  unlock(password: string): Promise<{ ok: true; cookie: string; maxAge: number } | { ok: false; reason: "wrong" | "limited" | "not_found" }>;
  /**
   * Exact Origin and CSRF (HMAC(COOKIE_KEY, shareId|gen|day)) are checked by the route first. Then access, comments
   * on, nonce dedup, daily caps, Turnstile, the private map by guestLookupKey(share, live version, n, layer), then
   * room.guestComment. Answers only publicReceipt fields.
   */
  guestComment(cookie: string | null, req: GuestCommentRequest, ip: string | null): Promise<Port<GuestReceipt>>;
  /** A guest moves a comment this share took from that nonce to another layer of the live version. Answers the new receipt. */
  guestMove(cookie: string | null, req: GuestMoveRequest): Promise<Port<GuestReceipt>>;
  /** Where the guest's own comments are now, on the live version's layers; hidden when off them. */
  guestPins(cookie: string | null, req: GuestPinsRequest): Promise<Port<PublicPin[]>>;
}

// ---------- bindings and route entry points ----------

/** A Durable Object namespace as the routes use it: a stub by name that speaks the port. */
export interface PortNamespace<P> { getByName(name: string): P }

/** A Workers rate-limit binding. */
export interface RateLimit { limit(options: { key: string }): Promise<{ success: boolean }> }

/** The Worker's bindings (spec section 3, env.ts). Package A's Env must satisfy this. */
export interface WorkerEnv {
  TEAM: PortNamespace<TeamPort>;
  ROOM: PortNamespace<RoomPort>;
  SHARE: PortNamespace<SharePort>;
  RL_AUTH: RateLimit;
  RL_VIEW: RateLimit;
  RL_COMMENT: RateLimit;
  RL_UNLOCK: RateLimit;
  PEPPER: string;
  COOKIE_KEY: string;
  OWNER_BOOTSTRAP_HASH: string;
  /** JSON { gen, hash }. */
  OWNER_RESET?: string;
  INSTALL_ID: string;
  PLAN: "free" | "paid" | "unknown";
  /** JSON CloudLimits; falls back to CF_LIMITS for PLAN. */
  CAPS?: string;
  TURNSTILE_SITEKEY?: string;
  /** The custom domain share links use (installer, setDomain); the Worker also answers there. */
  SHARE_DOMAIN?: string;
  TURNSTILE_SECRET?: string;
  SERVER_VERSION: string;
}

/**
 * Owner share routes under /v1/files/:f/shares and /v1/shares/:s (SHARE_ROUTES.owner), called by the router after the
 * bearer passed identify. Answers null when the path is not a share route, so the router goes on.
 */
export type RouteShareOwner = (req: Request, env: WorkerEnv, me: Me) => Promise<Response | null>;

/**
 * Public routes /s/*, /_s/* and /robots.txt (SHARE_ROUTES.public). No bearer; the router sends them here before any
 * auth. Answers null when the path is not public, so the router goes on.
 */
export type RoutePublic = (req: Request, env: WorkerEnv) => Promise<Response | null>;
