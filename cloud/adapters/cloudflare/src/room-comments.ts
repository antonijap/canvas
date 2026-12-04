// Comments in a Room: a file's comments and a comments-only document's (/v1/docs), both on cloud/core/operations.ts
// over the Room's SQLite; the guest path for share links (RoomPort.guestComment) and the Room's mirror of its shares
// (share_links), so a late guest comment fails the generation check without a call to the Share object.

import { LIMITS, PER_VOTE_DESIGN, PROTOCOL_VERSION, supportsPrivateVoteViews, voteRoomCapabilities, type Applied, type ServerMessage } from "../../../protocol.ts";
import type { GuestMoveInput, GuestPin, GuestRoomReceipt, GuestThreadInput } from "../../../protocol-share.ts";
import { voteDesignForTree } from "../../../core/votes.ts";
import type { OpResult } from "../../../core/operations.ts";
import { attachment, sendTo, type Attachment, type Room } from "./room.ts";
import { failure, HttpError, sinceValue } from "./http.ts";
import type { Me, Port, ShareMirror } from "./ports.ts";

export class CommentRooms {
  private readonly room: Room;
  constructor(room: Room) {
    this.room = room;
    room.db.sql.exec("CREATE TABLE IF NOT EXISTS share_links (id TEXT PRIMARY KEY, gen INTEGER NOT NULL, active INTEGER NOT NULL, comments INTEGER NOT NULL)");
  }

  // ---------- shares ----------

  setShare(m: ShareMirror): void {
    // A mirror never goes back in generation; a disabled share stays disabled at its generation.
    this.room.db.sql.exec(`INSERT INTO share_links (id, gen, active, comments) VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET gen = excluded.gen, active = excluded.active, comments = excluded.comments
      WHERE excluded.gen >= share_links.gen AND NOT (share_links.active = 0 AND excluded.gen = share_links.gen AND excluded.active = 1)`,
      m.id, m.gen, m.active ? 1 : 0, m.comments ? 1 : 0);
  }
  disableShare(id: string, gen: number): void {
    this.room.db.sql.exec(`INSERT INTO share_links (id, gen, active, comments) VALUES (?, ?, 0, 0)
      ON CONFLICT(id) DO UPDATE SET active = 0, comments = 0, gen = MAX(share_links.gen, excluded.gen)`, id, gen);
  }
  mirror(id: string): ShareMirror | null {
    const r = this.room.db.sql.exec<{ id: string; gen: number; active: number; comments: number }>("SELECT id, gen, active, comments FROM share_links WHERE id = ?", id).toArray()[0];
    return r ? { id: r.id, gen: r.gen, active: !!r.active, comments: !!r.comments } : null;
  }

  async guest(gen: number, input: GuestThreadInput): Promise<Port<{ receipt: GuestRoomReceipt; entries: Applied[] }>> {
    const allowed = () => {
      const row = this.room.row();
      const m = input && typeof input === "object" ? this.mirror(String(input.shareId)) : null;
      return row && row.state === "live" && m && m.active && m.comments && m.gen === gen ? row : null;
    };
    const row = allowed();
    if (!row) return { error: "gone", message: "This link no longer takes comments", status: 404 };
    // Checked again inside the write: a stop sharing may land while the ids are hashed.
    const out = await this.room.operations().submitGuest(row.id, input, () => allowed()?.id === row.id);
    if (!out.ok && out.code === "not_found") return { error: "gone", message: out.message, status: 404 };
    if (!out.ok) return { error: out.code, message: out.message, status: out.code === "quota" ? 429 : out.code === "conflict" ? 409 : 400 };
    if (out.entries.length) await this.broadcast(out.entries);
    return { receipt: out.receipt, entries: out.entries };
  }

