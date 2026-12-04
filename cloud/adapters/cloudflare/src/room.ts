// A Room object: one per Cloud file (named by its id), or one per comments-only document ("doc:<id>"). It holds the
// file's rows (cloud/core/files: FileRoom, uploads, snapshots, gc), its objects in its own SQLite (objects-sql.ts),
// its comments (cloud/core/operations.ts) and its sockets, on the WebSocket Hibernation API: who a socket is lives in
// its attachment, and on wake the Room checks that against the Team before any write or broadcast (a cached answer is
// good for ROLE_FRESH_MS; past that the Room asks again, and when it cannot, writes fail closed).
//
// HTTP reaches the Room only through the Worker's router, after the bearer passed team.identify; the router sends who
// the caller is in x-canvas-internal-me and strips that header from anything a client sent.

import { DurableObject } from "cloudflare:workers";
import type { Applied, Role } from "../../../protocol.ts";
import type { CloudLimits, GuestMoveInput, GuestPin, GuestRoomReceipt, GuestThreadInput } from "../../../protocol-share.ts";
import type { SqlStore } from "../../../core/sql.ts";
import { Operations } from "../../../core/operations.ts";
import { FileRoom, type Conn } from "../../../core/files/room.ts";
import { RoleCache } from "../../../core/files/access.ts";
import { LeaseBank, RoomLeases } from "../../../core/files/leases.ts";
import { recoverSnapshots } from "../../../core/files/snapshots.ts";
import { PresenceLimiter, type KeptPresence } from "../../../core/presence.ts";
import { Alarms } from "./alarms.ts";
import { GrantBudget } from "./budget.ts";
import { limitsFor } from "./limits.ts";
import { SqlObjects } from "./objects-sql.ts";
import { errorResponse, failure, HttpError } from "./http.ts";
import { teamOf, type Env } from "./env.ts";
import type { FileRow, DeviceAccess } from "./team.ts";
import type { Me, Port, RoomPort, ShareMirror } from "./ports.ts";
import { type Created, fileAlarms, fileRequest, fileSocket, fileMessage, fileSocketClosed, createFile, exportCopy, seedCopy, blobBytes } from "./room-files.ts";
import { CommentRooms, docMessage, docSocket } from "./room-comments.ts";

/** A cached answer about a device is good this long; then the Room asks the Team again (amendment 9). */
export const ROLE_FRESH_MS = 5_000;

/** Who a socket is and where it stands, kept in its attachment so it survives hibernation. */
export interface Attachment {
  kind: "file" | "doc";
  doc: string;
  person: string;
  device: string;
  name: string;
  role: Role;
  gen: number;
  ready: boolean;
  protocol: number;
  whiteboard: boolean;
  voting: boolean;
  session: string;
  opened: number;
  window: number;
  count: number;
  kept: KeptPresence;
}
export const attachment = (ws: WebSocket) => ws.deserializeAttachment() as Attachment;
export const sendTo = (ws: WebSocket, message: unknown) => {
  try { if (ws.readyState === WebSocket.OPEN) ws.send(typeof message === "string" ? message : JSON.stringify(message)); } catch { /* closing */ }
};

