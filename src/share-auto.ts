// Share links keep themselves current. After a shared Cloud file changes (in the app, through an agent's tools, or from
// another member's edit that synced in), each of its links gets a new version by itself: the same address, the same
// access, its guest comments kept, within the scope the person allowed when they shared it (src/share-links.ts
// republish). Edits are debounced (AUTO_DELAY_MS after the last one), so a burst of agent edits is one version, and a
// link never gets two publishes at once.
//
// What the person allowed is kept on this Mac (share-auto.json in the state folder, 0600): the share, the scope (a whole
// page, which picks up new boards on it, or exactly the boards they ticked), mode, comments and expiry. The one Allow
// they gave when sharing covers these updates and nothing more: a link whose access changed elsewhere is not updated
// under it, and a page that is gone is never swapped for another. A link shared before this existed is adopted from its
// live version's boards (the Worker's private map): a whole page only when those boards are exactly that page today.
//
// Only the app's own server runs this (it has the shell): a headless or background server never publishes.

import fs from "node:fs";
import path from "node:path";
import {
  liveBoards, publishInFlight, republish, shareOf, type AllowedLink, type AutoHooks, type ShareDeps, type ShareScope,
} from "./share-links.ts";
import { stateDir } from "./usage-counts.ts";

export const AUTO_DELAY_MS = 25_000;
const RETRIES = 3;
/** How long to wait for an edit still on its way to the Cloud before drawing the link anyway. */
const SYNC_WAITS = 6;

export interface AutoError { code: string; message: string; at: string }

export interface AutoLink extends AllowedLink {
  allowedAt: string;
  /** Adopted from a link shared before links kept themselves current. */
  adopted?: true;
  lastPublished: string | null;
  lastVersion: number | null;
  lastHash: string | null;
  lastError: AutoError | null;
}

export interface AutoStatus {
  on: true;
  scope: ShareScope;
  /** An edit is waiting for the debounce or being published. */
  pending: boolean;
  lastPublished: string | null;
  lastVersion: number | null;
  lastError: AutoError | null;
}

export interface AutoShare extends AutoHooks {
  /** A document changed; a shared Cloud file's links update after the debounce. */
  changed(docFile: string): void;
  status(file: string): AutoStatus | null;
  /** Resolves once nothing is waiting or running (tests). */
  idle(): Promise<void>;
  close(): void;
}

