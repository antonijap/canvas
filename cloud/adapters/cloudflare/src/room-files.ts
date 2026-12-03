// A Cloud file's HTTP routes and sockets in its Room: the port of MacFiles.route and upgrade
// (cloud/adapters/mac/files.ts:653-1224) to Request and Response, on cloud/core/files unchanged. Differences from a Mac
// Cloud: objects live in the Room's SQLite (objects-sql.ts); upload parts are kept as chunks and checked in one scan at
// completion, never joined in memory; storage is granted by the Team before each upload (budget.ts); the caps are
// CloudLimits (limits.ts), each refused with 413 before anything is written; timers are alarms (alarms.ts).

import { isImportUpload, TRANSFER_BLOBS, TRANSFER_HEADER_BYTES } from "../../../file-transfer.ts";
import { LIMITS, supportsPrivateVoteViews, type OpEnvelope } from "../../../protocol.ts";
import {
  blobTypeOf, checkBlobPath, FILE_CAPABILITIES_HEADER, FILE_PROTOCOL_HEADER, FILES_PROTOCOL, LEGACY_FILES_PROTOCOL, PAGE_BACKGROUND_UPDATE,
  insertsWhiteboard, supportsWhiteboard, usesProtocol3Pages, WHITEBOARD_UPDATE, type Action, type AppliedAction, type FileOp,
} from "../../../protocol-files.ts";
import type { FileRoom } from "../../../core/files/room.ts";
import { fileStorageBytes, putUpload, putUploadFrom, reserveUpload, UploadError, UPLOAD_GRACE_MS } from "../../../core/files/uploads.ts";
import { buildSnapshot, compact, type Manifest } from "../../../core/files/snapshots.ts";
import { collectGarbage } from "../../../core/files/gc.ts";
import { stateFromFiles, stateOf, type FileState } from "../../../core/files/state.ts";
import { blobKey, boardKey, versKey } from "../../../core/files/objects.ts";
import { fanOut, goneOf, receivePresence, snapshotFor, type PeerPresence, type PresenceSocket } from "../../../core/presence.ts";
import { attachment, sendTo, type Attachment, type Room } from "./room.ts";
import type { AlarmKind } from "./alarms.ts";
import { assetCap } from "./limits.ts";
import { fail, failure, HttpError, json, readBytes, readJson, uuid } from "./http.ts";
import type { DeviceAccess, FileRow } from "./team.ts";
import type { Me } from "./ports.ts";

const SHA = /^[0-9a-f]{64}$/;
const IMPORT_MS = 24 * 3600_000;
/** Actions after which a snapshot is taken at once; otherwise within SNAPSHOT_MS of the first unsnapshotted one. */
const SNAPSHOT_ACTIONS = 2000;
const SNAPSHOT_MS = 5 * 60_000;

type Who = DeviceAccess;

// ---------- who may ----------

async function current(room: Room, me: Me): Promise<Who> {
  const a = await room.accessOne(me.device);
  if (a === undefined) fail(503, "busy", "Could not check access; try again");
  if (a === null) fail(401, "removed", "This device was removed");
  return a!;
}
function editor(a: Who): Who {
  if (a.role !== "owner" && a.role !== "editor") fail(403, "read_only", "This Cloud file is read only");
  return a;
}
const canDelete = (row: FileRow, a: { person: string; role: string }) => a.role === "owner" || (a.role === "editor" && row.created_by === a.person);

/** The file as `a` may see it (mac/files.ts row()): importing ones only by their creator, trash by its creator or the owner. */
function visible(room: Room, a: { person: string; role: string }): FileRow {
  const row = room.row();
  if (!row || row.state === "creating" || (row.state === "importing" && row.created_by !== a.person) || (row.state === "trash" && row.created_by !== a.person && a.role !== "owner"))
    fail(404, "not_found", "No such file");
  return row!;
}
const conn = (room: Room, a: Who) => room.conn(a);

function bounded<T>(core: FileRoom, fn: () => T): T {
  try { return core.store.transactionSync(fn); }
  catch (e) { core.tree.forget(); throw e; }
}

async function changed(room: Room): Promise<void> {
  room.db.sql.exec("UPDATE room_file SET updated_at = ? WHERE id = 1", room.iso());
  room.lastAction++;
  await room.alarms.schedule("snapshot", room.now() + (room.lastAction >= SNAPSHOT_ACTIONS ? 0 : SNAPSHOT_MS));
}

/** An upload's caps on this Cloud: the asset's own (by type) and the file's, before any grant is asked for. */
function checkCaps(room: Room, type: unknown, bytes: unknown): void {
  if (typeof type !== "string" || !Number.isSafeInteger(bytes) || (bytes as number) <= 0) fail(400, "invalid", "An upload needs a type and a positive size");
  const cap = assetCap(room.caps, type as string);
  if (cap === null) fail(400, "invalid", `${type} is not a type Canvas stores`);
  const mb = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
  room.fileRoom();
  if ((bytes as number) > cap!) fail(413, "quota_asset", `This Cloud takes assets of at most ${mb(cap!)} (${type})`, { limit: cap });
  if (fileStorageBytes(room.db) + (bytes as number) > room.caps.fileBytes) fail(413, "quota_file", `A file on this Cloud holds at most ${mb(room.caps.fileBytes)}`, { limit: room.caps.fileBytes });
}

/** Grant, then reserve: the Team holds the bytes before the room does; a refusal gives the grant back. */
async function reserve(room: Room, a: Who, b: { sha256: unknown; bytes: unknown; type: unknown }): Promise<string> {
  checkCaps(room, b.type, b.bytes);
  const id = crypto.randomUUID();
  const budget = room.budget();
  if (!await budget.prepare(room.team(), id, b.bytes as number)) fail(413, "quota", "This Cloud's storage is full. Delete files to make room.");
  try {
    reserveUpload(room.fileRoom(), budget, conn(room, a), { id, sha256: b.sha256 as string, bytes: b.bytes as number, type: b.type as string });
  } catch (e) {
    budget.release(`${room.fileId()}/${id}`);
    throw e;
  }
  await room.alarms.schedule("upload-expiry", room.now() + UPLOAD_GRACE_MS + 60_000);
  return id;
}

