// One alarm per Durable Object, shared by every kind of timed work: alarm_due(kind, at) holds when each kind is next
// due, and the object's single alarm is set to the earliest. Handlers are idempotent and bounded (at most ALARM_BATCH
// items a run); one with more left reschedules itself. A handler that throws is tried again after a backoff.

import type { SqlStore } from "../../../core/sql.ts";

export const ALARM_BATCH = 50;
const BACKOFF_MS = 30_000;

export type AlarmKind =
  // Room
  | "snapshot" | "gc" | "vote" | "upload-expiry" | "grant-settle" | "file-sync" | "share-revoke"
  // Share
  | "share-expiry" | "stage-cleanup" | "budget-flush" | "revoke-retry"
  // Team
  | "invite-expiry" | "grant-reconcile" | "revoke-push";

/** What the alarm needs from DurableObjectStorage (tests can fake it). */
export interface AlarmClock {
  getAlarm(): Promise<number | null>;
  setAlarm(at: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export class Alarms {
  private readonly store: SqlStore;
  private readonly clock: AlarmClock;
  private readonly now: () => number;
  constructor(store: SqlStore, clock: AlarmClock, now: () => number = Date.now) {
    this.store = store;
    this.clock = clock;
    this.now = now;
    store.sql.exec("CREATE TABLE IF NOT EXISTS alarm_due (kind TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  }
  /** Due at `at` or earlier: an earlier time already set wins unless `replace`. */
  async schedule(kind: AlarmKind, at: number, replace = false): Promise<void> {
    this.store.sql.exec(replace
      ? "INSERT INTO alarm_due (kind, at) VALUES (?, ?) ON CONFLICT(kind) DO UPDATE SET at = excluded.at"
      : "INSERT INTO alarm_due (kind, at) VALUES (?, ?) ON CONFLICT(kind) DO UPDATE SET at = MIN(at, excluded.at)", kind, Math.floor(at));
    await this.arm();
  }
  async cancel(kind: AlarmKind): Promise<void> {
    this.store.sql.exec("DELETE FROM alarm_due WHERE kind = ?", kind);
    await this.arm();
  }
  due(kind: AlarmKind): number | null {
    return this.store.sql.exec<{ at: number }>("SELECT at FROM alarm_due WHERE kind = ?", kind).toArray()[0]?.at ?? null;
  }
  /** Sets the object's alarm to the earliest due kind, or clears it. */
  async arm(): Promise<void> {
    const next = this.store.sql.exec<{ at: number | null }>("SELECT MIN(at) AS at FROM alarm_due").one().at;
    const current = await this.clock.getAlarm();
    if (next === null) { if (current !== null) await this.clock.deleteAlarm(); return; }
    if (current !== next) await this.clock.setAlarm(Math.max(next, this.now()));
  }
  /**
   * Runs every due kind once. A kind's row goes before its handler runs, so a handler that reschedules itself keeps
   * its new time; a handler that throws comes back after BACKOFF_MS. Answers the kinds that ran.
   */
  async run(handlers: Partial<Record<AlarmKind, () => Promise<void>>>): Promise<AlarmKind[]> {
    const due = this.store.sql.exec<{ kind: AlarmKind }>("SELECT kind FROM alarm_due WHERE at <= ? ORDER BY at", this.now()).toArray().map(r => r.kind);
    const ran: AlarmKind[] = [];
    for (const kind of due) {
      this.store.sql.exec("DELETE FROM alarm_due WHERE kind = ?", kind);
      const handler = handlers[kind];
      if (!handler) continue;
      try {
        await handler();
        ran.push(kind);
      } catch (e) {
        console.error("alarm failed", kind, e instanceof Error ? e.message : e);
        this.store.sql.exec("INSERT INTO alarm_due (kind, at) VALUES (?, ?) ON CONFLICT(kind) DO UPDATE SET at = MIN(at, excluded.at)", kind, this.now() + BACKOFF_MS);
      }
    }
    await this.arm();
    return ran;
  }
}
