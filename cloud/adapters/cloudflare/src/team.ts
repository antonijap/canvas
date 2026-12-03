// The Team object ("team"): the Cloud's people, devices and invites (port of cloud/adapters/mac/host.ts:143-330), its
// file registry (mac/files.ts:184), its storage ledger and grants, the share index, the daily public budget and the
// install lock. Tokens and codes are kept as SHA-256 hashes and compared in constant time. A person's `gen` goes up
// whenever their access narrows; Rooms compare it, and a removal or demotion is pushed to every Room by alarm until
// each one has heard it.

import { DurableObject } from "cloudflare:workers";
import type { Role } from "../../../protocol.ts";
import type { CfPerson, CloudLimits } from "../../../protocol-share.ts";
import type { SqlStore } from "../../../core/sql.ts";
import { TeamStore } from "../../../core/team-store.ts";
import { StorageLedger } from "../../../core/files/uploads.ts";
import { Alarms, ALARM_BATCH } from "./alarms.ts";
import { cleanLabel, deviceName, newSecret, parseSecret, sameHash, sha256Hex } from "./auth.ts";
import { limitsFor } from "./limits.ts";
import type { Me, Port, PortError, TeamPort } from "./ports.ts";
import type { Env } from "./env.ts";

export const INVITE_MS = 48 * 3600_000;
const ROLES: Role[] = ["owner", "editor", "commenter", "viewer"];
const OWNER_DEVICE = "This Mac (owner)";
/** Grants a Room has not confirmed after this long are checked against the Room. */
const GRANT_RECONCILE_MS = 6 * 3600_000;

const refuse = (status: number, error: PortError["error"], message: string): PortError => ({ status, error, message });

/** A file as the registry keeps it (mac/files.ts:184). */
export interface FileRow extends Record<string, string | number | null> {
  id: string; name: string; state: string; created_by: string; created_at: string; updated_at: string;
}
/** A device's access now, for a Room's cache. */
export interface DeviceAccess { person: string; role: Role; gen: number; name: string }