// ---------- create, copy ----------

/** What create and copy answer: a status and a small JSON body (plain strings, so it crosses RPC as is). */
export interface Created { status: number; body: Record<string, string> }

export async function createFile(room: Room, me: Me, b: { id: string; name: string; importing?: boolean; transfer?: boolean; sourceVisible?: boolean; version?: unknown }): Promise<Created> {
  if (room.row()) return { status: 409, body: { code: "conflict", message: "File id is taken" } };
  const now = room.iso();
  room.db.sql.exec("INSERT INTO room_file (id, file, name, state, created_by, created_at, updated_at, transfer, source_visible) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?)",
    b.id, b.name, b.importing === true ? "importing" : "live", me.id, now, now, b.importing === true && b.transfer === true ? 1 : 0, b.sourceVisible === true ? 1 : 0);
  const core = room.fileRoom();
  core.seedState(stateFromFiles({ version: typeof b.version === "string" && /^2\.\d{1,3}$/.test(b.version) ? b.version : "2.23", children: [] }));
  await buildSnapshot(core);
  await room.syncRow();
  if (b.importing === true) await room.alarms.schedule("upload-expiry", room.now() + IMPORT_MS + 60_000);
  return { status: 201, body: { id: b.id, name: b.name } };
}

export async function exportCopy(room: Room, me: Me): Promise<{ name: string; state: FileState; blobs: { sha256: string; bytes: number; type: string }[] } | null> {
  const a = editor(await current(room, me));
  const row = visible(room, a);
  if (row.state !== "live") return null;
  const core = room.fileRoom();
  const state = stateOf(core.tree);
  core.tree.forget();
  state.vers = {};
  const blobs = [...new Map(Object.values(state.blobs).map(b => [b.sha256, b])).values()];
  return { name: row.name, state, blobs };
}

export async function seedCopy(room: Room, me: Me, row: { id: string; name: string }, from: string, state: unknown, blobs: { sha256: string; bytes: number; type: string }[]): Promise<Created> {
  const a = editor(await current(room, me));
  if (room.row()) return { status: 409, body: { code: "conflict", message: "File id is taken" } };
  const now = room.iso();
  room.db.sql.exec("INSERT INTO room_file (id, file, name, state, created_by, created_at, updated_at) VALUES (1, ?, ?, 'importing', ?, ?, ?)", row.id, row.name, me.id, now, now);
  try {
    const source = room.bindings.ROOM.getByName(from);
    for (const b of blobs) {
      const got = await source.blob(b.sha256);
      if (!got || got.bytes.length !== b.bytes) fail(409, "integrity", "A stored asset is missing");
      const id = await reserve(room, a, b);
      await putUpload(room.fileRoom(), room.budget(), conn(room, a), id, got!.bytes);
    }
    const core = room.fileRoom();
    bounded(core, () => core.seedState(state as FileState));
    await buildSnapshot(core);
    await room.setRow({ state: "live" });
    return { status: 201, body: { id: row.id, name: row.name } };
  } catch (e) {
    await discard(room);
    throw e;
  }
}

export async function blobBytes(room: Room, sha256: string): Promise<{ bytes: Uint8Array; type: string } | null> {
  const row = room.row();
  if (!row || row.state !== "live" || !SHA.test(sha256)) return null;
  const blob = room.db.sql.exec<{ type: string }>("SELECT type FROM blobs WHERE sha256 = ? LIMIT 1", sha256).toArray()[0];
  const bytes = blob ? await room.objects.get(blobKey(row.id, sha256)) : null;
  return blob && bytes ? { bytes, type: blob.type } : null;
}

/** A discarded import (or a failed copy): every row and object goes, the Team forgets the file and its grants. */
async function discard(room: Room): Promise<void> {
  const file = room.fileId();
  for (const ws of room.state.getWebSockets()) { try { ws.close(1008, "Import cancelled"); } catch { /* closed */ } }
  await room.state.storage.deleteAlarm();
  await room.state.storage.deleteAll();
  room.forgetAll();
  room.reinit();
  if (file) {
    await room.team().releaseFile(file);
    await room.team().fileDrop(file);
  }
}

// ---------- HTTP ----------

