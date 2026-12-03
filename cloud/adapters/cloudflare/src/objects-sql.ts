// A file's objects (board JSON, version maps, manifests, blobs) in the Room's own SQLite: objects(key, part, bytes)
// in chunks under SQLite's 2 MB row cap, and objects_meta(key, size, sha256) once an object is whole. An object
// without a meta row is unfinished and never served. Upload parts live under uploads/<id>/<n> until completion moves
// their chunks under the blob key without copying them. Each chunk keeps its byte offset in the object (`at`): parts end
// on short chunks, so a range read finds its first chunk by offset, never by part number times the chunk size.

import type { SqlStore } from "../../../core/sql.ts";
import type { ObjectStore } from "../../../core/files/objects.ts";

/** Chunk size: below SQLite's row cap on Durable Objects (2 MB). */
export const CHUNK_BYTES = 1536 * 1024;

const FILE_KEY = /^files\/[0-9a-f-]{36}\/(boards\/[0-9a-f]{64}\.json\.gz|vers\/[0-9a-f]{64}\.json\.gz|blobs\/[0-9a-f]{64}|manifests\/[0-9]+\.json)$/;
const PART_KEY = /^uploads\/[A-Za-z0-9-]{8,64}\/\d{1,4}$/;
const checkKey = (key: string) => { if (!FILE_KEY.test(key) && !PART_KEY.test(key)) throw new Error("Invalid object key"); };
const buffer = (b: Uint8Array) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
const view = (v: unknown) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v instanceof Uint8Array ? v : new Uint8Array(0));