export class Team extends DurableObject<Env> implements TeamPort {
  private readonly db: SqlStore;
  private readonly docs: TeamStore;
  private readonly ledger: StorageLedger;
  private readonly alarms: Alarms;
  private readonly caps: CloudLimits;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.db = ctx.storage as unknown as SqlStore;
    this.caps = limitsFor(env);
    this.db.sql.exec(`CREATE TABLE IF NOT EXISTS persons (id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE COLLATE NOCASE, role TEXT NOT NULL, gen INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, name TEXT NOT NULL, hash TEXT NOT NULL, joined_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS devices_person ON devices(person_id);
      CREATE TABLE IF NOT EXISTS invites (id TEXT PRIMARY KEY, person_id TEXT NOT NULL, hash TEXT NOT NULL, expires_at INTEGER NOT NULL, used_device TEXT);
      CREATE TABLE IF NOT EXISTS bootstrap (id INTEGER PRIMARY KEY CHECK (id = 1), hash TEXT NOT NULL, gen INTEGER NOT NULL, device TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, name TEXT NOT NULL, state TEXT NOT NULL, created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS grant_meta (key TEXT PRIMARY KEY, file TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS shares (id TEXT PRIMARY KEY, file TEXT NOT NULL, by_id TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS shares_file ON shares(file);
      CREATE TABLE IF NOT EXISTS share_bytes (id TEXT NOT NULL, version INTEGER NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY (id, version));
      CREATE TABLE IF NOT EXISTS public_budget (day TEXT PRIMARY KEY, used INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS pushes (person TEXT PRIMARY KEY, gen INTEGER NOT NULL, cursor TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS install (id INTEGER PRIMARY KEY CHECK (id = 1), locked_at TEXT)`);
    this.docs = new TeamStore(this.db, () => []);
    this.ledger = new StorageLedger(this.db, this.caps.storageBytes);
    this.alarms = new Alarms(this.db, ctx.storage);
  }

  private now(): number { return Date.now(); }
  private iso(ms = this.now()): string { return new Date(ms).toISOString(); }
  private hostId(): string { return this.env.INSTALL_ID; }

  // ---------- people ----------

  private person(id: string) {
    return this.db.sql.exec<{ id: string; label: string; role: string; gen: number }>("SELECT id, label, role, gen FROM persons WHERE id = ?", id).toArray()[0];
  }
  private me(personId: string, device: string): Me | null {
    const p = this.person(personId);
    return p ? { id: p.id, device, name: p.label, email: p.label, role: p.role as Role, gen: p.gen } : null;
  }
  private ownerId(): string | null {
    return this.db.sql.exec<{ id: string }>("SELECT id FROM persons WHERE role = 'owner' ORDER BY created_at LIMIT 1").toArray()[0]?.id ?? null;
  }
  private ensureOwner(): string {
    const have = this.ownerId();
    if (have) return have;
    const id = crypto.randomUUID();
    let label = "Owner";
    for (let n = 2; this.db.sql.exec("SELECT 1 FROM persons WHERE label = ?", label).toArray().length; n++) label = `Owner ${n}`;
    this.db.sql.exec("INSERT INTO persons (id, label, role, gen, created_at) VALUES (?, ?, 'owner', 1, ?)", id, label, this.iso());
    return id;
  }

  async bootstrap(ownerToken: string, device: { name: string }, reset: { gen: number; hash: string } | null): Promise<Port<Me & { hostId: string }>> {
    const t = parseSecret("ccd", ownerToken);
    const denied = refuse(401, "unauthenticated", "A valid device token is required");
    if (!t) return denied;
    const hash = await sha256Hex(ownerToken);
    const row = this.db.sql.exec<{ hash: string; gen: number; device: string }>("SELECT hash, gen, device FROM bootstrap WHERE id = 1").toArray()[0];
    const name = deviceName(device) === "A Mac" ? OWNER_DEVICE : deviceName(device);
    // Repair: a higher generation's token replaces every owner device for good.
    if (reset && Number.isSafeInteger(reset.gen) && reset.gen > (row?.gen ?? 0) && await sameHash(reset.hash, ownerToken)) {
      const me = this.db.transactionSync(() => {
        const owner = this.ensureOwner();
        this.db.sql.exec("DELETE FROM devices WHERE person_id = ?", owner);
        this.db.sql.exec("DELETE FROM devices WHERE id = ?", t.id);
        this.db.sql.exec("INSERT INTO devices (id, person_id, name, hash, joined_at) VALUES (?, ?, ?, ?, ?)", t.id, owner, name, hash, this.iso());
        this.db.sql.exec("INSERT INTO bootstrap (id, hash, gen, device) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET hash = excluded.hash, gen = excluded.gen, device = excluded.device", hash, reset.gen, t.id);
        const gen = this.db.sql.exec<{ gen: number }>("UPDATE persons SET gen = gen + 1 WHERE id = ? RETURNING gen", owner).one().gen;
        this.db.sql.exec("INSERT INTO pushes (person, gen) VALUES (?, ?) ON CONFLICT(person) DO UPDATE SET gen = excluded.gen, cursor = ''", owner, gen);
        return this.me(owner, t.id)!;
      });
      await this.alarms.schedule("revoke-push", this.now());
      return { ...me, hostId: this.hostId() };
    }
    if (row) {
      // The same token again after a lost answer: the same device. Anything else is refused.
      if (!(await sameHash(row.hash, ownerToken)) || row.device !== t.id) return denied;
      const d = this.db.sql.exec<{ person_id: string }>("SELECT person_id FROM devices WHERE id = ?", t.id).toArray()[0];
      const me = d && this.me(d.person_id, t.id);
      return me ? { ...me, hostId: this.hostId() } : denied;
    }
    if (!(await sameHash(this.env.OWNER_BOOTSTRAP_HASH, ownerToken))) return denied;
    const me = this.db.transactionSync(() => {
      const owner = this.ensureOwner();
      this.db.sql.exec("DELETE FROM devices WHERE id = ?", t.id);
      this.db.sql.exec("INSERT INTO devices (id, person_id, name, hash, joined_at) VALUES (?, ?, ?, ?, ?)", t.id, owner, name, hash, this.iso());
      this.db.sql.exec("INSERT INTO bootstrap (id, hash, gen, device) VALUES (1, ?, 0, ?)", hash, t.id);
      return this.me(owner, t.id)!;
    });
    return { ...me, hostId: this.hostId() };
  }

  async identify(token: string): Promise<Me | null> {
    const t = parseSecret("ccd", token);
    // The same work for a malformed token as for a wrong one.
    const row = t ? this.db.sql.exec<{ hash: string; person_id: string }>("SELECT hash, person_id FROM devices WHERE id = ?", t.id).toArray()[0] : undefined;
    const ok = await sameHash(row?.hash, token);
    if (!t || !row || !ok || this.isLocked()) return null;
    return this.me(row.person_id, t.id);
  }

  async join(code: string, body: { token: string; device: { name: string } }): Promise<Port<Me & { hostId: string }>> {
    const denied = refuse(401, "unauthenticated", "That invite is not valid");
    const c = parseSecret("ccj", code);
    const row = c ? this.db.sql.exec<{ person_id: string; hash: string; expires_at: number; used_device: string | null }>(
      "SELECT person_id, hash, expires_at, used_device FROM invites WHERE id = ?", c.id).toArray()[0] : undefined;
    if (!(await sameHash(row?.hash, code)) || !c || !row || this.isLocked()) return denied;
    const b = body && typeof body === "object" ? body : ({} as typeof body);
    const d = parseSecret("ccd", b.token);
    if (!d) return refuse(400, "invalid", "The device token is missing");
    if (row.used_device !== null) {
      // Used once already: only the same device token again (a lost answer) gets the same answer.
      if (row.used_device !== d.id) return denied;
      const dev = this.db.sql.exec<{ hash: string; person_id: string }>("SELECT hash, person_id FROM devices WHERE id = ?", d.id).toArray()[0];
      const me = dev && (await sameHash(dev.hash, d.secret)) ? this.me(dev.person_id, d.id) : null;
      return me ? { ...me, hostId: this.hostId() } : denied;
    }
    if (row.expires_at <= this.now()) { this.db.sql.exec("DELETE FROM invites WHERE id = ?", c.id); return denied; }
    const hash = await sha256Hex(d.secret);
    const out = this.db.transactionSync((): Port<Me> => {
      const p = this.person(row.person_id);
      if (!p) return denied;
      // Claimed here, in the transaction that adds the device: a second join that read the invite unused before
      // either finished hashing sees it used now. The same device token again (a lost answer) gets the same answer.
      const now = this.db.sql.exec<{ used_device: string | null }>("SELECT used_device FROM invites WHERE id = ?", c.id).toArray()[0];
      if (!now) return denied;
      if (now.used_device !== null) {
        const dev = now.used_device === d.id ? this.db.sql.exec<{ hash: string; person_id: string }>("SELECT hash, person_id FROM devices WHERE id = ?", d.id).toArray()[0] : undefined;
        return dev && dev.hash === hash ? this.me(dev.person_id, d.id)! : denied;
      }
      if (this.db.sql.exec("SELECT 1 FROM devices WHERE id = ?", d.id).toArray().length) return refuse(409, "conflict", "Make a new device token");
      const count = this.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices WHERE person_id = ?", p.id).one().n;
      if (count >= this.caps.devicesPerPerson) return refuse(409, "quota", `A person can have at most ${this.caps.devicesPerPerson} devices`);
      this.db.sql.exec("INSERT INTO devices (id, person_id, name, hash, joined_at) VALUES (?, ?, ?, ?, ?)", d.id, p.id, deviceName(b.device), hash, this.iso());
      this.db.sql.exec("UPDATE invites SET used_device = ? WHERE id = ?", d.id, c.id);
      return this.me(p.id, d.id)!;
    });
    return "error" in out ? out : { ...out, hostId: this.hostId() };
  }

  async invite(label: string, role?: Exclude<Role, "owner">): Promise<Port<{ personId: string; code: string; expiresAt: string }>> {
    const clean = cleanLabel(label);
    if (!clean) return refuse(400, "invalid", "Type a name or an email for this person");
    if (role !== undefined && (!ROLES.includes(role) || (role as Role) === "owner")) return refuse(400, "invalid", "Choose editor, commenter or viewer");
    const code = newSecret("ccj");
    const id = parseSecret("ccj", code)!.id;
    const hash = await sha256Hex(code);
    const expires = this.now() + INVITE_MS;
    const out = this.db.transactionSync((): Port<{ personId: string; lowered: number | null }> => {
      const existing = this.db.sql.exec<{ id: string; role: string }>("SELECT id, role FROM persons WHERE label = ?", clean).toArray()[0];
      if (existing?.role === "owner") return refuse(409, "conflict", "That is the owner");
      if (!existing && this.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM persons").one().n >= this.caps.people)
        return refuse(409, "quota", `This Cloud has room for ${this.caps.people} people`);
      const pid = existing?.id ?? crypto.randomUUID();
      let lowered: number | null = null;
      if (!existing) this.db.sql.exec("INSERT INTO persons (id, label, role, gen, created_at) VALUES (?, ?, ?, 1, ?)", pid, clean, role ?? "editor", this.iso());
      else if (role && role !== existing.role) {
        lowered = this.db.sql.exec<{ gen: number }>("UPDATE persons SET role = ?, gen = gen + 1 WHERE id = ? RETURNING gen", role, pid).one().gen;
        this.db.sql.exec("INSERT INTO pushes (person, gen) VALUES (?, ?) ON CONFLICT(person) DO UPDATE SET gen = excluded.gen, cursor = ''", pid, lowered);
      }
      this.db.sql.exec("DELETE FROM invites WHERE person_id = ?", pid);
      this.db.sql.exec("INSERT INTO invites (id, person_id, hash, expires_at) VALUES (?, ?, ?, ?)", id, pid, hash, expires);
      return { personId: pid, lowered };
    });
    if ("error" in out) return out;
    if (out.lowered !== null) await this.alarms.schedule("revoke-push", this.now());
    await this.alarms.schedule("invite-expiry", expires + 1000);
    return { personId: out.personId, code, expiresAt: this.iso(expires) };
  }

  async people(): Promise<CfPerson[]> {
    const persons = this.db.sql.exec<{ id: string; label: string; role: string }>("SELECT id, label, role FROM persons ORDER BY role = 'owner' DESC, created_at").toArray();
    const devices = this.db.sql.exec<{ id: string; person_id: string; name: string; joined_at: string }>("SELECT id, person_id, name, joined_at FROM devices ORDER BY joined_at").toArray();
    const invites = this.db.sql.exec<{ person_id: string; expires_at: number }>("SELECT person_id, expires_at FROM invites WHERE expires_at > ? AND used_device IS NULL", this.now()).toArray();
    return persons.map(p => {
      const invite = invites.find(i => i.person_id === p.id);
      return {
        id: p.id, label: p.label, role: p.role as CfPerson["role"],
        devices: devices.filter(d => d.person_id === p.id).map(d => ({ id: d.id, name: d.name, joinedAt: d.joined_at })),
        ...(invite ? { invite: { expiresAt: this.iso(invite.expires_at) } } : {}),
      };
    });
  }
  /** GET /v1/members: people with a device. */
  async members(): Promise<{ id: string; name: string; role: Role }[]> {
    return (await this.people()).filter(p => p.devices.length).map(p => ({ id: p.id, name: p.label, role: p.role }));
  }

  async remove(personId: string): Promise<boolean> {
    const p = this.person(personId);
    if (!p || p.role === "owner") return false;
    this.db.transactionSync(() => {
      this.db.sql.exec("DELETE FROM devices WHERE person_id = ?", personId);
      this.db.sql.exec("DELETE FROM invites WHERE person_id = ?", personId);
      this.db.sql.exec("DELETE FROM persons WHERE id = ?", personId);
      this.db.sql.exec("INSERT INTO pushes (person, gen) VALUES (?, ?) ON CONFLICT(person) DO UPDATE SET gen = excluded.gen, cursor = ''", personId, p.gen + 1);
    });
    await this.alarms.schedule("revoke-push", this.now());
    return true;
  }

  async roleGen(personId: string): Promise<{ role: Role; gen: number } | null> {
    const p = this.person(personId);
    return p ? { role: p.role as Role, gen: p.gen } : null;
  }
  /** Each device's access now (null once removed), for a Room's 5 s cache. */
  async devices(ids: string[]): Promise<Record<string, DeviceAccess | null>> {
    const out: Record<string, DeviceAccess | null> = {};
    const locked = this.isLocked();
    for (const id of ids.slice(0, 256)) {
      const r = this.db.sql.exec<{ person_id: string; role: string; gen: number; label: string }>(
        "SELECT d.person_id, p.role, p.gen, p.label FROM devices d JOIN persons p ON p.id = d.person_id WHERE d.id = ?", id).toArray()[0];
      out[id] = r && !locked ? { person: r.person_id, role: r.role as Role, gen: r.gen, name: r.label } : null;
    }
    return out;
  }

  // ---------- documents (comments only, /v1/docs) ----------

  async registerDoc(doc: string, personId: string): Promise<boolean> { return this.docs.register(doc, personId); }
  async hasDoc(doc: string): Promise<boolean> { return this.docs.hasDoc(doc); }

  // ---------- files ----------

  async registerFile(file: string, me: Me, title: string): Promise<Port<{ file: string }>> {
    return this.db.transactionSync((): Port<{ file: string }> => {
      if (this.db.sql.exec("SELECT 1 FROM files WHERE id = ?", file).toArray().length || this.docs.hasDoc(file)) return refuse(409, "conflict", "File id is taken");
      const count = this.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM files WHERE state != 'trash'").one().n;
      if (count >= this.caps.files) return refuse(413, "quota", `This Cloud holds at most ${this.caps.files} files`);
      const now = this.iso();
      this.db.sql.exec("INSERT INTO files (id, name, state, created_by, created_at, updated_at) VALUES (?, ?, 'creating', ?, ?, ?)", file, title.slice(0, 200), me.id, now, now);
      return { file };
    });
  }
  /** A Room's own row, after it changed (the Room holds the truth; this copy is for listing and caps). */
  async fileUpsert(row: FileRow): Promise<void> {
    this.db.sql.exec(`INSERT INTO files (id, name, state, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, state = excluded.state, updated_at = excluded.updated_at`,
      row.id, row.name, row.state, row.created_by, row.created_at, row.updated_at);
  }
  /** A file that never became a room (its creation failed): gone from the registry. */
  async fileDrop(file: string): Promise<void> {
    this.db.sql.exec("DELETE FROM files WHERE id = ? AND state IN ('creating', 'importing')", file);
  }
  async fileRow(file: string): Promise<FileRow | null> {
    return this.db.sql.exec<FileRow>("SELECT * FROM files WHERE id = ?", file).toArray()[0] ?? null;
  }
  async fileList(query: string): Promise<FileRow[]> {
    const q = query.toLowerCase();
    return this.db.sql.exec<FileRow>("SELECT * FROM files WHERE state = 'live' ORDER BY updated_at DESC, id").toArray().filter(r => r.name.toLowerCase().includes(q));
  }
  async fileOwner(file: string): Promise<{ owner: string; creator: string } | null> {
    const row = await this.fileRow(file);
    return row ? { owner: this.ownerId() ?? "", creator: row.created_by } : null;
  }

  // ---------- storage ----------

  async grant(file: string, reservationId: string, bytes: number): Promise<Port<{ granted: number }>> {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) return refuse(400, "invalid", "bytes must be a positive whole number");
    const key = `${file}/${reservationId}`;
    const out = this.db.transactionSync((): Port<{ granted: number }> => {
      const had = this.db.sql.exec<{ bytes: number }>("SELECT bytes FROM storage_held WHERE key = ?", key).toArray()[0];
      if (had) return { granted: had.bytes };
      if (!this.ledger.reserve(key, bytes)) return refuse(413, "quota", "This Cloud's storage is full. Delete files to make room.");
      this.db.sql.exec("INSERT OR IGNORE INTO grant_meta (key, file, at) VALUES (?, ?, ?)", key, file, this.now());
      return { granted: bytes };
    });
    if (!("error" in out)) await this.alarms.schedule("grant-reconcile", this.now() + GRANT_RECONCILE_MS);
    return out;
  }
  async settle(file: string, reservationId: string, usedBytes: number): Promise<void> {
    const key = `${file}/${reservationId}`;
    this.db.transactionSync(() => {
      if (usedBytes > 0) this.db.sql.exec("UPDATE storage_held SET bytes = ? WHERE key = ?", usedBytes, key);
      else {
        this.ledger.release(key);
        this.db.sql.exec("DELETE FROM grant_meta WHERE key = ?", key);
      }
    });
  }
  /** Every grant of a file goes (the file was discarded or deleted for good). */
  async releaseFile(file: string): Promise<void> {
    this.db.transactionSync(() => {
      this.db.sql.exec("DELETE FROM storage_held WHERE key >= ? AND key < ?", file + "/", file + "/￿");
      this.db.sql.exec("DELETE FROM grant_meta WHERE file = ?", file);
    });
  }
  async storageHeld(): Promise<number> { return this.ledger.held(); }

  // ---------- shares ----------

  async addShare(share: { id: string; file: string; by: string }): Promise<Port<{ id: string }>> {
    return this.db.transactionSync((): Port<{ id: string }> => {
      if (this.db.sql.exec("SELECT 1 FROM shares WHERE id = ?", share.id).toArray().length) return { id: share.id };
      if (this.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM shares").one().n >= this.caps.liveShares)
        return refuse(413, "quota", `This Cloud has at most ${this.caps.liveShares} live links`);
      this.db.sql.exec("INSERT INTO shares (id, file, by_id, created_at) VALUES (?, ?, ?, ?)", share.id, share.file, share.by, this.iso());
      return { id: share.id };
    });
  }
  async removeShare(id: string): Promise<void> {
    this.db.transactionSync(() => {
      this.db.sql.exec("DELETE FROM shares WHERE id = ?", id);
      this.db.sql.exec("DELETE FROM share_bytes WHERE id = ?", id);
    });
  }
  async allShares(): Promise<{ id: string; file: string }[]> {
    return this.db.sql.exec<{ id: string; file: string }>("SELECT id, file FROM shares ORDER BY created_at").toArray();
  }
  async sharesFor(file: string): Promise<string[]> {
    return this.db.sql.exec<{ id: string }>("SELECT id FROM shares WHERE file = ? ORDER BY created_at", file).toArray().map(r => r.id);
  }
  async reserveShareBytes(id: string, version: number, bytes: number): Promise<Port<{ reserved: number }>> {
    return this.db.transactionSync((): Port<{ reserved: number }> => {
      if (!bytes) { this.db.sql.exec("DELETE FROM share_bytes WHERE id = ? AND version = ?", id, version); return { reserved: 0 }; }
      if (!Number.isSafeInteger(bytes) || bytes < 0) return refuse(400, "invalid", "bytes must be a whole number");
      const others = this.db.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM share_bytes WHERE NOT (id = ? AND version = ?)", id, version).one().n;
      if (others + bytes > this.caps.allSharesBytes) return refuse(413, "quota", "Shared pictures fill this Cloud's share space");
      this.db.sql.exec("INSERT INTO share_bytes (id, version, bytes) VALUES (?, ?, ?) ON CONFLICT(id, version) DO UPDATE SET bytes = excluded.bytes", id, version, bytes);
      return { reserved: bytes };
    });
  }
  async leasePublic(day: string, want: number): Promise<{ granted: number; day: string }> {
    if (this.isLocked()) return { granted: 0, day };
    const n = Math.max(0, Math.min(Math.floor(want) || 0, this.caps.publicLeaseBlock));
    return this.db.transactionSync(() => {
      this.db.sql.exec("DELETE FROM public_budget WHERE day < ?", day);
      const used = this.db.sql.exec<{ used: number }>("SELECT used FROM public_budget WHERE day = ?", day).toArray()[0]?.used ?? 0;
      const granted = Math.max(0, Math.min(n, this.caps.publicPerDay - used));
      this.db.sql.exec("INSERT INTO public_budget (day, used) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET used = used + excluded.used", day, granted);
      return { granted, day };
    });
  }

  // ---------- install ----------

  private isLocked(): boolean {
    return this.db.sql.exec<{ locked_at: string | null }>("SELECT locked_at FROM install WHERE id = 1").toArray()[0]?.locked_at != null;
  }
  async locked(): Promise<boolean> { return this.isLocked(); }
  async lock(): Promise<void> {
    this.db.sql.exec("INSERT INTO install (id, locked_at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET locked_at = excluded.locked_at", this.iso());
    // Public links stop at once: every share in the index is revoked (uninstall deletes the rest afterwards).
    const shares = this.db.sql.exec<{ id: string }>("SELECT id FROM shares").toArray().map(r => r.id);
    await Promise.allSettled(shares.map(id => this.env.SHARE.getByName(id).revoke()));
    const rooms = this.roomNames("", 10_000);
    await Promise.allSettled(rooms.map(name => this.env.ROOM.getByName(name).closeAll()));
  }
  async limits(): Promise<CloudLimits> { return this.caps; }

  /** Owner's numbers for GET /v1/usage. */
  async usage(): Promise<Record<string, unknown>> {
    const files = this.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM files WHERE state != 'trash'").one().n;
    const storageBytes = this.ledger.held();
    const full = storageBytes / this.caps.storageBytes;
    return {
      adapter: "cloudflare", plan: this.caps.plan, storageBytes, storageCap: this.caps.storageBytes, files, filesCap: this.caps.files,
      people: this.db.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM persons").one().n, estimated: true,
      tone: full >= 0.95 ? "red" : full >= 0.8 ? "amber" : "green", brake: full >= 1 ? "storage" : "none",
    };
  }

  // ---------- alarms ----------

  /** Room names after `after`: file rooms and comment rooms, in order. */
  private roomNames(after: string, limit: number): string[] {
    return this.db.sql.exec<{ name: string }>(
      "SELECT name FROM (SELECT id AS name FROM files UNION SELECT 'doc:' || doc AS name FROM documents) WHERE name > ? ORDER BY name LIMIT ?", after, limit).toArray().map(r => r.name);
  }

  async alarm(): Promise<void> {
    await this.alarms.run({
      // A removal or a lowered role reaches every Room; ALARM_BATCH Rooms a run, the cursor kept in SQL.
      "revoke-push": async () => {
        const push = this.db.sql.exec<{ person: string; gen: number; cursor: string }>("SELECT person, gen, cursor FROM pushes LIMIT 1").toArray()[0];
        if (!push) return;
        const names = this.roomNames(push.cursor, ALARM_BATCH);
        const results = await Promise.allSettled(names.map(name => this.env.ROOM.getByName(name).revoke(push.person, push.gen)));
        const failed = results.findIndex(r => r.status === "rejected");
        const done = failed === -1 ? names : names.slice(0, failed);
        if (done.length) this.db.sql.exec("UPDATE pushes SET cursor = ? WHERE person = ? AND gen = ?", done.at(-1)!, push.person, push.gen);
        if (failed === -1 && names.length < ALARM_BATCH) this.db.sql.exec("DELETE FROM pushes WHERE person = ? AND gen = ?", push.person, push.gen);
        const more = this.db.sql.exec("SELECT 1 FROM pushes LIMIT 1").toArray().length;
        if (more) await this.alarms.schedule("revoke-push", this.now() + (failed === -1 ? 0 : 30_000));
      },
      "invite-expiry": async () => {
        this.db.sql.exec("DELETE FROM invites WHERE expires_at <= ?", this.now());
        const next = this.db.sql.exec<{ at: number | null }>("SELECT MIN(expires_at) AS at FROM invites").one().at;
        if (next !== null) await this.alarms.schedule("invite-expiry", next + 1000);
      },
      // Grants a Room asked for but no longer holds (it crashed between asking and keeping them) go back.
      "grant-reconcile": async () => {
        const old = this.db.sql.exec<{ key: string; file: string }>("SELECT key, file FROM grant_meta WHERE at <= ? ORDER BY file LIMIT ?",
          this.now() - GRANT_RECONCILE_MS, ALARM_BATCH * 4).toArray();
        const byFile = new Map<string, string[]>();
        for (const r of old) byFile.set(r.file, [...(byFile.get(r.file) ?? []), r.key]);
        for (const [file, keys] of [...byFile].slice(0, ALARM_BATCH)) {
          const held = new Set(await this.env.ROOM.getByName(file).heldGrants(keys));
          this.db.transactionSync(() => {
            for (const key of keys) {
              if (held.has(key)) this.db.sql.exec("UPDATE grant_meta SET at = ? WHERE key = ?", this.now(), key);
              else { this.ledger.release(key); this.db.sql.exec("DELETE FROM grant_meta WHERE key = ?", key); }
            }
          });
        }
        if (this.db.sql.exec("SELECT 1 FROM grant_meta LIMIT 1").toArray().length) await this.alarms.schedule("grant-reconcile", this.now() + GRANT_RECONCILE_MS);
      },
    });
  }
}