export async function fileRequest(room: Room, req: Request, url: URL, me: Me): Promise<Response> {
  const m = /^\/v1\/files\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
  if (!m || !uuid(m[1])) return failure(404, "not_found", "No such route");
  const file = m[1], sub = m[2] ?? "", method = req.method;
  let a = await current(room, me);
  const row = visible(room, a);
  if (row.id !== file) return failure(404, "not_found", "No such file");
  const transfer = room.transfer();
  const batchImport = transfer.transfer;
  const blobBatch = sub === "blob-batch" && method === "POST";
  const importBatch = (sub === "import/blobs" && method === "PUT") || (method === "POST" && ["import/actions", "import/comments"].includes(sub));
  const importUpload = isImportUpload(sub, method);
  if (!["GET", "HEAD"].includes(method) && sub !== "sync" && sub !== "comments" && !blobBatch) editor(a);
  if (row.state === "trash" && !(sub === "move" && method === "DELETE")) return failure(404, "not_found", "File is in Trash");
  if (!sub && method === "GET") return json(200, row);
  if (sub === "import/complete" && method === "POST" && batchImport && row.created_by === a.person && row.state === "live") return json(200, { ok: true });
  if ((sub === "import" || sub === "import/complete" || importBatch || importUpload) && row.state !== "importing")
    return failure(409, "conflict", "This file is already published");
  if (batchImport && row.state === "importing" &&
    (!["", "manifest", "import", "import/complete", "blob-batch", "comments", "import/blobs", "import/actions", "import/comments"].includes(sub)
      && !importUpload && !/^(boards|vers)\/[0-9a-f]{64}$/.test(sub)
      || (sub === "comments" && method !== "GET") || (sub === "import" && method !== "DELETE")))
    return failure(409, "conflict", "The file is still importing");
  const core = room.fileRoom();

  if (sub === "duplicate" && method === "POST") {
    await readJson(req, room.caps.jsonBytes).catch(() => ({}));
    if (row.state !== "live") return failure(404, "not_found", "No such Cloud file");
    const copy = await exportCopy(room, me);
    if (!copy) return failure(404, "not_found", "No such Cloud file");
    const id = crypto.randomUUID(), name = copy.name.slice(0, 195) + " copy";
    const registered = await room.team().registerFile(id, me, name);
    if ("error" in registered) return failure(registered.status, registered.error, registered.message);
    try {
      const out = await room.bindings.ROOM.getByName(id).seedCopy(me, { id, name }, file, JSON.stringify(copy.state), copy.blobs);
      return json(out.status, out.body);
    } catch (e) {
      await room.team().fileDrop(id).catch(() => {});
      throw e;
    }
  }
  if (!sub && method === "PATCH") {
    const b = await readJson(req, room.caps.jsonBytes);
    const name = typeof b?.name === "string" ? b.name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "").trim() : "";
    if (!name || name.length > 200) return failure(400, "invalid", "A name has 1 to 200 characters");
    if (room.row()!.state !== "live") return failure(404, "not_found", "No such file");
    await room.setRow({ name, updated_at: room.iso() });
    return json(200, { ok: true, name });
  }
  if (sub === "move" && method === "GET") {
    if (row.state !== "live") return failure(404, "not_found", "No such file");
    if (!canDelete(row, a)) return failure(403, "forbidden", "Only the creator or Cloud owner can move this file");
    return json(200, room.operations().snapshot());
  }
  if ((!sub || sub === "move") && method === "DELETE") {
    if (!canDelete(row, a)) return failure(403, "forbidden", "Only the creator or Cloud owner can delete this file");
    const expected = sub === "move" ? await readJson(req, room.caps.jsonBytes) : undefined;
    if (expected?.token !== undefined && !uuid(expected.token)) return failure(400, "invalid", "Invalid move token");
    const completed = () => !!expected?.token && room.db.sql.exec("SELECT 1 FROM room_moves WHERE token = ?", expected.token).toArray().length > 0;
    if (row.state === "trash") return completed() ? json(200, { ok: true }) : failure(404, "not_found", "No such file");
    if (row.state !== "live") return failure(404, "not_found", "No such file");
    await core.exclusive(async () => {
      a = editor(await current(room, me));
      const now = room.row()!;
      if (!canDelete(now, a)) fail(403, "forbidden", "Only the creator or Cloud owner can delete this file");
      if (now.state === "trash" && completed()) return;
      if (now.state !== "live") fail(404, "not_found", "No such Cloud file");
      if (sub === "move") {
        const { seq, epoch } = core.meta();
        if (expected?.seq !== seq || expected?.epoch !== epoch || expected?.commentsSeq !== room.operations().sequence())
          fail(409, "file_changed", "The Cloud file changed during the move");
      }
      room.db.transactionSync(() => {
        if (expected?.token) room.db.sql.exec("INSERT OR IGNORE INTO room_moves (token) VALUES (?)", expected.token);
        room.db.sql.exec("UPDATE room_file SET state = 'trash' WHERE id = 1");
      });
      for (const ws of room.state.getWebSockets()) ws.close(1008, "File is in Trash");
    });
    await room.syncRow();
    await room.revokeShares();
    return json(200, { ok: true });
  }
  if (sub === "import" && method === "DELETE") {
    if (row.created_by !== a.person) return failure(403, "forbidden", "Only the importer can cancel this import");
    if (room.importing || room.inFlight) return failure(409, "conflict", "Import is published or busy");
    await core.exclusive(async () => {
      if (room.row()?.state !== "importing") fail(409, "conflict", "Import is published or busy");
      await discard(room);
    });
    return json(200, { ok: true });
  }
  if (sub === "import" && method === "POST") {
    if (row.created_by !== a.person) return failure(403, "forbidden", "Only the creator can import");
    await room.setRow({ state: "importing" });
    return json(200, { ok: true });
  }
  const caps = (req.headers.get(FILE_CAPABILITIES_HEADER) ?? "").split(/\s*,\s*/);
  const whiteboard = supportsWhiteboard(caps);
  const protocol = req.headers.get(FILE_PROTOCOL_HEADER) === String(FILES_PROTOCOL) ? FILES_PROTOCOL : LEGACY_FILES_PROTOCOL;
  const peer = () => ({ whiteboard, protocol, legacyPeer: hasLegacyPeer(room) });
  const voting = supportsPrivateVoteViews(caps);

  if (importBatch || (sub === "import/complete" && method === "POST")) {
    if (row.created_by !== a.person || (importBatch && !batchImport)) return failure(403, "forbidden", "Only the importer can import");
    if (room.importing) return failure(409, "busy", "Import is busy");
    room.importing = true;
    try {
      if (sub === "import/blobs") {
        await importBlobs(room, req, a);
        return json(200, { ok: true });
      }
      const b = batchImport ? await readJson(req, sub === "import/comments" ? room.caps.opsJsonBytes : room.caps.jsonBytes) : undefined;
      a = editor(await current(room, me));
      if (room.row()!.state !== "importing") return failure(409, "conflict", "This file is already published");
      if (sub === "import/actions") {
        const actions: Action[] = b?.actions;
        if (!Array.isArray(actions) || !actions.length || actions.length > 40 || actions.some(x => !Array.isArray(x?.ops) || !x.ops.length || x.ops.length > 100))
          return failure(400, "invalid", "Invalid batch of import actions");
        for (const x of actions) {
          const out = bounded(core, () => core.submit({ ...conn(room, a), ...peer() }, { type: "actions", epoch: 1, actions: [x] }, 0, true));
          const refused = out.replies.find(r => r.type === "reject" || r.type === "error");
          if (refused && (refused.type === "reject" || refused.type === "error")) return failure(400, refused.code, refused.message);
        }
        return json(200, { ok: true });
      }
      if (sub === "import/comments") {
        const ops: OpEnvelope[] = b?.ops;
        if (!Array.isArray(ops) || !ops.length || ops.length > 1000) return failure(400, "invalid", "Invalid batch of imported comments");
        for (let i = 0; i < ops.length; i += LIMITS.opsPerMessage) {
          const batch = ops.slice(i, i + LIMITS.opsPerMessage);
          const out = await room.comments.submit(file, batch, a, voting, [], true);
          if (out.rejected.length) return failure(400, "invalid", out.rejected[0].message);
        }
        const comments = room.operations();
        return json(200, { ...comments.snapshot(), ...(voting && comments.socialView({ id: a.person, name: a.name })) });
      }
      await buildSnapshot(core);
      a = editor(await current(room, me));
      const { seq, epoch } = core.meta();
      if (batchImport && (b?.seq !== seq || b?.epoch !== epoch || b?.commentsSeq !== room.operations().sequence()))
        return failure(409, "file_changed", "The Cloud file changed during verification");
      room.importLeases.clear();
      await room.setRow({ state: "live", updated_at: room.iso() });
      return json(200, { ok: true });
    } finally { room.importing = false; }
  }
  if (blobBatch) {
    const b = await readJson(req, room.caps.jsonBytes);
    return blobBatchResponse(room, me, b?.hashes);
  }
  if (sub === "manifest" && method === "GET") {
    if (protocol !== FILES_PROTOCOL && core.requiresPageBackgroundProtocol()) return json(426, PAGE_BACKGROUND_UPDATE);
    if (!whiteboard && core.hasWhiteboard()) return json(426, WHITEBOARD_UPDATE);
    await buildSnapshot(core);
    if (protocol !== FILES_PROTOCOL && core.requiresPageBackgroundProtocol()) return json(426, PAGE_BACKGROUND_UPDATE);
    if (!whiteboard && core.hasWhiteboard()) return json(426, WHITEBOARD_UPDATE);
    const seq = url.searchParams.get("seq");
    const s = room.db.sql.exec<{ manifest: string }>(seq ? "SELECT manifest FROM snapshots WHERE seq = ? AND state = 'done'" : "SELECT manifest FROM snapshots WHERE state = 'done' ORDER BY seq DESC LIMIT 1", ...(seq ? [Number(seq)] : [])).toArray()[0];
    if (s && !whiteboard && supportsWhiteboard(JSON.parse(s.manifest).capabilities)) return json(426, WHITEBOARD_UPDATE);
    return s ? new Response(s.manifest, { headers: { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" } }) : failure(404, "not_found", "No snapshot yet");
  }
  if (sub === "sync" && method === "POST") {
    const b = await readJson(req, room.caps.jsonBytes);
    a = await current(room, me);
    if (room.row()!.state === "trash") return failure(404, "not_found", "File is in Trash");
    if (b?.type === "hello") {
      if (!room.leases.take(a.person, "messages", 1)) fail(429, "quota", "Message quota");
      if (b.protocol !== LEGACY_FILES_PROTOCOL && b.protocol !== FILES_PROTOCOL) return json(426, PAGE_BACKGROUND_UPDATE);
      await buildSnapshot(core);
      return json(200, { messages: core.hello({ ...conn(room, a), ...peer() }, b) });
    }
    editor(a);
    if (protocol !== FILES_PROTOCOL && core.requiresPageBackgroundProtocol()) return json(426, PAGE_BACKGROUND_UPDATE);
    if (!whiteboard && core.hasWhiteboard()) return json(426, WHITEBOARD_UPDATE);
    const out = bounded(core, () => core.submit({ ...conn(room, a), ...peer() }, b));
    if (out.applied.length) {
      await broadcastActions(room, out.applied);
      await changed(room);
    }
    return json(200, { messages: [...(out.applied.length ? [{ type: "applied", actions: out.applied }] : []), ...out.replies] });
  }
  const uploadSub = importUpload ? sub.slice("import/".length) : sub;
  if (importUpload) {
    if (!batchImport || row.created_by !== a.person) return failure(403, "forbidden", "Only the importer can import");
  }
  try {
    if (uploadSub === "uploads" && method === "POST") {
      const b = await readJson(req, room.caps.jsonBytes);
      a = editor(await current(room, me));
      const id = await reserve(room, a, b ?? {});
      return json(201, { id });
    }
    const part = /^uploads\/([a-z0-9-]+)\/parts\/(\d+)$/.exec(uploadSub);
    if (part && method === "PUT") return await putPart(room, req, me, part[1], Number(part[2]));
    const complete = /^uploads\/([a-z0-9-]+)\/complete$/.exec(uploadSub);
    if (complete && method === "POST") {
      const id = complete[1];
      const up = room.db.sql.exec<{ bytes: number; by_id: string; state: string }>("SELECT bytes, by_id, state FROM uploads WHERE id = ?", id).toArray()[0];
      if (!up || up.by_id !== a.person) return failure(404, "not_found", "No such upload");
      if (up.state === "open") {
        const parts = room.objects.parts(id);
        if (!parts.length || parts.some((p, i) => p.n !== i) || parts.reduce((n, p) => n + p.size, 0) !== up.bytes)
          return failure(400, "invalid", "Upload parts are incomplete");
      }
      a = editor(await current(room, me));
      try {
        const out = await putUploadFrom(core, room.budget(), conn(room, a), id, {
          size: room.objects.parts(id).reduce((n, p) => n + p.size, 0),
          scan: async () => room.objects.scanParts(id),
          store: async key => room.objects.commitParts(id, key),
        });
        room.objects.dropParts(id);
        return json(200, out);
      } catch (e) {
        if (e instanceof UploadError && e.code === "invalid") room.objects.dropParts(id);
        throw e;
      }
    }
    const copy = /^blobs\/([0-9a-f]{64})\/copy$/.exec(sub);
    if (copy && method === "POST") {
      const b = await readJson(req, room.caps.jsonBytes);
      a = editor(await current(room, me));
      if (!uuid(b?.from) || b.from === file) return failure(400, "invalid", "from must be another file");
      const fromRow = await room.team().fileRow(b.from);
      if (!fromRow || fromRow.state !== "live") return failure(404, "not_found", "No such file");
      const got = await room.bindings.ROOM.getByName(b.from).blob(copy[1]);
      if (!got) return failure(404, "not_found", "No such asset");
      const id = await reserve(room, a, { sha256: copy[1], bytes: got.bytes.length, type: got.type });
      return json(200, await putUpload(core, room.budget(), conn(room, a), id, got.bytes));
    }
    const upload = /^uploads\/([a-z0-9-]+)$/.exec(sub);
    if (upload && method === "PUT") {
      const expected = room.db.sql.exec<{ bytes: number }>("SELECT bytes FROM uploads WHERE id = ?", upload[1]).toArray()[0];
      if (!expected) return failure(404, "not_found", "No such upload");
      if (room.inFlight + expected.bytes > room.caps.uploadInFlightBytes) return failure(503, "busy", "Uploads are busy; try again", { retryAfterSec: 2 });
      room.inFlight += expected.bytes;
      try {
        const bytes = await readBytes(req, expected.bytes);
        a = editor(await current(room, me));
        return json(200, await putUpload(core, room.budget(), conn(room, a), upload[1], bytes));
      } finally { room.inFlight -= expected.bytes; }
    }
  } catch (e) {
    if (e instanceof UploadError) return failure(e.code === "forbidden" ? 403 : e.code === "quota" ? 413 : e.code === "conflict" ? 409 : 400, e.code, e.message);
    throw e;
  }
  const obj = /^(boards|vers|blobs)\/([0-9a-f]{64})$/.exec(sub);
  if (obj && method === "GET") return objectResponse(room, req, file, obj[1] as "boards" | "vers" | "blobs", obj[2]);
  if (sub === "comments" && method === "POST") {
    const b = await readJson(req, room.caps.opsJsonBytes);
    a = await current(room, me);
    const state = room.row()!.state;
    if (state === "trash") return failure(404, "not_found", "File is in Trash");
    if (!Array.isArray(b?.ops) || b.ops.length > LIMITS.opsPerMessage) return failure(400, "invalid", "ops must be a list");
    const out = await room.comments.submit(file, b.ops, a, voting, [], state === "importing");
    const comments = room.operations();
    const now = room.now();
    const limited = out.rejected.some(r => r.code === "quota");
    return json(200, { ...out, ...(limited && { retryAfterMs: 60_000 - now % 60_000 + 50 }), ...comments.snapshot(), ...(voting && comments.socialView({ id: a.person, name: a.name })) });
  }
  if (sub === "comments" && method === "GET") {
    const comments = room.operations();
    return json(200, { ...comments.read(Number(url.searchParams.get("since") ?? 0)), ...(voting && comments.socialView({ id: a.person, name: a.name })) });
  }
  return failure(404, "not_found", "No such route");
}

/** PUT uploads/:id/parts/:n: one part, streamed into chunks; its declared length is checked against the reservation first. */
async function putPart(room: Room, req: Request, me: Me, id: string, n: number): Promise<Response> {
  const a = editor(await current(room, me));
  const up = room.db.sql.exec<{ bytes: number; by_id: string; state: string }>("SELECT bytes, by_id, state FROM uploads WHERE id = ?", id).toArray()[0];
  if (!up || up.by_id !== a.person || up.state !== "open" || n > 2047) return failure(404, "not_found", "No such upload");
  if (room.objects.hasPart(id, n)) return failure(409, "conflict", "This part is already stored");
  const declared = Number(req.headers.get("content-length"));
  if (!Number.isSafeInteger(declared) || declared <= 0 || declared > room.caps.partBytes) return failure(413, "quota", `A part is at most ${room.caps.partBytes} bytes, with its length declared`);
  const have = room.objects.parts(id).reduce((t, p) => t + p.size, 0);
  if (have + declared > up.bytes) return failure(413, "quota", "Part exceeds its reservation");
  if (room.inFlight + declared > room.caps.uploadInFlightBytes) return failure(503, "busy", "Uploads are busy; try again", { retryAfterSec: 2 });
  if (!req.body) return failure(400, "invalid", "A part needs its bytes");
  room.inFlight += declared;
  try {
    const bytes = await room.objects.putPart(id, n, req.body, declared, () => {});
    const still = await room.accessOne(me.device);
    if (!still || (still.role !== "owner" && still.role !== "editor")) {
      room.objects.dropParts(id);
      return failure(still === null ? 401 : 403, still === null ? "removed" : "read_only", "Access changed during the upload");
    }
    return json(200, { bytes });
  } finally { room.inFlight -= declared; }
}

/** PUT import/blobs: a batch of small blobs, `<u32 header length><JSON header><bytes...>`, within one part's size. */
async function importBlobs(room: Room, req: Request, a: Who): Promise<void> {
  if (req.headers.get("content-type") !== "application/octet-stream") fail(415, "invalid", "Binary upload required");
  const limit = room.caps.partBytes + TRANSFER_HEADER_BYTES + 4;
  const length = Number(req.headers.get("content-length"));
  if (!Number.isSafeInteger(length) || length < 5 || length > limit) fail(413, "quota", "Invalid import batch length");
  if (room.inFlight + length > room.caps.uploadInFlightBytes) fail(503, "busy", "Uploads are busy; try again", { retryAfterSec: 2 });
  room.inFlight += length;
  try {
    const bytes = await readBytes(req, length);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = 4 + view.getUint32(0);
    if (bytes.length !== length || end > length || end > TRANSFER_HEADER_BYTES + 4) fail(400, "invalid", "Invalid import batch header");
    let list: Extract<FileOp, { k: "blob" }>[];
    try { list = JSON.parse(new TextDecoder().decode(bytes.subarray(4, end))); } catch { return fail(400, "invalid", "Invalid import batch JSON"); }
    if (!Array.isArray(list) || !list.length || list.length > TRANSFER_BLOBS) fail(400, "invalid", "Invalid import batch size");
    let total = 0;
    const hashes = new Set<string>();
    for (const b of list) {
      if (!b || b.k !== "blob" || checkBlobPath(b.path) || blobTypeOf(b.path) !== b.type || typeof b.sha256 !== "string" || !SHA.test(b.sha256) || hashes.has(b.sha256)
        || !Number.isSafeInteger(b.bytes) || b.bytes <= 0)
        fail(400, "invalid", "Invalid import blob");
      hashes.add(b.sha256);
      total += b.bytes;
    }
    if (total !== length - end) fail(400, "invalid", "Import batch byte count differs");
    // Every cap is checked before anything is written: a batch past one stores nothing.
    let sum = fileStorageBytes(room.db);
    for (const b of list) {
      checkCaps(room, b.type, b.bytes);
      sum += b.bytes;
      if (sum > room.caps.fileBytes) fail(413, "quota_file", "This file would pass the Cloud's per-file cap", { limit: room.caps.fileBytes });
    }
    let offset = end;
    for (const b of list) {
      const id = await reserve(room, a, b);
      await putUpload(room.fileRoom(), room.budget(), conn(room, a), id, bytes.subarray(offset, offset + b.bytes));
      offset += b.bytes;
    }
  } finally { room.inFlight -= length; }
}

/** POST blob-batch: the asked blobs, back to back, streamed a chunk at a time. */
async function blobBatchResponse(room: Room, me: Me, hashes: unknown): Promise<Response> {
  if (!Array.isArray(hashes) || !hashes.length || hashes.length > TRANSFER_BLOBS || hashes.some(h => typeof h !== "string" || !SHA.test(h)) || new Set(hashes).size !== hashes.length)
    return failure(400, "invalid", "Invalid blob batch");
  const file = room.fileId()!;
  const objects = (hashes as string[]).map(sha => {
    const blob = room.db.sql.exec<{ bytes: number }>("SELECT bytes FROM blobs WHERE sha256 = ? LIMIT 1", sha).toArray()[0]
      ?? room.db.sql.exec<{ bytes: number }>("SELECT bytes FROM uploads WHERE sha256 = ? AND state IN ('stored', 'used') LIMIT 1", sha).toArray()[0];
    if (!blob) return fail(404, "not_found", "Blob is not in this file");
    const size = room.objects.size(blobKey(file, sha));
    if (size !== blob.bytes) return fail(409, "integrity", "A stored blob is missing or incomplete");
    return { key: blobKey(file, sha), size };
  });
  const bytes = objects.reduce((t, o) => t + o.size, 0);
  if (objects.length > 1 && bytes > room.caps.blobBatchBytes) return failure(413, "quota", "Blob batch is too large");
  let index = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        if (!reader) {
          if (index === objects.length) { controller.close(); return; }
          // Between blobs: a device removed meanwhile gets no more bytes.
          const a = await room.accessOne(me.device);
          if (!a) { controller.error(new Error("Access changed")); return; }
          reader = room.objects.stream(objects[index++].key)!.getReader();
        }
        const { done, value } = await reader.read();
        if (done) { reader = null; continue; }
        controller.enqueue(value);
        return;
      }
    },
  });
  return new Response(body, { headers: { "content-type": "application/octet-stream", "content-length": String(bytes), "cache-control": "no-store", "x-content-type-options": "nosniff" } });
}

