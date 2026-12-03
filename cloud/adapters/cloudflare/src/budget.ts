// The Cloud's storage as a Room spends it (spec section 3, budget.ts). The Team holds the Cloud's ledger; a Room asks
// it for a grant per upload before the upload's transaction (team.grant is idempotent by reservation id, so a Room that
// crashed after asking gets the same answer again) and keeps what it was granted in its own SQL. The core's
// synchronous StorageBudget then spends only that local pool. Released grants are settled with the Team by alarm.

import type { SqlStore } from "../../../core/sql.ts";
import type { StorageBudget } from "../../../core/files/uploads.ts";
import { isPortError, type Port } from "./ports.ts";
import { ALARM_BATCH } from "./alarms.ts";

/** The Team's side of a grant, as the Room calls it. */
export interface GrantSource {
  grant(file: string, reservationId: string, bytes: number): Promise<Port<{ granted: number }>>;
  settle(file: string, reservationId: string, usedBytes: number): Promise<void>;
}

export class GrantBudget implements StorageBudget {
  private readonly store: SqlStore;
  private readonly file: string;
  private readonly onRelease: () => void;
  private readonly now: () => number;
  constructor(store: SqlStore, file: string, onRelease: () => void = () => {}, now: () => number = Date.now) {
    this.store = store;
    this.file = file;
    this.onRelease = onRelease;
    this.now = now;
    store.sql.exec("CREATE TABLE IF NOT EXISTS grants (key TEXT PRIMARY KEY, bytes INTEGER NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID");
  }
  private key(reservationId: string) { return `${this.file}/${reservationId}`; }
  private row(key: string) {
    return this.store.sql.exec<{ bytes: number; state: string }>("SELECT bytes, state FROM grants WHERE key = ?", key).toArray()[0];
  }

  /**
   * Before the transaction: makes sure `bytes` are granted for this reservation. Answers true when they are, false when
   * the Cloud is full. A grant already held locally is not asked for again.
   */
  async prepare(team: GrantSource, reservationId: string, bytes: number): Promise<boolean> {
    const key = this.key(reservationId);
    const have = this.row(key);
    if (have?.state === "held" && have.bytes >= bytes) return true;
    const answer = await team.grant(this.file, reservationId, bytes);
    if (isPortError(answer) || answer.granted < bytes) return false;
    this.store.sql.exec("INSERT INTO grants (key, bytes, state, at) VALUES (?, ?, 'held', ?) ON CONFLICT(key) DO UPDATE SET bytes = excluded.bytes, state = 'held'",
      key, answer.granted, this.now());
    return true;
  }

  /** StorageBudget: true only for a reservation the Team granted (prepare ran first). */
  reserve(key: string, bytes: number): boolean {
    const have = this.row(key);
    return have?.state === "held" && have.bytes >= bytes;
  }
  /** StorageBudget: the bytes go back; the Team hears of it by alarm (settle). */
  release(key: string): void {
    const changed = this.store.sql.exec<{ key: string }>("UPDATE grants SET state = 'release' WHERE key = ? AND state = 'held' RETURNING key", key).toArray().length;
    if (changed) this.onRelease();
  }

  /** Grants this Room still holds, of those asked about (the Team's reconcile). */
  held(keys: string[]): string[] {
    return keys.filter(key => this.row(key)?.state === "held");
  }
  heldBytes(): number {
    return this.store.sql.exec<{ n: number }>("SELECT COALESCE(SUM(bytes), 0) AS n FROM grants WHERE state = 'held'").one().n;
  }
  pendingSettles(): number {
    return this.store.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM grants WHERE state = 'release'").one().n;
  }

  /** The alarm: tells the Team about released grants, ALARM_BATCH at a time. Answers how many are left. */
  async settle(team: GrantSource): Promise<number> {
    const rows = this.store.sql.exec<{ key: string }>("SELECT key FROM grants WHERE state = 'release' ORDER BY at LIMIT ?", ALARM_BATCH).toArray();
    for (const { key } of rows) {
      await team.settle(this.file, key.slice(this.file.length + 1), 0);
      this.store.sql.exec("DELETE FROM grants WHERE key = ? AND state = 'release'", key);
    }
    return this.pendingSettles();
  }
}