export interface AutoOptions {
  deps: () => ShareDeps;
  /** Where the allowed links are kept (default <state>/share-auto.json). */
  file?: string;
  delayMs?: number;
  retryMs?: number;
  /** How long to wait before looking up an unadopted link again after a lookup could not finish (default 10 minutes). */
  adoptRetryMs?: number;
  /** Watch each shared file on disk too, for edits written by another process (default true). */
  watch?: boolean;
  /** Edits of this file not yet accepted by the Cloud. */
  pendingOf?: (docFile: string) => number;
  /** Told when an update fails, and when one lands after a failure (error null). */
  onResult?: (file: string, link: AutoLink) => void;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function createAutoShare(o: AutoOptions): AutoShare {
  const store = o.file ?? path.join(stateDir(), "share-auto.json");
  const delayMs = o.delayMs ?? AUTO_DELAY_MS;
  const retryMs = o.retryMs ?? 60_000;
  const links = load(store);
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const running = new Map<string, Promise<void>>();
  const again = new Set<string>();
  const attempts = new Map<string, number>();
  const syncWaits = new Map<string, number>();
  const docToFile = new Map<string, string | null>();
  /** Files looked up once this run and found with no link to adopt. */
  const checked = new Set<string>();
  /** Files whose lookup could not finish, and when to try again. */
  const lookAgainAt = new Map<string, number>();
  const adoptRetryMs = o.adoptRetryMs ?? 10 * 60_000;
  const watched = new Map<string, string>();
  /** Links whose scope this run allowed or checked against the Worker; one read from disk is checked first. */
  const trusted = new Set<string>();

  const save = () => {
    try {
      fs.mkdirSync(path.dirname(store), { recursive: true });
      const tmp = `${store}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ v: 1, links }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, store);
    } catch { /* the links still update this run */ }
  };

  const watch = (link: AutoLink) => {
    if (o.watch === false || watched.get(link.file) === link.docFile) return;
    unwatch(link.file);
    watched.set(link.file, link.docFile);
    fs.watchFile(link.docFile, { interval: 5000, persistent: false }, (cur, prev) => { if (cur.mtimeMs !== prev.mtimeMs) api.changed(link.docFile); });
  };
  const unwatch = (file: string) => {
    const doc = watched.get(file);
    if (doc) fs.unwatchFile(doc);
    watched.delete(file);
  };
  for (const link of Object.values(links)) { docToFile.set(link.docFile, link.file); watch(link); }

  const fileOf = (docFile: string): string | null => {
    if (docToFile.has(docFile)) return docToFile.get(docFile)!;
    let id: string | null = null;
    try { id = o.deps().fileOf(docFile)?.id ?? null; } catch { id = null; }
    docToFile.set(docFile, id);
    return id;
  };

  const schedule = (file: string, ms: number) => {
    clearTimeout(timers.get(file));
    const t = setTimeout(() => { timers.delete(file); fire(file); }, ms);
    (t as { unref?: () => void }).unref?.();
    timers.set(file, t);
  };

  const fire = (file: string) => {
    if (running.has(file)) { again.add(file); return; }
    // Never alongside another publish of this file: wait for it, then draw what it left.
    if (publishInFlight(file)) { schedule(file, Math.min(delayMs, 2000)); return; }
    const link = links[file];
    const waits = syncWaits.get(file) ?? 0;
    if (link && o.pendingOf && waits < SYNC_WAITS && o.pendingOf(link.docFile) > 0) {
      syncWaits.set(file, waits + 1);
      schedule(file, Math.min(delayMs, 5000));
      return;
    }
    syncWaits.delete(file);
    const run = update(file).finally(() => {
      running.delete(file);
      if (again.delete(file)) schedule(file, delayMs);
    });
    running.set(file, run);
  };

  async function adopt(file: string): Promise<AutoLink | null> {
    if (checked.has(file) || (lookAgainAt.get(file) ?? 0) > Date.now()) return null;
    // A lookup that could not finish (the Cloud down, a Worker without the boards route yet) is tried again later,
    // never given up on for the rest of the run.
    const later = () => { lookAgainAt.set(file, Date.now() + adoptRetryMs); return null; };
    const d = o.deps();
    const share = await shareOf(file, d).catch(() => undefined);
    if (share === undefined) return later();
    if (!share || share.mode === "private" || share.liveVersion == null) { checked.add(file); return null; }
    const live = await liveBoards({ file, shareId: share.id }, d).catch(() => null);
    const docFile = d.fileOf(file)?.docFile;
    if (!live || !docFile) return later();
    checked.add(file);
    const order = [...live.boards].sort((a, b) => a.n - b.n);
    const ids = [...new Set(order.map((b) => b.board))];
    // Every board of the version must be named, or the link cannot say what it shows.
    if (!ids.length || new Set(order.map((b) => b.n)).size !== live.count || ids.length !== live.count) return null;
    const pages = new Set(order.map((b) => b.page));
    let scope: ShareScope = { boards: ids };
    if (pages.size === 1) {
      const page = [...pages][0];
      const now = d.boards(docFile, { page }).filter((b) => b.page === page).map((b) => b.id);
      if (now.length === ids.length && now.every((id) => ids.includes(id))) scope = { page };
    }
    const link: AutoLink = {
      file, docFile, shareId: share.id, scope, mode: share.mode, comments: share.comments, expiresAt: share.expiresAt ?? null,
      allowedAt: new Date().toISOString(), adopted: true, lastPublished: null, lastVersion: share.liveVersion, lastHash: null, lastError: null,
    };
    links[file] = link;
    trusted.add(file);
    docToFile.set(docFile, file);
    watch(link);
    save();
    return link;
  }

  async function update(file: string): Promise<void> {
    const link = links[file] ?? await adopt(file);
    if (!link || link.lastError?.code === "unverified") return;
    try {
      const r = await republish(file, () => (links[file] === link ? link : undefined), o.deps(), { verify: !trusted.has(file) });
      if ("skipped" in r && r.skipped === "gone") return;
      trusted.add(file);
      if ("version" in r) { link.lastVersion = r.version; link.lastPublished = new Date().toISOString(); }
      if (r.hash) link.lastHash = r.hash;
      const failed = link.lastError !== null;
      link.lastError = null;
      attempts.delete(file);
      if (failed) o.onResult?.(file, link);
    } catch (e) {
      const x = e as { code?: string; message?: string };
      const code = typeof x.code === "string" ? x.code : "invalid";
      if (links[file] !== link) return; // stopped or replaced meanwhile: nothing to report
      if (code === "unverified") {
        // A record that does not match the live link is not trusted: it stays, with the reason, and updates nothing
        // until the person publishes the link again.
        link.lastError = { code, message: String(x.message), at: new Date().toISOString() };
        save();
        o.onResult?.(file, link);
        return;
      }
      if (code === "not_found") {
        // The link was stopped (here, on another Mac or in the Cloud): nothing left to keep current.
        delete links[file];
        unwatch(file);
        checked.add(file);
        save();
        return;
      }
      link.lastError = { code, message: String(x.message ?? "The link could not update."), at: new Date().toISOString() };
      const n = attempts.get(file) ?? 0;
      if ((code === "down" || code === "stale") && n < RETRIES) { attempts.set(file, n + 1); schedule(file, retryMs * 2 ** n); }
      o.onResult?.(file, link);
    }
    if (links[file] === link) save();
  }

  const api: AutoShare = {
    changed(docFile) {
      const file = fileOf(docFile);
      if (!file || (!links[file] && checked.has(file))) return;
      attempts.delete(file);
      schedule(file, delayMs);
    },
    published(allowed) {
      const prev = links[allowed.file];
      const link: AutoLink = {
        file: allowed.file, docFile: allowed.docFile, shareId: allowed.shareId, scope: allowed.scope, mode: allowed.mode,
        comments: allowed.comments, expiresAt: allowed.expiresAt, allowedAt: new Date().toISOString(),
        lastPublished: allowed.version ? new Date().toISOString() : prev?.lastPublished ?? null,
        lastVersion: allowed.version ?? null, lastHash: allowed.hash ?? null, lastError: null,
      };
      links[allowed.file] = link;
      trusted.add(allowed.file);
      docToFile.set(allowed.docFile, allowed.file);
      checked.delete(allowed.file);
      watch(link);
      save();
    },
    accessChanged(file, share) {
      const link = links[file];
      if (!link) return;
      link.mode = share.mode;
      link.comments = share.comments;
      link.expiresAt = share.expiresAt ?? null;
      if (link.lastError?.code === "changed") link.lastError = null;
      save();
    },
    stopped(file) {
      trusted.delete(file);
      clearTimeout(timers.get(file));
      timers.delete(file);
      unwatch(file);
      checked.add(file);
      if (links[file]) { delete links[file]; save(); }
    },
    stoppedAll() {
      for (const file of Object.keys(links)) api.stopped(file);
    },
    status(file) {
      const link = links[file];
      if (!link) return null;
      return {
        on: true, scope: link.scope, pending: timers.has(file) || running.has(file),
        lastPublished: link.lastPublished, lastVersion: link.lastVersion, lastError: link.lastError,
      };
    },
    async idle() {
      while (timers.size || running.size) {
        if (running.size) await Promise.all([...running.values()]);
        else await sleep(5);
      }
    },
    close() {
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
      for (const file of [...watched.keys()]) unwatch(file);
    },
  };
  return api;
}

function load(file: string): Record<string, AutoLink> {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    const out: Record<string, AutoLink> = {};
    for (const [id, l] of Object.entries((raw?.links ?? {}) as Record<string, AutoLink>)) {
      const scopeOk = l?.scope && (typeof (l.scope as { page?: unknown }).page === "string"
        || (Array.isArray((l.scope as { boards?: unknown }).boards) && (l.scope as { boards: unknown[] }).boards.every((b) => typeof b === "string")));
      if (l && l.file === id && typeof l.docFile === "string" && typeof l.shareId === "string" && scopeOk) out[id] = l;
    }
    return out;
  } catch {
    return {};
  }
}