function objectResponse(room: Room, req: Request, file: string, kind: "boards" | "vers" | "blobs", sha: string): Response {
  let type = "application/gzip", key: string;
  if (kind === "blobs") {
    const b = room.db.sql.exec<{ type: string }>("SELECT type FROM blobs WHERE sha256 = ? LIMIT 1", sha).toArray()[0];
    if (!b) return failure(404, "not_found", "No such asset");
    type = b.type;
    key = blobKey(file, sha);
  } else {
    const allowed = room.db.sql.exec<{ manifest: string }>("SELECT manifest FROM snapshots WHERE state = 'done'").toArray()
      .some(s => { const m = JSON.parse(s.manifest) as Manifest; return kind === "boards" ? m.boards.some(b => b.sha256 === sha) : m.vers.sha256 === sha; });
    if (!allowed) return failure(404, "not_found", "No such object");
    key = kind === "boards" ? boardKey(file, sha) : versKey(file, sha);
  }
  const size = room.objects.size(key);
  if (size === null) return failure(404, "not_found", "No such object");
  const headers: Record<string, string> = {
    "content-type": type, "x-content-type-options": "nosniff", "content-security-policy": "sandbox; default-src 'none'", "content-disposition": "attachment",
    "cross-origin-resource-policy": "same-origin", "cache-control": "private, max-age=31536000, immutable", "accept-ranges": "bytes",
  };
  const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get("range") ?? "");
  const start = range ? Number(range[1]) : 0, end = range && range[2] ? Number(range[2]) : size - 1;
  if (start > end || end >= size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
  if (range) headers["content-range"] = `bytes ${start}-${end}/${size}`;
  headers["content-length"] = String(end - start + 1);
  return new Response(room.objects.stream(key, start, end), { status: range ? 206 : 200, headers });
}