export class Room extends DurableObject<Env> implements RoomPort {
  /** The object's state and bindings, for the route modules (ctx and env are protected). */
  readonly state: DurableObjectState;
  readonly bindings: Env;
  readonly db: SqlStore;
  readonly caps: CloudLimits;
  objects!: SqlObjects;
  alarms!: Alarms;
  leases!: RoomLeases;
  importLeases!: RoomLeases;
  readonly presenceLimiter = new PresenceLimiter();
  private ops?: Operations;
  private core?: FileRoom;
  private grants?: GrantBudget;
  /** Device id to its access as the Team last said, and when. */
  private readonly access = new Map<string, { a: DeviceAccess | null; at: number }>();
  /** Upload bytes being received now (CloudLimits.uploadInFlightBytes). */
  inFlight = 0;
  /** An import request in progress (one at a time per file, as on a Mac). */
  importing = false;
  /** Messages waiting per socket session, and the chain that runs a room's messages one after another. */
  readonly queued = new Map<string, number>();
  chain: Promise<void> = Promise.resolve();
  /** Actions since the last snapshot. */
  lastAction = 0;
  comments!: CommentRooms;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.state = ctx;
    this.bindings = env;
    this.db = ctx.storage as unknown as SqlStore;
    this.caps = limitsFor(env);
    this.reinit();
    // Sockets that woke from hibernation get their auto ping answers without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('{"type":"ping"}', '{"type":"pong"}'));
  }

  /** Creates the Room's own tables and the parts over them (again after a discarded import wiped the storage). */
  reinit(): void {
    this.db.sql.exec(`CREATE TABLE IF NOT EXISTS room_file (id INTEGER PRIMARY KEY CHECK (id = 1), file TEXT NOT NULL, name TEXT NOT NULL, state TEXT NOT NULL,
      created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, transfer INTEGER NOT NULL DEFAULT 0, source_visible INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS room_moves (token TEXT PRIMARY KEY)`);
    this.objects = new SqlObjects(this.db);
    this.alarms = new Alarms(this.db, this.state.storage);
    this.leases = new RoomLeases(new LeaseBank(this.db));
    this.importLeases = new RoomLeases(new LeaseBank(this.db, { ops: 6000, messages: 120, presence: 0 }));
    this.comments = new CommentRooms(this);
  }

  now(): number { return Date.now(); }
  iso(ms = this.now()): string { return new Date(ms).toISOString(); }
  team() { return teamOf(this.env); }

  // ---------- file row ----------

  row(): FileRow | null {
    return this.db.sql.exec<FileRow>("SELECT file AS id, name, state, created_by, created_at, updated_at FROM room_file WHERE id = 1").toArray()[0] ?? null;
  }
  transfer(): { transfer: boolean; sourceVisible: boolean } {
    const r = this.db.sql.exec<{ transfer: number; source_visible: number }>("SELECT transfer, source_visible FROM room_file WHERE id = 1").toArray()[0];
    return { transfer: !!r?.transfer, sourceVisible: !!r?.source_visible };
  }
  /** Changes this file's row and tells the Team (by alarm if the Team does not answer). */
  async setRow(patch: Partial<Pick<FileRow, "name" | "state" | "updated_at">>): Promise<FileRow> {
    const sets = Object.keys(patch).map(k => `${k} = ?`).join(", ");
    if (sets) this.db.sql.exec(`UPDATE room_file SET ${sets} WHERE id = 1`, ...Object.values(patch));
    const row = this.row()!;
    await this.syncRow();
    return row;
  }
  async syncRow(): Promise<void> {
    const row = this.row();
    if (!row) return;
    try { await this.team().fileUpsert(row); }
    catch { await this.alarms.schedule("file-sync", this.now() + 30_000); }
  }

  // ---------- parts made on first use ----------

  /** The file's id, or null for a comments room. */
  fileId(): string | null { return this.row()?.id ?? null; }
  /** Comments of this room (a file's, or a comments-only document's). */
  operations(): Operations {
    if (!this.ops) {
      const ops = new Operations(this.db);
      // The person id goes with each op, as on a Mac Cloud.
      if (!this.db.sql.exec("SELECT 1 AS one FROM pragma_table_info('ops') WHERE name = 'by_id'").toArray().length) this.db.sql.exec("ALTER TABLE ops ADD COLUMN by_id TEXT");
      ops.onVotesExpired = entries => this.ctx.waitUntil(this.comments.broadcast(entries));
      this.ops = ops;
    }
    return this.ops;
  }
  fileRoom(): FileRoom {
    if (!this.core) {
      const file = this.fileId();
      if (!file) throw new HttpError(404, "not_found", "No such file");
      const roles = new RoleCache({ role: person => this.roleOf(person) }, () => this.now(), 0);
      this.core = new FileRoom({ store: this.db, file, objects: this.objects, roles, leases: this.leases, now: () => this.now() });
      recoverSnapshots(this.core);
    }
    return this.core;
  }
  budget(): GrantBudget {
    if (!this.grants) {
      const file = this.fileId();
      if (!file) throw new HttpError(404, "not_found", "No such file");
      this.grants = new GrantBudget(this.db, file, () => this.ctx.waitUntil(this.alarms.schedule("grant-settle", this.now())), () => this.now());
    }
    return this.grants;
  }
  /** After the storage was wiped (a discarded import): nothing cached may outlive it. */
  forgetAll(): void {
    this.core = undefined;
    this.grants = undefined;
    this.ops = undefined;
    this.access.clear();
  }

  // ---------- who may ----------

  /** What the router said about the caller a moment ago (it just asked the Team). */
  seed(me: Me): void {
    this.access.set(me.device, { a: { person: me.id, role: me.role, gen: me.gen, name: me.name }, at: this.now() });
  }
  /** A person's role as the freshest cached device answer says (the FileRoom's RoleCache asks this). */
  roleOf(person: string): Role | null {
    let best: { role: Role; at: number } | null = null;
    for (const { a, at } of this.access.values()) if (a?.person === person && this.now() - at < ROLE_FRESH_MS && (!best || at > best.at)) best = { role: a.role, at };
    return best?.role ?? null;
  }
  /**
   * The devices' access now: answers older than ROLE_FRESH_MS are asked again (one Team call for all). A device the
   * Team could not be asked about is `undefined` (unknown: writes fail closed); null means removed.
   */
  async accessOf(devices: string[], force = false): Promise<Map<string, DeviceAccess | null | undefined>> {
    const now = this.now();
    const old = (d: string) => !this.access.has(d) || now - this.access.get(d)!.at >= ROLE_FRESH_MS;
    const stale = [...new Set(devices)].filter(d => force || old(d));
    if (stale.length) {
      // One Team call refreshes every socket's stale answer too, so a room asks at most once per ROLE_FRESH_MS.
      for (const ws of this.ctx.getWebSockets()) { try { const d = attachment(ws).device; if (old(d) && !stale.includes(d)) stale.push(d); } catch { /* no state */ } }
      try {
        const fresh = await this.team().devices(stale);
        for (const d of stale) this.access.set(d, { a: fresh[d] ?? null, at: this.now() });
      } catch { /* unknown below */ }
    }
    const out = new Map<string, DeviceAccess | null | undefined>();
    for (const d of devices) {
      const hit = this.access.get(d);
      out.set(d, hit && this.now() - hit.at < ROLE_FRESH_MS ? hit.a : undefined);
    }
    return out;
  }
  async accessOne(device: string): Promise<DeviceAccess | null | undefined> {
    return (await this.accessOf([device])).get(device);
  }
  conn(a: { person: string; name: string; role: Role }): Conn { return { author: { id: a.person, name: a.name }, role: a.role }; }

  sockets(kind?: "file" | "doc"): WebSocket[] {
    return this.ctx.getWebSockets().filter(ws => { try { return !kind || attachment(ws).kind === kind; } catch { return false; } });
  }

  /**
   * Every open socket against the Team now: a removed device is told and closed, a lowered role is told (file) or
   * closed (comments). Answers the sockets still allowed.
   */
  async recheck(force = false): Promise<WebSocket[]> {
    const sockets = this.sockets();
    if (!sockets.length) return [];
    const access = await this.accessOf(sockets.map(ws => attachment(ws).device), force);
    const kept: WebSocket[] = [];
    for (const ws of sockets) {
      const s = attachment(ws);
      const a = access.get(s.device);
      if (a === undefined) { ws.close(1011, "Could not check access"); continue; }
      if (a === null) {
        sendTo(ws, s.kind === "file" ? { type: "removed" } : { type: "error", code: "unauthenticated", message: "Removed from this Cloud" });
        ws.close(1008, s.kind === "file" ? "removed" : "Permission changed");
        continue;
      }
      if (a.role !== s.role || a.gen !== s.gen) {
        const lower = rank[a.role] < rank[s.role];
        if (s.kind === "doc" && lower) { ws.close(1008, "Permission changed"); continue; }
        ws.serializeAttachment({ ...s, role: a.role, gen: a.gen, name: a.name });
        if (s.kind === "file" && a.role !== s.role) sendTo(ws, { type: "role", role: a.role });
      }
      kept.push(ws);
    }
    return kept;
  }

  // ---------- HTTP ----------

  async fetch(request: Request): Promise<Response> {
    let me: Me;
    try { me = JSON.parse(request.headers.get("x-canvas-internal-me") ?? ""); } catch { return failure(403, "forbidden", "Worker identity required"); }
    if (!me || typeof me.id !== "string" || typeof me.device !== "string") return failure(403, "forbidden", "Worker identity required");
    this.seed(me);
    const url = new URL(request.url);
    try {
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        if (/^\/v1\/files\/[^/]+\/socket$/.test(url.pathname)) return await fileSocket(this, request, me);
        if (/^\/v1\/docs\/[^/]+\/socket$/.test(url.pathname)) return await docSocket(this, request, me);
        return failure(404, "not_found", "No such route");
      }
      return await fileRequest(this, request, url, me);
    } catch (e) {
      return errorResponse(e);
    }
  }

  async webSocketMessage(ws: WebSocket, payload: string | ArrayBuffer): Promise<void> {
    let s: Attachment;
    try { s = attachment(ws); } catch { ws.close(1011, "Lost socket state"); return; }
    if (typeof payload !== "string") { ws.close(1003, "Text only"); return; }
    if (s.kind === "file") return fileMessage(this, ws, payload);
    return docMessage(this, ws, payload);
  }
  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try { if (attachment(ws).kind === "file") fileSocketClosed(this, ws); } catch { /* no state */ }
    try { ws.close(code === 1005 || code === 1006 ? 1000 : code, reason); } catch { /* closed */ }
  }
  async webSocketError(ws: WebSocket): Promise<void> {
    try { if (attachment(ws).kind === "file") fileSocketClosed(this, ws); } catch { /* no state */ }
    try { ws.close(1011, "Socket error"); } catch { /* closed */ }
  }

  // ---------- RPC: files ----------

  /** POST /v1/files, after the Team registered the id. */
  async create(me: Me, body: { id: string; name: string; importing?: boolean; transfer?: boolean; sourceVisible?: boolean; version?: string }): Promise<Created> {
    this.seed(me);
    return createFile(this, me, body);
  }
  /** The state and blob list of a live file, for a copy (duplicate). */
  async exportCopy(me: Me): Promise<{ name: string; state: string; blobs: { sha256: string; bytes: number; type: string }[] } | null> {
    this.seed(me);
    const copy = await exportCopy(this, me);
    return copy && { ...copy, state: JSON.stringify(copy.state) };
  }
  /** A copy's first state and blobs (fetched from `from`'s Room one at a time). */
  async seedCopy(me: Me, row: { id: string; name: string }, from: string, state: string, blobs: { sha256: string; bytes: number; type: string }[]): Promise<Created> {
    this.seed(me);
    return seedCopy(this, me, row, from, JSON.parse(state), blobs);
  }
  /** One blob's bytes, for another Room of this Cloud (copy, duplicate). Null when this file does not hold it live. */
  async blob(sha256: string): Promise<{ bytes: Uint8Array; type: string } | null> { return blobBytes(this, sha256); }
  /** The Team's reconcile: which of these grants this Room still holds. */
  async heldGrants(keys: string[]): Promise<string[]> { return this.fileId() ? this.budget().held(keys) : []; }

  // ---------- RPC: comments (comments-only documents, from the router) ----------

  async docRead(doc: string, since: number, me?: Me) { return this.comments.read(doc, since, me); }
  async docSubmit(doc: string, ops: unknown[], me: Me, voting: boolean, members: { id: string; name: string }[]) { this.seed(me); return this.comments.submitDoc(doc, ops, me, voting, members); }
  async docVoteDesign(me: Me, value: unknown) { this.seed(me); return this.comments.voteDesign(me, value); }

  // ---------- RPC: RoomPort ----------

  async setShare(mirror: ShareMirror): Promise<void> { this.comments.setShare(mirror); }
  async disableShare(id: string, gen: number): Promise<void> { this.comments.disableShare(id, gen); }
  async guestComment(gen: number, input: GuestThreadInput): Promise<Port<{ receipt: GuestRoomReceipt; entries: Applied[] }>> {
    return this.comments.guest(gen, input);
  }
  async guestMove(gen: number, input: GuestMoveInput): Promise<Port<{ entries: Applied[] }>> { return this.comments.guestMove(gen, input); }
  async guestPins(gen: number, shareId: string, nonces: string[]): Promise<Port<GuestPin[]>> { return this.comments.guestPins(gen, shareId, nonces); }
  async revoke(personId: string, _gen: number): Promise<void> {
    // Every cached answer about this person is stale now; their sockets are checked against the Team at once.
    for (const [device, hit] of this.access) if (hit.a?.person === personId) this.access.delete(device);
    const theirs = this.sockets().filter(ws => attachment(ws).person === personId);
    if (!theirs.length) return;
    const access = await this.accessOf(theirs.map(ws => attachment(ws).device), true);
    for (const ws of theirs) {
      const s = attachment(ws), a = access.get(s.device);
      if (a === undefined) ws.close(1011, "Could not check access");
      else if (a === null) {
        sendTo(ws, s.kind === "file" ? { type: "removed" } : { type: "error", code: "unauthenticated", message: "Removed from this Cloud" });
        ws.close(1008, s.kind === "file" ? "removed" : "Permission changed");
      } else if (a.role !== s.role) {
        if (s.kind === "doc" && rank[a.role] < rank[s.role]) { ws.close(1008, "Permission changed"); continue; }
        ws.serializeAttachment({ ...s, role: a.role, gen: a.gen });
        if (s.kind === "file") sendTo(ws, { type: "role", role: a.role });
      }
    }
  }
  /**
   * A file that left the Cloud (Trash, or moved to this Mac) stops its links: the mirrors here at once, so no guest
   * comment lands, then every Share in the Team's index for the file is revoked. What fails is retried by alarm.
   */
  async revokeShares(): Promise<void> {
    const file = this.fileId();
    if (!file) return;
    this.db.sql.exec("UPDATE share_links SET active = 0, comments = 0");
    try {
      for (const id of await this.team().sharesFor(file)) await this.bindings.SHARE.getByName(id).revoke();
      await this.alarms.cancel("share-revoke");
    } catch {
      await this.alarms.schedule("share-revoke", this.now() + 30_000);
    }
  }
  async closeAll(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(1012, "This Cloud is closing"); } catch { /* closed */ } }
  }

  // ---------- alarms ----------

  async alarm(): Promise<void> {
    await this.alarms.run({
      ...fileAlarms(this),
      vote: async () => {
        const ops = this.operations();
        ops.expireDueVotes();
        await this.scheduleVotes();
      },
      "grant-settle": async () => {
        if (!this.fileId()) return;
        const left = await this.budget().settle(this.team());
        if (left) await this.alarms.schedule("grant-settle", this.now());
      },
      "file-sync": async () => { await this.team().fileUpsert(this.row()!); },
      "share-revoke": async () => { if (this.row()?.state === "trash") await this.revokeShares(); },
    });
  }
  async scheduleVotes(): Promise<void> {
    const next = this.operations().nextVoteExpiry();
    if (next === undefined) await this.alarms.cancel("vote");
    else await this.alarms.schedule("vote", next, true);
  }
}

const rank: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, owner: 4 };