  async guestMove(gen: number, input: GuestMoveInput): Promise<Port<{ entries: Applied[] }>> {
    const allowed = () => {
      const row = this.room.row();
      const m = input && typeof input === "object" ? this.mirror(String(input.shareId)) : null;
      return row && row.state === "live" && m && m.active && m.comments && m.gen === gen ? row : null;
    };
    const row = allowed();
    if (!row) return { error: "gone", message: "This link no longer takes comments", status: 404 };
    const out = await this.room.operations().moveGuest(row.id, input, () => allowed()?.id === row.id);
    if (!out.ok) return { error: out.code, message: out.message, status: out.code === "not_found" ? 404 : out.code === "quota" ? 429 : out.code === "conflict" ? 409 : 400 };
    if (out.entries.length) await this.broadcast(out.entries);
    return { entries: out.entries };
  }
  async guestPins(gen: number, shareId: string, nonces: string[]): Promise<Port<GuestPin[]>> {
    const row = this.room.row(), m = this.mirror(String(shareId));
    if (!row || row.state !== "live" || !m || !m.active || m.gen !== gen) return { error: "gone", message: "This link is not live", status: 404 };
    return this.room.operations().guestAnchors(shareId, nonces);
  }

  // ---------- broadcast ----------

  /** Applied comment entries to every ready socket still allowed in (file sockets get comments.applied). */
  async broadcast(entries: Applied[]): Promise<void> {
    if (!entries.length) return;
    const ops = this.room.operations();
    const changed = entries.some(e => e.op.kind === "vote.changed");
    const sockets = await this.room.recheck();
    for (const ws of sockets) {
      const s = attachment(ws);
      if (!s.ready) continue;
      const social = changed && s.voting ? ops.socialView({ id: s.person, name: s.name }) : {};
      sendTo(ws, s.kind === "file" ? { type: "comments.applied", entries, ...social } : { type: "applied", entries, ...social } satisfies ServerMessage);
    }
  }

  /** Ops from a member of a file or a document, after the caller's access was checked. */
  async submit(doc: string, ops: unknown[], who: { person: string; name: string; role: Me["role"] }, voting: boolean, members: { id: string; name: string }[] = [], importing = false): Promise<OpResult> {
    const leases = importing ? this.room.importLeases : this.room.leases;
    const allowance = leases.take(who.person, "ops", Math.max(1, ops.length)) ? ops.length : 0;
    const comments = this.room.operations();
    const core = this.room.fileId() ? this.room.fileRoom() : null;
    let out: OpResult;
    try {
      out = comments.submit(doc, ops, { email: who.name, name: who.name, id: who.person }, who.role, allowance, members,
        voting ? (core ? voteDesignForTree(core.tree) : true) : undefined);
    } catch (e) {
      if (!(e instanceof Error) || !("code" in e) || (e as { code: unknown }).code !== "quota") throw e;
      const rejected = ops.flatMap(op => op && typeof op === "object" && "opId" in op && typeof op.opId === "string"
        ? [{ opId: op.opId, code: "storage_quota" as const, message: e.message }] : []);
      out = { acks: [], entries: [], rejected };
    }
    await this.room.scheduleVotes();
    if (out.entries.length) await this.broadcast(out.entries);
    return out;
  }

  // ---------- comments-only documents ----------

  async read(doc: string, since: number, me?: Me) {
    const ops = this.room.operations();
    const data = ops.read(since);
    await this.room.scheduleVotes();
    return { ...data, ...(me && ops.socialView({ id: me.id, name: me.name })) };
  }
  async submitDoc(doc: string, ops: unknown[], me: Me, voting: boolean, members: { id: string; name: string }[]) {
    if (ops.length > LIMITS.opsPerMessage) throw new HttpError(429, "quota", "Too many ops in one message");
    const a = await this.room.accessOne(me.device);
    if (a === undefined) throw new HttpError(503, "busy", "Could not check access; try again");
    if (a === null) throw new HttpError(401, "unauthenticated", "This device was removed");
    const out = await this.submit(doc, ops, { person: a.person, name: a.name, role: a.role }, voting, members);
    return { acks: out.acks, rejected: out.rejected };
  }
  async voteDesign(me: Me, value: unknown): Promise<boolean | "forbidden"> {
    const a = await this.room.accessOne(me.device);
    if (!a || (a.role !== "owner" && a.role !== "editor")) return "forbidden";
    return this.room.operations().setVoteDesign(value);
  }
}

// ---------- comments-only document sockets (port of mac/host.ts onUpgrade and onMessage) ----------

const SOCKETS_PER_ROOM = 256;

