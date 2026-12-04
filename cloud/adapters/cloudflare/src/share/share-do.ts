// The Share Durable Object: one per link. It holds the access state, the password verifier, the published PNGs in
// SQLite chunks, the opaque layer boxes and their private map, and the guest nonce, cap and unlock counters.
// Every public read checks access here; nothing is cached anywhere else.
import { DurableObject } from "cloudflare:workers";
import {
  cleanGuestBody, cleanGuestName, GUEST_PINS_MAX, guestLookupKey, isGuestNonce, isShareId, LAYER_ID, publicReceipt,
} from "../../../../protocol-share.ts";
import type {
  BoardManifest, CloudLimits, ExpiresDays, GuestCommentRequest, GuestMoveRequest, GuestPinsRequest, GuestReceipt, LayerBox, PrivateLayer,
  PublicPin, ShareAccessPatch, ShareData, ShareInfo, ShareMode, ShareRevocation, VersionManifest,
} from "../../../../protocol-share.ts";
import { isPortError } from "../ports.ts";
import type { Port, PortError, ShareAccess, ShareMirror, SharePort, WorkerEnv } from "../ports.ts";
import { sha256Hex, utcDay } from "./bytes.ts";
import { capsFor } from "./caps.ts";
import { checkCookie, makeCookie } from "./cookies.ts";
import { csrfToken } from "./csrf.ts";
import { hashPassword, PASSWORD_MAX_CHARS, verifyPassword } from "./password.ts";
import type { StoredPassword } from "./password.ts";

const PART = 1024 * 1024;
const DAY = 86400_000;
const HOUR = 3600_000;
const FLUSH_EVERY = 50;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MODES: readonly ShareMode[] = ["private", "password", "link"];
const rank = (m: ShareMode) => MODES.indexOf(m);

type Meta = {
  id: string; file: string; title: string; mode: ShareMode; gen: number; expires_at: number | null; comments_on: number;
  live_version: number | null; next_v: number; created: number; updated: number | null; revoked: number | null;
  guest_threads: number;
}
type Revoking = { since: number; gen: number; room: number; team: number; attempts: number; next_at: number }
type BoardRow = { n: number; page_label: string; w: number; h: number; logical_w: number; logical_h: number; bytes: number; sha256: string; attempts: number; done: number }

const fail = (error: PortError["error"], status: number, message: string): PortError => ({ error, status, message });
const gone = () => fail("not_found", 404, "No such share");
const iso = (ms: number | null) => ms === null ? null : new Date(ms).toISOString();
const finite = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x);
const int = (x: unknown, min: number, max: number): x is number => Number.isSafeInteger(x) && (x as number) >= min && (x as number) <= max;
const text = (x: unknown, max: number): x is string => typeof x === "string" && x.length > 0 && x.length <= max;
const expiresOk = (x: unknown): x is ExpiresDays => x === 7 || x === 30 || x === null;

export class Share extends DurableObject<WorkerEnv> implements SharePort {
  private readonly sql: SqlStorage;
  /** Public hits not yet written to `counters` (flushed every 50). */
  private hits = 0;
  /** Whether this share's tables exist. An id never created (any well-formed id a stranger tries) keeps no storage:
   * every read answers as unknown from a read-only probe, and only create() makes the tables. */
  private ready: boolean;

  constructor(ctx: DurableObjectState, env: WorkerEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.ready = this.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray().length > 0;
    if (this.ready) this.migrate();
  }