export class SqlObjects implements ObjectStore {
  private readonly store: SqlStore;
  constructor(store: SqlStore) {
    this.store = store;
    store.sql.exec(`CREATE TABLE IF NOT EXISTS objects (key TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY (key, part)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS objects_meta (key TEXT PRIMARY KEY, size INTEGER NOT NULL, sha256 TEXT) WITHOUT ROWID`);
    if (!store.sql.exec<{ name: string }>("PRAGMA table_info(objects)").toArray().some(c => c.name === "at")) {
      store.sql.exec("ALTER TABLE objects ADD COLUMN at INTEGER");
      store.sql.exec(`UPDATE objects SET at = (SELECT COALESCE(SUM(length(o.bytes)), 0) FROM objects o WHERE o.key = objects.key AND o.part < objects.part)`);
    }
  }
  size(key: string): number | null {
    return this.store.sql.exec<{ size: number }>("SELECT size FROM objects_meta WHERE key = ?", key).toArray()[0]?.size ?? null;
  }
  async putIfAbsent(key: string, bytes: Uint8Array): Promise<boolean> {
    checkKey(key);
    return this.store.transactionSync(() => {
      if (this.size(key) !== null) return false;
      this.store.sql.exec("DELETE FROM objects WHERE key = ?", key);
      for (let at = 0, part = 0; at < bytes.length || part === 0; at += CHUNK_BYTES, part++)
        this.store.sql.exec("INSERT INTO objects (key, part, at, bytes) VALUES (?, ?, ?, ?)", key, part, at, buffer(bytes.subarray(at, at + CHUNK_BYTES)));
      this.store.sql.exec("INSERT INTO objects_meta (key, size, sha256) VALUES (?, ?, ?)", key, bytes.length, /\/blobs\/([0-9a-f]{64})$/.exec(key)?.[1] ?? null);
      return true;
    });
  }
  async get(key: string): Promise<Uint8Array | null> {
    const size = this.size(key);
    if (size === null) return null;
    const out = new Uint8Array(size);
    let at = 0;
    for (let part = 0; at < size; part++) {
      const chunk = view(this.store.sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM objects WHERE key = ? AND part = ?", key, part).toArray()[0]?.bytes);
      if (!chunk.length) throw new Error("An object is missing a chunk");
      out.set(chunk.subarray(0, size - at), at);
      at += chunk.length;
    }
    return out;
  }
  /** The bytes from `start` to `end` (inclusive), read a chunk at a time as the reader asks. */
  stream(key: string, start = 0, end?: number): ReadableStream<Uint8Array> | null {
    const size = this.size(key);
    if (size === null) return null;
    const last = Math.min(end ?? size - 1, size - 1);
    const sql = this.store.sql;
    const first = sql.exec<{ part: number; at: number }>("SELECT part, at FROM objects WHERE key = ? AND at <= ? ORDER BY part DESC LIMIT 1", key, start).toArray()[0];
    let part = first?.part ?? 0, at = first?.at ?? 0;
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (at > last) { controller.close(); return; }
        const chunk = view(sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM objects WHERE key = ? AND part = ?", key, part).toArray()[0]?.bytes);
        if (!chunk.length) { controller.error(new Error("An object is missing a chunk")); return; }
        const from = Math.max(0, start - at), to = Math.min(chunk.length, last - at + 1);
        controller.enqueue(chunk.slice(from, to));
        at += chunk.length;
        part++;
      },
    });
  }
  async delete(key: string): Promise<void> {
    this.store.transactionSync(() => {
      this.store.sql.exec("DELETE FROM objects WHERE key = ?", key);
      this.store.sql.exec("DELETE FROM objects_meta WHERE key = ?", key);
    });
  }
  async list(prefix: string): Promise<string[]> {
    return this.store.sql.exec<{ key: string }>("SELECT key FROM objects_meta WHERE key >= ? AND key < ? ORDER BY key", prefix, prefix + "￿").toArray().map(r => r.key);
  }
  async listPage(prefix: string, after: string, limit: number): Promise<string[]> {
    return this.store.sql.exec<{ key: string }>("SELECT key FROM objects_meta WHERE key > ? AND key >= ? AND key < ? ORDER BY key LIMIT ?",
      after, prefix, prefix + "￿", limit).toArray().map(r => r.key);
  }
  /** Bytes held by finished objects under a prefix. */
  bytes(prefix = ""): number {
    return this.store.sql.exec<{ n: number }>("SELECT COALESCE(SUM(size), 0) AS n FROM objects_meta WHERE key >= ? AND key < ?", prefix, prefix + "￿").one().n;
  }

  // ---------- upload parts ----------

  static partKey(upload: string, n: number) { return `uploads/${upload}/${n}`; }

  /** Whether part n of an upload is whole. */
  hasPart(upload: string, n: number): boolean { return this.size(SqlObjects.partKey(upload, n)) !== null; }

  /**
   * Writes one part from a stream, in chunks as they fill. `check` runs before each chunk is kept (a removed device
   * or a cap stops it). The part is whole only when `expected` bytes arrived; anything else leaves no part.
   */
  async putPart(upload: string, n: number, body: ReadableStream<Uint8Array>, expected: number, check: (bytes: number) => void): Promise<number> {
    const key = SqlObjects.partKey(upload, n);
    checkKey(key);
    if (this.size(key) !== null) throw Object.assign(new Error("This part is already stored"), { status: 409, code: "conflict" });
    this.store.sql.exec("DELETE FROM objects WHERE key = ?", key);
    const reader = body.getReader();
    let pending = new Uint8Array(CHUNK_BYTES), fill = 0, part = 0, total = 0, offset = 0;
    const flush = () => {
      this.store.sql.exec("INSERT INTO objects (key, part, at, bytes) VALUES (?, ?, ?, ?)", key, part++, offset, buffer(pending.subarray(0, fill)));
      offset += fill;
      fill = 0;
    };
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.length;
        if (total > expected) throw Object.assign(new Error("Part exceeds its declared length"), { status: 413, code: "quota" });
        check(value.length);
        for (let at = 0; at < value.length;) {
          const take = Math.min(value.length - at, CHUNK_BYTES - fill);
          pending.set(value.subarray(at, at + take), fill);
          fill += take; at += take;
          if (fill === CHUNK_BYTES) flush();
        }
      }
      if (total !== expected) throw Object.assign(new Error("The part is incomplete"), { status: 400, code: "invalid" });
      if (fill) flush();
      this.store.sql.exec("INSERT INTO objects_meta (key, size, sha256) VALUES (?, ?, NULL)", key, total);
      return total;
    } catch (e) {
      await reader.cancel().catch(() => {});
      this.store.sql.exec("DELETE FROM objects WHERE key = ?", key);
      throw e;
    } finally {
      pending = new Uint8Array(0);
    }
  }
  /** Parts of an upload, in order, with their sizes. */
  parts(upload: string): { n: number; size: number }[] {
    const prefix = `uploads/${upload}/`;
    return this.store.sql.exec<{ key: string; size: number }>("SELECT key, size FROM objects_meta WHERE key >= ? AND key < ?", prefix, prefix + "￿").toArray()
      .map(r => ({ n: Number(r.key.slice(prefix.length)), size: r.size })).sort((a, b) => a.n - b.n);
  }
  /** Bytes of every part (whole or not) of every upload. */
  partBytes(): number {
    return this.store.sql.exec<{ n: number }>("SELECT COALESCE(SUM(length(bytes)), 0) AS n FROM objects WHERE key >= 'uploads/' AND key < 'uploads/￿'").one().n;
  }
  /** Reads every part in order, once: SHA-256 (DigestStream when the runtime has it), the first bytes, any 0 byte. */
  async scanParts(upload: string, headBytes = 4096): Promise<{ sha256: string; head: Uint8Array; hasNul: boolean; size: number }> {
    const parts = this.parts(upload);
    const digest = new crypto.DigestStream("SHA-256");
    const writer = digest.getWriter();
    const head = new Uint8Array(headBytes);
    let headFill = 0, hasNul = false, size = 0;
    for (const p of parts) {
      const key = SqlObjects.partKey(upload, p.n);
      for (let part = 0; ; part++) {
        const chunk = view(this.store.sql.exec<{ bytes: ArrayBuffer }>("SELECT bytes FROM objects WHERE key = ? AND part = ?", key, part).toArray()[0]?.bytes);
        if (!chunk.length) break;
        if (headFill < headBytes) { const take = Math.min(chunk.length, headBytes - headFill); head.set(chunk.subarray(0, take), headFill); headFill += take; }
        if (!hasNul && chunk.includes(0)) hasNul = true;
        size += chunk.length;
        await writer.write(chunk);
      }
    }
    await writer.close();
    const sha256 = Array.from(new Uint8Array(await digest.digest), b => b.toString(16).padStart(2, "0")).join("");
    return { sha256, head: head.subarray(0, headFill), hasNul, size };
  }
  /** Moves an upload's parts under `key` (no copy). False, and the parts dropped, when `key` exists already. */
  commitParts(upload: string, key: string): boolean {
    checkKey(key);
    return this.store.transactionSync(() => {
      const parts = this.parts(upload);
      if (this.size(key) !== null) { this.dropParts(upload); return false; }
      this.store.sql.exec("DELETE FROM objects WHERE key = ?", key);
      let next = 0, size = 0;
      for (const p of parts) {
        const from = SqlObjects.partKey(upload, p.n);
        const chunks = this.store.sql.exec<{ part: number }>("SELECT part FROM objects WHERE key = ? ORDER BY part", from).toArray();
        for (const c of chunks) this.store.sql.exec("UPDATE objects SET key = ?, part = ?, at = COALESCE(at, 0) + ? WHERE key = ? AND part = ?", key, next++, size, from, c.part);
        this.store.sql.exec("DELETE FROM objects_meta WHERE key = ?", from);
        size += p.size;
      }
      this.store.sql.exec("INSERT INTO objects_meta (key, size, sha256) VALUES (?, ?, ?)", key, size, /\/blobs\/([0-9a-f]{64})$/.exec(key)?.[1] ?? null);
      return true;
    });
  }
  dropParts(upload: string): void {
    const prefix = `uploads/${upload}/`;
    this.store.transactionSync(() => {
      this.store.sql.exec("DELETE FROM objects WHERE key >= ? AND key < ?", prefix, prefix + "￿");
      this.store.sql.exec("DELETE FROM objects_meta WHERE key >= ? AND key < ?", prefix, prefix + "￿");
    });
  }
  /** Upload ids that have parts (whole or not). */
  uploadsWithParts(): string[] {
    return [...new Set(this.store.sql.exec<{ key: string }>("SELECT DISTINCT key FROM objects WHERE key >= 'uploads/' AND key < 'uploads/￿'").toArray().map(r => r.key.split("/")[1]))];
  }
}