// ---------- sockets ----------

const presenceOf = (s: Attachment): PresenceSocket => ({ session: s.session, person: s.person, author: { id: s.person, name: s.name }, role: s.role });

function hasLegacyPeer(room: Room, except?: WebSocket): boolean {
  return room.sockets("file").some(ws => ws !== except && attachment(ws).ready && attachment(ws).protocol === LEGACY_FILES_PROTOCOL);
}
function setReady(room: Room, ws: WebSocket, peer?: { whiteboard: boolean; protocol: number }, closing = false): void {
  const others = (x: WebSocket) => !closing || x !== ws;
  const legacy = () => room.sockets("file").some(x => others(x) && attachment(x).ready && attachment(x).protocol === LEGACY_FILES_PROTOCOL);
  const was = legacy();
  const s = attachment(ws);
  ws.serializeAttachment(peer ? { ...s, ready: true, whiteboard: peer.whiteboard, protocol: peer.protocol } : { ...s, ready: false });
  const now = legacy();
  if (now === was) return;
  const message = JSON.stringify({ type: "file.protocol", legacyPeer: now });
  for (const x of room.sockets("file")) if (others(x) && attachment(x).ready && attachment(x).protocol === FILES_PROTOCOL) sendTo(x, message);
}

function relayPresence(room: Room, from: PresenceSocket, peer: PeerPresence, except?: WebSocket): void {
  const sockets = room.sockets("file").filter(ws => ws !== except);
  const recipients = new Set(fanOut(sockets.map(ws => presenceOf(attachment(ws))), from));
  const message = JSON.stringify({ type: "presence", peers: [peer] });
  for (const ws of sockets) if (recipients.has(attachment(ws).session)) sendTo(ws, message);
}