  private migrate() {
    this.ready = true;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS meta (k INTEGER PRIMARY KEY CHECK (k = 1), id TEXT NOT NULL, file TEXT NOT NULL,
        title TEXT NOT NULL, mode TEXT NOT NULL, gen INTEGER NOT NULL, expires_at INTEGER, comments_on INTEGER NOT NULL,
        live_version INTEGER, next_v INTEGER NOT NULL, created INTEGER NOT NULL, updated INTEGER, revoked INTEGER,
        guest_threads INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pw (k INTEGER PRIMARY KEY CHECK (k = 1), salt TEXT NOT NULL, verifier TEXT NOT NULL, iterations INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS versions (v INTEGER PRIMARY KEY, state TEXT NOT NULL, bytes INTEGER NOT NULL, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS boards (v INTEGER NOT NULL, n INTEGER NOT NULL, page_label TEXT NOT NULL, w INTEGER NOT NULL,
        h INTEGER NOT NULL, logical_w REAL NOT NULL, logical_h REAL NOT NULL, bytes INTEGER NOT NULL, sha256 TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0, done INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (v, n));
      CREATE TABLE IF NOT EXISTS png (v INTEGER NOT NULL, n INTEGER NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (v, n, part));
      CREATE TABLE IF NOT EXISTS layers (v INTEGER NOT NULL, n INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (v, n));
      CREATE TABLE IF NOT EXISTS private_map (v INTEGER NOT NULL, l TEXT NOT NULL, n INTEGER NOT NULL, page TEXT NOT NULL,
        board TEXT NOT NULL, node TEXT NOT NULL, PRIMARY KEY (v, l));
      CREATE TABLE IF NOT EXISTS nonces (nonce TEXT PRIMARY KEY, receipt TEXT, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS counters (day TEXT NOT NULL, kind TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (day, kind));
      CREATE TABLE IF NOT EXISTS unlock_attempts (hour INTEGER PRIMARY KEY, n INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS revocation (k INTEGER PRIMARY KEY CHECK (k = 1), since INTEGER NOT NULL, gen INTEGER NOT NULL,
        room INTEGER NOT NULL, team INTEGER NOT NULL, attempts INTEGER NOT NULL, next_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS releases (v INTEGER PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS alarm_due (kind TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tomb (k INTEGER PRIMARY KEY CHECK (k = 1), at INTEGER NOT NULL, gen INTEGER NOT NULL);
    `);
  }

  // ---------- reading state ----------

  private caps(): CloudLimits { return capsFor(this.env); }
  private meta(): Meta | null { return this.ready ? this.sql.exec<Meta>("SELECT * FROM meta").toArray()[0] ?? null : null; }
  /** The share while it is not revoked. */
  private live(): Meta | null { const m = this.meta(); return m && m.revoked === null ? m : null; }
  private team() { return this.env.TEAM.getByName("team"); }
  private room(file: string) { return this.env.ROOM.getByName(file); }
  private password(): StoredPassword | null { return !this.ready ? null : this.sql.exec<StoredPassword>("SELECT salt, verifier, iterations FROM pw").toArray()[0] ?? null; }
  private count(day: string, kind: string) { return !this.ready ? 0 : this.sql.exec<{ n: number }>("SELECT n FROM counters WHERE day = ? AND kind = ?", day, kind).toArray()[0]?.n ?? 0; }
  private bump(day: string, kind: string, by: number) {
    this.sql.exec("INSERT INTO counters (day, kind, n) VALUES (?, ?, ?) ON CONFLICT (day, kind) DO UPDATE SET n = n + excluded.n", day, kind, by);
  }

  private shareInfo(m: Meta): ShareInfo {
    return {
      id: m.id, file: m.file, title: m.title, mode: m.mode, gen: m.gen, expiresAt: iso(m.expires_at), comments: !!m.comments_on,
      liveVersion: m.live_version, created: iso(m.created)!, updatedAt: iso(m.updated), url: `/s/${m.id}`, guestThreads: m.guest_threads,
    };
  }

  /** The mirror the owner route hands the Room after create, access change and commit. */
  async mirror(): Promise<ShareMirror | null> {
    const m = this.live();
    return m ? { id: m.id, gen: m.gen, active: m.mode !== "private", comments: !!m.comments_on } : null;
  }

  // ---------- alarms: one per DO, multiplexed by kind ----------

  private async schedule(kind: string, at: number) {
    this.sql.exec("INSERT INTO alarm_due (kind, at) VALUES (?, ?) ON CONFLICT (kind) DO UPDATE SET at = MIN(at, excluded.at)", kind, at);
    await this.arm();
  }
  private async arm() {
    const next = this.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM alarm_due").one().at;
    if (next === null) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  async alarm() {
    if (!this.ready) return;
    const now = Date.now();
    const due = this.sql.exec<{ kind: string }>("SELECT kind FROM alarm_due WHERE at <= ?", now).toArray().map(r => r.kind);
    for (const kind of due) this.sql.exec("DELETE FROM alarm_due WHERE kind = ?", kind);
    for (const kind of due) {
      if (kind === "revoke") { if (await this.advanceRevocation()) return; }
      else if (kind === "stage") this.expireStaged(now);
      else if (kind === "budget") this.flushHits();
      if (kind === "stage" || kind === "release") await this.releaseBytes();
    }
    if (this.tombstone()) return;
    await this.arm();
  }

  // ---------- owner side ----------

  async create(meta: { id: string; file: string; title: string; mode: ShareMode; comments: boolean; expiresDays: ExpiresDays; by: string }): Promise<Port<ShareInfo>> {
    if (!isShareId(meta.id) || !UUID.test(meta.file) || !text(meta.title, 200) || !MODES.includes(meta.mode) ||
      typeof meta.comments !== "boolean" || !expiresOk(meta.expiresDays) || !text(meta.by, 200)) return fail("invalid", 400, "Share fields are not valid");
    if (this.meta() || this.tombstone()) return fail("conflict", 409, "Share exists");
    this.migrate();
    const now = Date.now();
    this.sql.exec(`INSERT INTO meta (k, id, file, title, mode, gen, expires_at, comments_on, live_version, next_v, created, updated, revoked, by)
      VALUES (1, ?, ?, ?, ?, 1, ?, ?, NULL, 1, ?, NULL, NULL, ?)`,
    meta.id, meta.file, meta.title, meta.mode, meta.expiresDays ? now + meta.expiresDays * DAY : null, meta.comments ? 1 : 0, now, meta.by);
    return this.shareInfo(this.meta()!);
  }

  async info(): Promise<ShareInfo | null> {
    const m = this.live();
    return m ? this.shareInfo(m) : null;
  }

  async setAccess(patch: ShareAccessPatch): Promise<Port<ShareInfo>> {
    if (!patch || typeof patch !== "object" || Object.keys(patch).some(k => !["mode", "password", "expiresDays", "comments"].includes(k)))
      return fail("invalid", 400, "Unknown access field");
    const { mode, password, expiresDays, comments } = patch;
    if (mode !== undefined && !MODES.includes(mode)) return fail("invalid", 400, "mode is private, link or password");
    if (expiresDays !== undefined && !expiresOk(expiresDays)) return fail("invalid", 400, "expiresDays is 7, 30 or null");
    if (comments !== undefined && typeof comments !== "boolean") return fail("invalid", 400, "comments is true or false");
    if (password !== undefined && !text(password, PASSWORD_MAX_CHARS)) return fail("invalid", 400, `The password is 1 to ${PASSWORD_MAX_CHARS} characters`);
    const before = this.live();
    if (!before) return gone();
    const next = mode ?? before.mode;
    if (next === "password" && password === undefined && !this.password()) return fail("invalid", 400, "Password mode needs a password");
    const hashed = password === undefined ? null : await hashPassword(password, this.env.PEPPER);
    const m = this.live();
    if (!m) return gone();
    const changed = hashed !== null && this.password() !== null;
    const gen = m.gen + (rank(next) > rank(m.mode) || changed ? 1 : 0);
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      if (hashed) this.sql.exec("INSERT OR REPLACE INTO pw (k, salt, verifier, iterations) VALUES (1, ?, ?, ?)", hashed.salt, hashed.verifier, hashed.iterations);
      this.sql.exec("UPDATE meta SET mode = ?, gen = ?, expires_at = ?, comments_on = ?, updated = ?",
        next, gen, expiresDays === undefined ? m.expires_at : expiresDays === null ? null : now + expiresDays * DAY,
        comments === undefined ? m.comments_on : comments ? 1 : 0, now);
    });
    return this.shareInfo(this.meta()!);
  }

  async stage(manifest: VersionManifest): Promise<Port<{ v: number }>> {
    const caps = this.caps();
    const boards = manifest?.boards;
    if (!Array.isArray(boards) || boards.length === 0) return fail("invalid", 400, "A version needs boards");
    if (boards.length > caps.boardsPerShare) return fail("quota", 413, `A link shows at most ${caps.boardsPerShare} boards`);
    const seen = new Set<number>();
    let total = 0;
    for (const b of boards as BoardManifest[]) {
      if (!b || typeof b !== "object" || !int(b.n, 0, caps.boardsPerShare - 1) || seen.has(b.n) || !text(b.pageLabel, 200) ||
        !int(b.w, 1, caps.pngSide) || !int(b.h, 1, caps.pngSide) || !finite(b.logicalW) || !finite(b.logicalH) ||
        b.logicalW <= 0 || b.logicalH <= 0 || !Number.isSafeInteger(b.bytes) || b.bytes < 34 ||
        typeof b.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(b.sha256)) return fail("invalid", 400, "A board in the manifest is not valid");
      if (b.bytes > caps.pngBytes) return fail("quota", 413, "A board picture is too large");
      seen.add(b.n);
      total += b.bytes;
    }
    if (total > caps.publishBytes) return fail("quota", 413, "These boards are too large to publish together");
    if (!this.live()) return gone();
    const now = Date.now();
    const v = this.ctx.storage.transactionSync(() => {
      for (const { v: old } of this.sql.exec<{ v: number }>("SELECT v FROM versions WHERE state = 'staged'").toArray()) this.dropVersion(old);
      const v = this.sql.exec<{ next_v: number }>("UPDATE meta SET next_v = next_v + 1 RETURNING next_v - 1 AS next_v").one().next_v;
      this.sql.exec("INSERT INTO versions (v, state, bytes, created) VALUES (?, 'staged', ?, ?)", v, total, now);
      for (const b of boards) this.sql.exec(`INSERT INTO boards (v, n, page_label, w, h, logical_w, logical_h, bytes, sha256)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, v, b.n, b.pageLabel, b.w, b.h, b.logicalW, b.logicalH, b.bytes, b.sha256);
      return v;
    });
    let reserved: Port<{ reserved: number }>;
    try { reserved = await this.team().reserveShareBytes(this.live()!.id, v, total); }
    catch { reserved = fail("server", 503, "Could not reserve storage; try again"); }
    if (isPortError(reserved) || !this.live()) {
      this.ctx.storage.transactionSync(() => this.dropVersion(v));
      await this.releaseBytes();
      return isPortError(reserved) ? reserved : gone();
    }
    await this.schedule("stage", now + caps.stagedVersionMs);
    await this.releaseBytes();
    return { v };
  }

  /** Deletes a version's rows and queues its byte reservation for release. Call inside a transaction. */
  private dropVersion(v: number) {
    for (const table of ["versions", "boards", "png", "layers", "private_map"]) this.sql.exec(`DELETE FROM ${table} WHERE v = ?`, v);
    this.sql.exec("INSERT OR IGNORE INTO releases (v) VALUES (?)", v);
  }

  private expireStaged(now: number) {
    const ms = this.caps().stagedVersionMs;
    this.ctx.storage.transactionSync(() => {
      for (const { v } of this.sql.exec<{ v: number }>("SELECT v FROM versions WHERE state = 'staged' AND created <= ?", now - ms).toArray()) this.dropVersion(v);
    });
    const left = this.sql.exec<{ at: number | null }>("SELECT MIN(created) AS at FROM versions WHERE state = 'staged'").one().at;
    if (left !== null) this.sql.exec("INSERT OR REPLACE INTO alarm_due (kind, at) VALUES ('stage', ?)", left + ms);
  }

  /** Gives dropped versions' bytes back to the Team; what fails is retried by alarm. */
  private async releaseBytes() {
    const m = this.meta();
    if (!m) return;
    for (const { v } of this.sql.exec<{ v: number }>("SELECT v FROM releases").toArray()) {
      try {
        const answer = await this.team().reserveShareBytes(m.id, v, 0);
        if (isPortError(answer)) throw new Error(answer.message);
        this.sql.exec("DELETE FROM releases WHERE v = ?", v);
      } catch {
        await this.schedule("release", Date.now() + 60_000);
        return;
      }
    }
  }

  private stagedBoard(v: number, n: number): BoardRow | null {
    if (!this.live() || !this.sql.exec("SELECT 1 FROM versions WHERE v = ? AND state = 'staged'", v).toArray().length) return null;
    return this.sql.exec<BoardRow>("SELECT * FROM boards WHERE v = ? AND n = ?", v, n).toArray()[0] ?? null;
  }

  async putBoard(v: number, n: number, png: ReadableStream<Uint8Array> | ArrayBuffer): Promise<Port<{ n: number }>> {
    const board = int(v, 1, 2 ** 31) && int(n, 0, 999) ? this.stagedBoard(v, n) : null;
    if (!board) { await cancel(png); return fail("not_found", 404, "No such staged board"); }
    if (board.attempts >= 2) { await cancel(png); return fail("quota", 429, "This board had two attempts; stage a new version"); }
    this.sql.exec("UPDATE boards SET attempts = attempts + 1 WHERE v = ? AND n = ?", v, n);
    const bytes = await readAtMost(png, board.bytes);
    if (!bytes || bytes.byteLength !== board.bytes) return fail("invalid", 400, "The picture's length is not the manifest's");
    const problem = checkPng(bytes, board, this.caps().pngSide);
    if (problem) return fail("invalid", 400, problem);
    if (await sha256Hex(bytes) !== board.sha256) return fail("invalid", 400, "The picture's sha256 is not the manifest's");
    if (!this.stagedBoard(v, n)) return fail("not_found", 404, "No such staged board");
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM png WHERE v = ? AND n = ?", v, n);
      for (let part = 0; part * PART < bytes.byteLength; part++)
        this.sql.exec("INSERT INTO png (v, n, part, bytes) VALUES (?, ?, ?, ?)", v, n, part, bytes.subarray(part * PART, (part + 1) * PART));
      this.sql.exec("UPDATE boards SET done = 1 WHERE v = ? AND n = ?", v, n);
    });
    return { n };
  }

  async putLayers(v: number, boards: { n: number; boxes: LayerBox[] }[], map: PrivateLayer[]): Promise<Port<{ v: number }>> {
    const caps = this.caps();
    if (!int(v, 1, 2 ** 31) || !this.live() || !this.sql.exec("SELECT 1 FROM versions WHERE v = ? AND state = 'staged'", v).toArray().length)
      return fail("not_found", 404, "No such staged version");
    if (!Array.isArray(boards) || !Array.isArray(map)) return fail("invalid", 400, "boards and map are lists");
    const staged = new Set(this.sql.exec<{ n: number }>("SELECT n FROM boards WHERE v = ?", v).toArray().map(r => r.n));
    const boardOf = new Map<string, number>();
    const rows: { n: number; json: string }[] = [];
    for (const entry of boards) {
      if (!entry || !staged.has(entry.n) || rows.some(r => r.n === entry.n) || !Array.isArray(entry.boxes)) return fail("invalid", 400, "Layers name a board that is not staged");
      if (entry.boxes.length > caps.layerBoxesPerBoard) return fail("quota", 413, "Too many layer boxes on one board");
      const boxes: LayerBox[] = [];
      for (const b of entry.boxes) {
        if (!b || typeof b.l !== "string" || !LAYER_ID.test(b.l) || boardOf.has(b.l)) return fail("invalid", 400, "Layer ids are l1..lN, once each");
        if (![b.x, b.y, b.w, b.h].every(x => finite(x) && x >= 0 && x <= 1) || b.x + b.w > 1 + 1e-6 || b.y + b.h > 1 + 1e-6 || !Number.isSafeInteger(b.z))
          return fail("invalid", 400, "A layer box is not inside its board");
        boardOf.set(b.l, entry.n);
        boxes.push({ l: b.l, x: b.x, y: b.y, w: b.w, h: b.h, z: b.z });
      }
      const json = JSON.stringify(boxes);
      if (json.length > caps.layersJsonBytes) return fail("quota", 413, "One board's layer boxes are too large");
      rows.push({ n: entry.n, json });
    }
    const mapped = new Set<string>();
    for (const p of map) {
      if (!p || !boardOf.has(p.l) || mapped.has(p.l) || !text(p.page, 200) || !text(p.board, 200) || !text(p.node, 200))
        return fail("invalid", 400, "Each map entry names one box and its page, board and layer");
      mapped.add(p.l);
    }
    if (mapped.size !== boardOf.size) return fail("invalid", 400, "Every layer box needs a map entry");
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM layers WHERE v = ?", v);
      this.sql.exec("DELETE FROM private_map WHERE v = ?", v);
      for (const r of rows) this.sql.exec("INSERT INTO layers (v, n, json) VALUES (?, ?, ?)", v, r.n, r.json);
      for (const p of map) this.sql.exec("INSERT INTO private_map (v, l, n, page, board, node) VALUES (?, ?, ?, ?, ?, ?)", v, p.l, boardOf.get(p.l)!, p.page, p.board, p.node);
    });
    return { v };
  }

  async commit(v: number, expect: number | null): Promise<Port<ShareInfo>> {
    if (expect !== null && !int(expect, 1, 2 ** 31)) return fail("invalid", 400, "expect is a version or null");
    const answer = this.ctx.storage.transactionSync((): Port<Meta> => {
      const m = this.live();
      if (!m) return gone();
      if (m.live_version !== expect) return fail("stale", 409, "The live version changed; read it again");
      if (!int(v, 1, 2 ** 31) || !this.sql.exec("SELECT 1 FROM versions WHERE v = ? AND state = 'staged'", v).toArray().length)
        return fail("not_found", 404, "No such staged version");
      const missing = this.sql.exec<{ n: number }>("SELECT n FROM boards WHERE v = ? AND done = 0", v).toArray()[0];
      if (missing) return fail("conflict", 409, `Board ${missing.n} has no picture yet`);
      if (m.live_version !== null) this.dropVersion(m.live_version);
      this.sql.exec("UPDATE versions SET state = 'live' WHERE v = ?", v);
      this.sql.exec("UPDATE meta SET live_version = ?, updated = ?", v, Date.now());
      return this.meta()!;
    });
    if (isPortError(answer)) return answer;
    await this.releaseBytes();
    return this.shareInfo(answer);
  }

  async liveBoards(): Promise<{ version: number | null; count: number; boards: { n: number; page: string; board: string }[] }> {
    const m = this.live();
    if (!m || m.live_version === null) return { version: null, count: 0, boards: [] };
    const v = m.live_version;
    const count = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM boards WHERE v = ?", v).one().c;
    const boards = this.sql.exec<{ n: number; page: string; board: string }>(
      "SELECT n, MIN(page) AS page, MIN(board) AS board FROM private_map WHERE v = ? GROUP BY n ORDER BY n", v).toArray();
    return { version: v, count, boards: boards.map(b => ({ n: b.n, page: b.page, board: b.board })) };
  }

  // ---------- stop sharing (v5.1 #2) ----------

  private tombstone(): { at: number; gen: number } | null { return !this.ready ? null : this.sql.exec<{ at: number; gen: number }>("SELECT at, gen FROM tomb").toArray()[0] ?? null; }

  async revocation(): Promise<ShareRevocation> {
    const tomb = this.tombstone();
    if (tomb) return { state: "revoked", at: iso(tomb.at)!, gen: tomb.gen };
    if (!this.ready) return { state: "live" };
    const r = this.sql.exec<Revoking>("SELECT * FROM revocation").toArray()[0];
    if (!r) return { state: "live" };
    return { state: "revoking", since: iso(r.since)!, gen: r.gen, steps: { share: true, room: !!r.room, team: !!r.team }, attempts: r.attempts, nextAt: iso(r.next_at)! };
  }

  async revoke(): Promise<ShareRevocation> {
    if (this.tombstone()) return this.revocation();
    const m = this.meta();
    if (!m) return { state: "live" };
    if (m.revoked === null) {
      const now = Date.now();
      this.ctx.storage.transactionSync(() => {
        this.sql.exec("UPDATE meta SET revoked = ?", now);
        this.sql.exec("INSERT OR IGNORE INTO revocation (k, since, gen, room, team, attempts, next_at) VALUES (1, ?, ?, 0, 0, 0, ?)", now, m.gen, now);
      });
    }
    await this.advanceRevocation();
    return this.revocation();
  }

  /** Runs the steps left after `revoked` is persisted; answers true once the share is gone for good. */
  private async advanceRevocation(): Promise<boolean> {
    const m = this.meta(), r = this.sql.exec<Revoking>("SELECT * FROM revocation").toArray()[0];
    if (!m || !r) return !!this.tombstone();
    if (!r.room) {
      try { await this.room(m.file).disableShare(m.id, r.gen); this.sql.exec("UPDATE revocation SET room = 1"); }
      catch { /* retried by alarm */ }
    }
    const room = this.sql.exec<{ room: number }>("SELECT room FROM revocation").one().room;
    if (room && !r.team) {
      try {
        const team = this.team();
        for (const { v } of this.sql.exec<{ v: number }>("SELECT v FROM versions UNION SELECT v FROM releases").toArray()) {
          const answer = await team.reserveShareBytes(m.id, v, 0);
          if (isPortError(answer)) throw new Error(answer.message);
        }
        await team.removeShare(m.id);
        this.sql.exec("UPDATE revocation SET team = 1");
      } catch { /* retried by alarm */ }
    }
    const now = this.sql.exec<Revoking>("SELECT * FROM revocation").one();
    if (now.room && now.team) {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
      this.migrate();
      this.sql.exec("INSERT INTO tomb (k, at, gen) VALUES (1, ?, ?)", Date.now(), now.gen);
      return true;
    }
    const attempts = now.attempts + 1;
    const next = Date.now() + Math.min(HOUR, 30_000 * 2 ** Math.min(attempts - 1, 7));
    this.sql.exec("UPDATE revocation SET attempts = ?, next_at = ?", attempts, next);
    await this.schedule("revoke", next);
    return false;
  }

  // ---------- public side ----------

  /** Public requests per UTC day, leased from the Team in blocks. False once the day's budget is spent. */
  private async takePublic(): Promise<boolean> {
    const caps = this.caps(), day = utcDay(Date.now());
    for (let tries = 0; tries < 2; tries++) {
      if (this.count(day, "used") + this.hits < this.count(day, "lease")) {
        if (++this.hits >= FLUSH_EVERY) this.flushHits();
        return true;
      }
      this.flushHits();
      let granted = 0;
      try { granted = (await this.team().leasePublic(day, caps.publicLeaseBlock)).granted; } catch { granted = 0; }
      if (granted <= 0) return false;
      this.bump(day, "lease", granted);
    }
    return false;
  }

  private flushHits() {
    if (this.hits) this.bump(utcDay(Date.now()), "used", this.hits);
    this.hits = 0;
    this.sql.exec("DELETE FROM counters WHERE day < ?", utcDay(Date.now() - 2 * DAY));
  }

  private async check(cookie: string | null, count: boolean): Promise<ShareAccess> {
    const m = this.live(), now = Date.now();
    if (!m || m.mode === "private" || m.live_version === null || (m.expires_at !== null && m.expires_at <= now)) return { ok: false, reason: "not_found" };
    if (m.mode === "password" && !this.password()) return { ok: false, reason: "not_found" };
    if (count && !await this.takePublic()) return { ok: false, reason: "busy" };
    const fresh = this.live();
    if (!fresh || fresh.gen !== m.gen || fresh.live_version === null) return { ok: false, reason: "not_found" };
    if (m.mode === "password" && !await checkCookie(this.env.COOKIE_KEY, m.id, m.gen, cookie, now)) return { ok: false, reason: "password", gen: m.gen };
    return { ok: true, file: m.file, gen: m.gen, version: fresh.live_version, comments: !!m.comments_on };
  }

  async access(cookie: string | null): Promise<ShareAccess> { return this.check(cookie, true); }

  async data(cookie: string | null): Promise<ShareData | null> {
    const a = await this.check(cookie, true);
    if (!a.ok) return null;
    const m = this.live()!;
    const boards = this.sql.exec<BoardRow>("SELECT * FROM boards WHERE v = ? ORDER BY n", a.version).toArray().map(b => ({
      n: b.n, pageLabel: b.page_label, w: b.w, h: b.h, logicalW: b.logical_w, logicalH: b.logical_h,
    }));
    const sitekey = a.comments ? this.env.TURNSTILE_SITEKEY : undefined;
    return {
      title: m.title, version: a.version, updatedAt: iso(m.updated), comments: a.comments, csrf: await csrfToken(this.env.COOKIE_KEY, m.id, a.gen, Date.now()),
      ...(sitekey ? { turnstile: sitekey } : {}), boards,
    };
  }

  async version(cookie: string | null): Promise<{ version: number; updatedAt: string | null } | null> {
    const a = await this.check(cookie, false);
    if (!a.ok) return null;
    return { version: a.version, updatedAt: iso(this.live()!.updated) };
  }

  async png(cookie: string | null, v: number, n: number): Promise<ReadableStream<Uint8Array> | null> {
    const a = await this.check(cookie, true);
    if (!a.ok || a.version !== v) return null;
    const parts = this.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM png WHERE v = ? AND n = ?", v, n).one().c;
    if (!parts) return null;
    let part = 0;
    const sql = this.sql;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        const row = part < parts ? sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM png WHERE v = ? AND n = ? AND part = ?", v, n, part).toArray()[0] : undefined;
        part++;
        if (row) controller.enqueue(new Uint8Array(row.bytes));
        else controller.close();
      },
    });
  }

  async layers(cookie: string | null, v: number, n: number): Promise<LayerBox[] | null> {
    const a = await this.check(cookie, true);
    if (!a.ok || a.version !== v) return null;
    if (!this.sql.exec("SELECT 1 FROM boards WHERE v = ? AND n = ?", v, n).toArray().length) return null;
    const row = this.sql.exec<{ json: string }>("SELECT json FROM layers WHERE v = ? AND n = ?", v, n).toArray()[0];
    return row ? JSON.parse(row.json) as LayerBox[] : [];
  }

  async unlock(password: string): Promise<{ ok: true; cookie: string; maxAge: number } | { ok: false; reason: "wrong" | "limited" | "not_found" }> {
    const m = this.live(), now = Date.now();
    const stored = this.password();
    if (!m || m.mode !== "password" || !stored || m.live_version === null || (m.expires_at !== null && m.expires_at <= now)) return { ok: false, reason: "not_found" };
    // Counted before any hashing, so a flood of guesses costs no PBKDF2 past the hourly cap.
    const hour = Math.floor(now / HOUR);
    const tries = this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM unlock_attempts WHERE hour < ?", hour);
      return this.sql.exec<{ n: number }>(`INSERT INTO unlock_attempts (hour, n) VALUES (?, 1)
        ON CONFLICT (hour) DO UPDATE SET n = n + 1 RETURNING n`, hour).one().n;
    });
    if (tries > this.caps().unlockPerShareHour) return { ok: false, reason: "limited" };
    if (!text(password, PASSWORD_MAX_CHARS)) return { ok: false, reason: "wrong" };
    if (!await verifyPassword(password, this.env.PEPPER, stored)) return { ok: false, reason: "wrong" };
    // The cookie carries the generation the password was checked against: a change during the check bumped it, and
    // the old password then gets nothing.
    const after = this.live(), still = this.password();
    if (!after || after.mode !== "password" || after.gen !== m.gen || still?.verifier !== stored.verifier || still?.salt !== stored.salt)
      return { ok: false, reason: "not_found" };
    const cookie = await makeCookie(this.env.COOKIE_KEY, m.id, m.gen, now);
    return { ok: true, cookie: cookie.value, maxAge: cookie.maxAge };
  }

  /** How many unlock attempts this hour has counted. */
  async unlockAttempts(): Promise<number> {
    if (!this.ready) return 0;
    return this.sql.exec<{ n: number }>("SELECT n FROM unlock_attempts WHERE hour = ?", Math.floor(Date.now() / HOUR)).toArray()[0]?.n ?? 0;
  }

  /** Today's guest threads and the share's total, for tests and the owner's popover. */
  async guestCounts(): Promise<{ today: number; total: number }> {
    return { today: this.count(utcDay(Date.now()), "threads"), total: this.meta()?.guest_threads ?? 0 };
  }

  async guestComment(cookie: string | null, req: GuestCommentRequest, ip: string | null): Promise<Port<GuestReceipt>> {
    if (!req || typeof req !== "object") return fail("invalid", 400, "Comment is not an object");
    const a = await this.check(cookie, false);
    if (!a.ok) return gone();
    if (!a.comments) return fail("forbidden", 403, "Comments are off for this link");
    if (!isGuestNonce(req.nonce)) return fail("invalid", 400, "nonce is malformed");
    const name = cleanGuestName(req.name), body = cleanGuestBody(req.body);
    if (!name) return fail("invalid", 400, "Your name is 1 to 60 characters");
    if (!body) return fail("invalid", 400, "A comment is 1 to 2,000 characters");
    if (!int(req.n, 0, 999) || typeof req.layer !== "string" || !LAYER_ID.test(req.layer) || !finite(req.fx) || !finite(req.fy) ||
      req.fx < 0 || req.fx > 1 || req.fy < 0 || req.fy > 1 || !int(req.version, 1, 2 ** 31)) return fail("invalid", 400, "The comment's place is not valid");
    if (req.version !== a.version) return fail("stale", 409, "This link was updated; reload to comment");
    const m = this.live()!;
    const prior = this.sql.exec<{ receipt: string | null }>("SELECT receipt FROM nonces WHERE nonce = ?", req.nonce).toArray()[0];
    if (prior?.receipt) return JSON.parse(prior.receipt) as GuestReceipt;
    if (prior) return fail("conflict", 409, "This comment is still being sent");
    const caps = this.caps(), day = utcDay(Date.now());
    if (m.guest_threads >= caps.guestThreadsPerShare) return fail("quota", 429, "This link takes no more comments");
    if (this.count(day, "threads") >= caps.guestThreadsPerShareDay) return fail("busy", 429, "This link is busy until 00:00 UTC");
    // Turnstile was checked by the Worker before the rate limit (public.ts).
    const key = guestLookupKey({ share: m.id, version: a.version, n: req.n, layer: req.layer });
    const spot = key && this.sql.exec<{ page: string; board: string; node: string }>(
      "SELECT page, board, node FROM private_map WHERE v = ? AND n = ? AND l = ?", a.version, req.n, req.layer).toArray()[0];
    if (!spot) return fail("invalid", 400, "No such layer on this board");
    // Reserve the nonce and the caps before the Room call, so a parallel duplicate or a flood cannot pass them.
    // The caps are checked again here: other comments may have taken the last slots meanwhile.
    const reserved = this.ctx.storage.transactionSync((): Port<true> => {
      if (this.sql.exec("SELECT 1 FROM nonces WHERE nonce = ?", req.nonce).toArray().length) return fail("conflict", 409, "This comment is still being sent");
      const now = this.live();
      if (!now || now.gen !== a.gen || now.live_version !== a.version || !now.comments_on) return gone();
      if (now.guest_threads >= caps.guestThreadsPerShare) return fail("quota", 429, "This link takes no more comments");
      if (this.count(day, "threads") >= caps.guestThreadsPerShareDay) return fail("busy", 429, "This link is busy until 00:00 UTC");
      this.sql.exec("INSERT INTO nonces (nonce, receipt, at) VALUES (?, NULL, ?)", req.nonce, Date.now());
      this.bump(day, "threads", 1);
      this.sql.exec("UPDATE meta SET guest_threads = guest_threads + 1");
      return true;
    });
    if (reserved !== true) return reserved;
    const undo = () => this.ctx.storage.transactionSync(() => {
      this.sql.exec("DELETE FROM nonces WHERE nonce = ? AND receipt IS NULL", req.nonce);
      this.bump(day, "threads", -1);
      if (this.meta()) this.sql.exec("UPDATE meta SET guest_threads = guest_threads - 1");
    });
    let answer;
    try {
      answer = await this.room(m.file).guestComment(a.gen, {
        shareId: m.id, nonce: req.nonce, name, body, anchor: { page: spot.page, board: spot.board, nodeId: spot.node, x: req.fx, y: req.fy },
      });
    } catch {
      undo();
      return fail("server", 503, "Could not send the comment; try again");
    }
    if (isPortError(answer)) {
      undo();
      return answer.status === 404 || answer.error === "gone" ? gone() : answer;
    }
    const receipt = publicReceipt(answer.receipt, req, new Date().toISOString());
    this.sql.exec("UPDATE nonces SET receipt = ? WHERE nonce = ?", JSON.stringify(receipt), req.nonce);
    return receipt;
  }

  async guestMove(cookie: string | null, req: GuestMoveRequest): Promise<Port<GuestReceipt>> {
    if (!req || typeof req !== "object") return fail("invalid", 400, "Move is not an object");
    const a = await this.check(cookie, false);
    if (!a.ok) return gone();
    if (!a.comments) return fail("forbidden", 403, "Comments are off for this link");
    if (!isGuestNonce(req.nonce)) return fail("invalid", 400, "nonce is malformed");
    if (!int(req.n, 0, 999) || typeof req.layer !== "string" || !LAYER_ID.test(req.layer) || !finite(req.fx) || !finite(req.fy) ||
      req.fx < 0 || req.fx > 1 || req.fy < 0 || req.fy > 1 || !int(req.version, 1, 2 ** 31)) return fail("invalid", 400, "The comment's place is not valid");
    // Only a comment this share took from this nonce: the nonce never left the guest's tab.
    const prior = this.sql.exec<{ receipt: string | null }>("SELECT receipt FROM nonces WHERE nonce = ?", req.nonce).toArray()[0];
    if (!prior?.receipt) return fail("not_found", 404, "No such comment");
    if (req.version !== a.version) return fail("stale", 409, "This link was updated; reload to move it");
    const spot = this.sql.exec<{ page: string; board: string; node: string }>(
      "SELECT page, board, node FROM private_map WHERE v = ? AND n = ? AND l = ?", a.version, req.n, req.layer).toArray()[0];
    if (!spot) return fail("invalid", 400, "No such layer on this board");
    const m = this.live()!;
    let answer;
    try {
      answer = await this.room(m.file).guestMove(a.gen, { shareId: m.id, nonce: req.nonce, anchor: { page: spot.page, board: spot.board, nodeId: spot.node, x: req.fx, y: req.fy } });
    } catch {
      return fail("server", 503, "Could not move the comment; try again");
    }
    if (isPortError(answer)) return answer.status === 404 ? fail("not_found", 404, "No such comment") : answer;
    const old = JSON.parse(prior.receipt) as GuestReceipt;
    const receipt: GuestReceipt = { ...old, version: req.version, n: req.n, layer: req.layer, fx: req.fx, fy: req.fy };
    this.sql.exec("UPDATE nonces SET receipt = ? WHERE nonce = ?", JSON.stringify(receipt), req.nonce);
    return receipt;
  }

  async guestPins(cookie: string | null, req: GuestPinsRequest): Promise<Port<PublicPin[]>> {
    if (!req || typeof req !== "object" || !Array.isArray(req.nonces) || req.nonces.length > GUEST_PINS_MAX) return fail("invalid", 400, "nonces is not a list");
    const a = await this.check(cookie, false);
    if (!a.ok) return gone();
    const mine = req.nonces.filter((n): n is string => isGuestNonce(n) &&
      !!this.sql.exec<{ receipt: string | null }>("SELECT receipt FROM nonces WHERE nonce = ?", n).toArray()[0]?.receipt);
    if (!mine.length) return [];
    const m = this.live()!;
    let pins;
    try { pins = await this.room(m.file).guestPins(a.gen, m.id, mine); }
    catch { return fail("server", 503, "Could not read the comments; try again"); }
    if (isPortError(pins)) return pins.status === 404 ? gone() : pins;
    const out: PublicPin[] = [];
    for (const p of pins) {
      if ("gone" in p) continue;
      const x = p.anchor;
      const hit = !p.resolved && x.nodeId && x.board && x.x >= 0 && x.x <= 1 && x.y >= 0 && x.y <= 1
        ? this.sql.exec<{ n: number; l: string }>("SELECT n, l FROM private_map WHERE v = ? AND node = ? AND board = ? ORDER BY n LIMIT 1", a.version, x.nodeId, x.board).toArray()[0]
        : undefined;
      out.push(hit ? { nonce: p.nonce, n: hit.n, layer: hit.l, fx: x.x, fy: x.y, version: a.version } : { nonce: p.nonce, hidden: true });
    }
    return out;
  }
}