export async function docSocket(room: Room, request: Request, me: Me): Promise<Response> {
  const doc = /^\/v1\/docs\/([^/]+)\/socket$/.exec(new URL(request.url).pathname)?.[1] ?? "";
  const all = room.sockets();
  if (all.length >= SOCKETS_PER_ROOM) return failure(503, "busy", "This room is full");
  const mine = room.sockets("doc").filter(ws => attachment(ws).person === me.id).sort((a, b) => attachment(a).opened - attachment(b).opened);
  while (mine.length >= LIMITS.socketsPerUserPerDoc) mine.shift()!.close(1008, "Socket limit reached");
  const pair = new WebSocketPair();
  const [client, server] = [pair[0], pair[1]];
  room.state.acceptWebSocket(server, [me.device, me.id]);
  server.serializeAttachment({
    kind: "doc", doc, person: me.id, device: me.device, name: me.name, role: me.role, gen: me.gen, ready: false, protocol: PROTOCOL_VERSION,
    whiteboard: false, voting: false, session: crypto.randomUUID(), opened: room.now(), window: room.now(), count: 0, kept: {},
  } satisfies Attachment);
  return new Response(null, { status: 101, webSocket: client });
}

export async function docMessage(room: Room, ws: WebSocket, text: string): Promise<void> {
  const send = (m: ServerMessage) => sendTo(ws, m);
  let s = attachment(ws);
  try {
    const now = room.now();
    if (now - s.window >= 60_000) { s.window = now; s.count = 0; }
    s.count++;
    ws.serializeAttachment(s);
    if (s.count > 60 || text.length > 8 * 1024 * 1024) {
      send({ type: "error", code: "quota", message: "Too many messages in one minute" });
      ws.close(1008, "Message quota exceeded");
      return;
    }
    // Who this is now: a removed device or a lower role closes the socket before anything is read.
    const kept = await room.recheck();
    if (!kept.includes(ws)) return;
    s = attachment(ws);
    let message: any;
    try { message = JSON.parse(text); } catch { throw new HttpError(400, "invalid", "Invalid JSON"); }
    if (!message || typeof message !== "object") throw new HttpError(400, "invalid", "Message required");
    const ops = room.operations();
    if (message.type === "hello") {
      if (message.protocol !== PROTOCOL_VERSION) {
        send({ type: "error", code: "version", message: "Unsupported protocol" });
        ws.close(1008, "Unsupported protocol");
        return;
      }
      if (message.doc !== s.doc) throw new HttpError(400, "invalid", "Document does not match the room");
      const since = sinceValue(message.since);
      const voting = supportsPrivateVoteViews(message.capabilities);
      const data = ops.read(since);
      const me = { id: s.person, email: s.name, name: s.name };
      send({ type: "welcome", protocol: PROTOCOL_VERSION, server: room.bindings.SERVER_VERSION, role: s.role, me, seq: data.seq, serverTime: room.iso(),
        capabilities: [...voteRoomCapabilities(voting), ...(voting ? [PER_VOTE_DESIGN] : [])], ...(voting && ops.socialView(me)), ...("threads" in data ? { threads: data.threads } : {}) });
      if ("entries" in data && data.entries.length) send({ type: "applied", entries: data.entries });
      ws.serializeAttachment({ ...s, ready: true, voting });
      await room.scheduleVotes();
      return;
    }
    if (message.type !== "ops" || !s.ready) throw new HttpError(400, "invalid", "Send hello before ops");
    if (!Array.isArray(message.ops)) throw new HttpError(400, "invalid", "ops must be a list");
    if (message.ops.length > LIMITS.opsPerMessage) throw new HttpError(429, "quota", "Too many ops in one message");
    const members = await room.team().members().catch(() => []);
    const result = await room.comments.submit(s.doc, message.ops, { person: s.person, name: s.name, role: s.role }, s.voting, members);
    for (const ack of result.acks) send({ type: "ack", ...ack });
    if (result.rejected.length) send({ type: "reject", rejected: result.rejected });
  } catch (e) {
    const f = e instanceof HttpError ? e : null;
    send({ type: "error", code: (f?.code ?? "server") as never, message: f?.message ?? "Could not process message" });
  }
}