async function broadcastActions(room: Room, actions: AppliedAction[]): Promise<void> {
  const sockets = await room.recheck();
  const core = room.fileRoom();
  const ready = sockets.filter(ws => attachment(ws).ready && attachment(ws).kind === "file");
  const whiteboard = ready.some(ws => !attachment(ws).whiteboard) && (actions.some(x => insertsWhiteboard(x.ops)) || core.hasWhiteboard());
  const protocol3Pages = actions.some(x => usesProtocol3Pages(x.ops));
  const message = JSON.stringify({ type: "applied", actions });
  for (const ws of ready) {
    const s = attachment(ws);
    const update = protocol3Pages && s.protocol !== FILES_PROTOCOL ? PAGE_BACKGROUND_UPDATE : whiteboard && !s.whiteboard ? WHITEBOARD_UPDATE : undefined;
    if (update) {
      setReady(room, ws);
      sendTo(ws, update);
      ws.close(1008, update.message);
    } else sendTo(ws, message);
  }
}

export async function fileSocket(room: Room, request: Request, me: Me): Promise<Response> {
  const a = await current(room, me);
  if (!room.leases.take(a.person, "messages", 1)) fail(429, "quota", "Message quota");
  const row = visible(room, a);
  if (row.state === "trash" || (row.state === "importing" && room.transfer().transfer)) fail(404, "not_found", "No visible file");
  const sockets = room.sockets("file");
  if (sockets.filter(ws => attachment(ws).person === a.person).length >= 5 || room.sockets().length >= room.caps.roomSockets) fail(429, "quota", "Socket limit");
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  room.state.acceptWebSocket(server, [me.device, a.person]);
  server.serializeAttachment({
    kind: "file", doc: row.id, person: a.person, device: me.device, name: a.name, role: a.role, gen: a.gen, ready: false, protocol: LEGACY_FILES_PROTOCOL,
    whiteboard: false, voting: false, session: crypto.randomUUID(), opened: room.now(), window: room.now(), count: 0, kept: {},
  } satisfies Attachment);
  return new Response(null, { status: 101, webSocket: client });
}