async function cancel(body: ReadableStream<Uint8Array> | ArrayBuffer) {
  if (body instanceof ReadableStream) await body.cancel().catch(() => {});
}

/** The body, or null when it is longer than `max` bytes. */
async function readAtMost(body: ReadableStream<Uint8Array> | ArrayBuffer, max: number): Promise<Uint8Array | null> {
  if (!(body instanceof ReadableStream)) return body.byteLength <= max ? new Uint8Array(body) : null;
  const out = new Uint8Array(max);
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) { await reader.cancel().catch(() => {}); return null; }
    out.set(value, size);
    size += value.byteLength;
  }
  return out.subarray(0, size);
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Null when the bytes start with a PNG signature and an IHDR of the manifest's size, at most `side` px. */
function checkPng(bytes: Uint8Array, board: BoardRow, side: number): string | null {
  if (bytes.byteLength < 33 || SIGNATURE.some((b, i) => bytes[i] !== b)) return "Not a PNG";
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== 13 || String.fromCharCode(...bytes.subarray(12, 16)) !== "IHDR") return "The PNG has no IHDR";
  const w = view.getUint32(16), h = view.getUint32(20);
  if (w < 1 || h < 1 || w > side || h > side) return `The PNG is larger than ${side} px`;
  if (w !== board.w || h !== board.h) return "The PNG's size is not the manifest's";
  return null;
}