export function fileSocketClosed(room: Room, ws: WebSocket): void {
  const s = attachment(ws);
  setReady(room, ws, undefined, true);
  relayPresence(room, presenceOf(s), goneOf(presenceOf(s)), ws);
}

export async function fileMessage(room: Room, ws: WebSocket, text: string): Promise<void> {
  if (text.length > 1024 * 1024) { ws.close(1009, "Message too big"); return; }
  let parsed: any;
  try { parsed = JSON.parse(text); } catch { ws.close(1008, "Invalid JSON"); return; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) { ws.close(1008, "Invalid message"); return; }
  let s = attachment(ws);
  if (parsed.type === "presence") {
    if (room.operations().privateVoting()) return;
    const a = await room.accessOne(s.device);
    if (a === null) { sendTo(ws, { type: "removed" }); ws.close(1008, "removed"); return; }
    if (a === undefined) return;
    s = attachment(ws);
    const from = { ...presenceOf(s), role: a.role };
    const out = receivePresence(text, from, s.kept, { limiter: room.presenceLimiter, now: room.now() });
    if (out.ok) {
      ws.serializeAttachment({ ...s, kept: out.kept });
      if (out.relay) relayPresence(room, from, out.relay, ws);
    }
    return;
  }
  const now = room.now();
  if (now - s.window >= 60_000) { s.window = now; s.count = 0; }
  s.count++;
  ws.serializeAttachment(s);
  const queued = room.queued.get(s.session) ?? 0;
  if (s.count > 60 || queued >= 8) { ws.close(1008, "Message quota exceeded"); return; }
  room.queued.set(s.session, queued + 1);
  const run = room.chain.then(() => fileStep(room, ws, parsed, text)).catch(e => {
    const quota = (e as { code?: string })?.code === "quota";
    sendTo(ws, { type: "error", code: quota ? "quota" : "invalid", message: quota ? "Cloud storage cap reached" : "Invalid file message" });
  }).finally(() => {
    const left = (room.queued.get(s.session) ?? 1) - 1;
    if (left > 0) room.queued.set(s.session, left); else room.queued.delete(s.session);
  });
  room.chain = run;
  await run;
}

async function fileStep(room: Room, ws: WebSocket, msg: any, text: string): Promise<void> {
  if (ws.readyState !== WebSocket.OPEN) return;
  let s = attachment(ws);
  const a = await room.accessOne(s.device);
  // Unknown (the Team did not answer) fails closed: nothing is written, the socket stays.
  if (a === undefined) { sendTo(ws, { type: "error", code: "busy", message: "Could not check access; your edits wait and go on their own" }); return; }
  if (a === null) { sendTo(ws, { type: "removed" }); ws.close(1008, "removed"); return; }
  if (room.row()?.state === "trash") { ws.close(1008, "File is in Trash"); return; }
  if (a.role !== s.role || a.gen !== s.gen) {
    if (a.role !== s.role) sendTo(ws, { type: "role", role: a.role });
    ws.serializeAttachment({ ...s, role: a.role, gen: a.gen, name: a.name });
    s = attachment(ws);
  }
  const core = room.fileRoom();
  const comments = room.operations();
  if (msg.type === "hello") {
    if (!room.leases.take(a.person, "messages", 1)) fail(429, "quota", "Message quota");
    if (msg.protocol !== LEGACY_FILES_PROTOCOL && msg.protocol !== FILES_PROTOCOL) {
      sendTo(ws, PAGE_BACKGROUND_UPDATE);
      ws.close(1008, PAGE_BACKGROUND_UPDATE.message);
      return;
    }
    await buildSnapshot(core);
    if (ws.readyState !== WebSocket.OPEN) return;
    const replies = core.hello({ ...room.conn(a), legacyPeer: hasLegacyPeer(room, ws) }, msg);
    for (const out of replies) sendTo(ws, out);
    if (!replies.some(out => out.type === "welcome")) {
      setReady(room, ws);
      const failure = replies.find(out => out.type === "error");
      if (failure && "code" in failure && failure.code === "update") ws.close(1008, failure.message);
      return;
    }
    const voting = supportsPrivateVoteViews(msg.capabilities);
    setReady(room, ws, { whiteboard: supportsWhiteboard(msg.capabilities), protocol: msg.protocol });
    ws.serializeAttachment({ ...attachment(ws), voting });
    const peers = comments.privateVoting() ? [] : snapshotFor(presenceOf(attachment(ws)), room.sockets("file").filter(x => x !== ws).map(x => ({ socket: presenceOf(attachment(x)), kept: attachment(x).kept })));
    if (peers.length) sendTo(ws, { type: "presence", peers });
    sendTo(ws, { type: "comments.snapshot", ...comments.snapshot(), ...(voting && comments.socialView({ id: a.person, name: a.name })) });
    return;
  }
  if (msg.type === "actions" && s.ready) {
    const out = bounded(core, () => core.submit({ ...room.conn(a), whiteboard: s.whiteboard, protocol: s.protocol, legacyPeer: hasLegacyPeer(room) }, msg, new TextEncoder().encode(text).length));
    if (out.applied.length) {
      await broadcastActions(room, out.applied);
      await changed(room);
    }
    for (const reply of out.replies) sendTo(ws, reply);
    return;
  }
  if (msg.type === "comments" && s.ready && Array.isArray(msg.ops) && msg.ops.length <= LIMITS.opsPerMessage) {
    if (!room.leases.take(a.person, "messages", 1)) fail(429, "quota", "Message quota");
    const out = await room.comments.submit(core.file, msg.ops, a, s.voting);
    sendTo(ws, { type: "comments.ack", acks: out.acks, rejected: out.rejected });
  }
}

// ---------- alarms ----------

export function fileAlarms(room: Room): Partial<Record<AlarmKind, () => Promise<void>>> {
  return {
    snapshot: async () => {
      if (!room.fileId()) return;
      const core = room.fileRoom();
      await buildSnapshot(core);
      compact(core);
      await collectGarbage(core, room.budget());
      room.lastAction = 0;
      await room.syncRow();
    },
    gc: async () => {
      if (!room.fileId()) return;
      await collectGarbage(room.fileRoom(), room.budget());
    },
    // Parts of uploads that will not complete, and imports nobody finished in a day.
    "upload-expiry": async () => {
      const row = room.row();
      if (!row) return;
      if (row.state === "importing" && Date.parse(row.created_at) + IMPORT_MS <= room.now() && !room.importing && !room.inFlight) {
        await room.fileRoom().exclusive(() => discard(room));
        return;
      }
      for (const id of room.objects.uploadsWithParts()) {
        const up = room.db.sql.exec<{ state: string; at_ms: number }>("SELECT state, at_ms FROM uploads WHERE id = ?", id).toArray()[0];
        if (!up || up.state !== "open" || room.now() - up.at_ms >= UPLOAD_GRACE_MS) room.objects.dropParts(id);
      }
      await collectGarbage(room.fileRoom(), room.budget());
      const next = room.db.sql.exec<{ at: number | null }>("SELECT MIN(at_ms) AS at FROM uploads WHERE state IN ('open', 'stored')").one().at;
      if (next !== null) await room.alarms.schedule("upload-expiry", next + UPLOAD_GRACE_MS + 60_000);
      else if (row.state === "importing") await room.alarms.schedule("upload-expiry", Date.parse(row.created_at) + IMPORT_MS + 60_000);
    },
  };
}
