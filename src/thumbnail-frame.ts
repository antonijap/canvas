// The file's thumbnail frame: one board whose picture is the file's card on Home and on a Cloud's file list, in place
// of the snapshot of the canvas. Saved on the board as `metadata.canvasThumbnail: true`, so it travels with the
// document (and through a Cloud) like the board's ruler guides; only one board holds it at a time.
//
// The card (apps/macos/DesignSystem/FileCard.swift) shows its picture at 1.6:1, filled and centred (a board of
// another shape is cropped to that), 220 to 340 pt wide with 12 pt rounded corners. A thumbnail board is that card
// at 480 x 300 with ruler guides 28 px in from each edge: the corners round off what is outside them at the smallest
// card.
//
// POST /api/thumbnail-frame {file, id: string | null} marks a board (null: none, back to the snapshot). One undo step.
// POST /api/thumbnail-frame {file, add: true, page?, x?, y?} adds a thumbnail board on the page and marks it.
// Both answer {ok, id, revision}.
// POST /api/thumbnail-frame {file, render: <...>/thumbnails/<name>.png, page?} draws the file's card picture there,
// 960 px wide: the thumbnail board, or without one every board of the page fitted (src/thumbnail-overview.ts).
// Answers {ok, kind: "board" | "page", id?, width, height}.

import type http from "node:http";
import path from "node:path";
import { runExport } from "./export.ts";
import { CANVAS_BG } from "./thumbnail-overview.ts";
import { readBodyText } from "./body.ts";
import { currentDoc, editDoc } from "./docwriter.ts";
import { findNode, StaleFileError, type CanvasDoc, type DocNode, type Json } from "./engine.ts";
import { joinTop, nodeDiff, propsOf, record, type NodeOp, type RecordMeta } from "./history.ts";
import { cardBoxes, clearSpot, obstacles, pageMates } from "./placement.ts";
import { keepOnPage, runStructure, type Who } from "./structure.ts";

export const KEY = "canvasThumbnail";
/** The card's picture: its shape, the board's size, and how far in from the edges the corners stop cropping. */
export const CARD = { ratio: 1.6, width: 480, height: 300, inset: 28 } as const;
/** How wide a card's picture is drawn: the widest card (340 pt) on a Retina screen, rounded up. */
export const PICTURE_WIDTH = 960;

/** The export scale that draws a board `width` wide at PICTURE_WIDTH (2x when unknown), within the export's 0.1 to 4. */
export function pictureScale(width: unknown): number {
  return typeof width === "number" && Number.isFinite(width) && width > 0 ? Math.min(4, Math.max(0.1, PICTURE_WIDTH / width)) : 2;
}

/** A card picture goes only into a thumbnails folder, as a PNG. */
export function validPicturePath(p: unknown): p is string {
  return typeof p === "string" && path.isAbsolute(p) && p.endsWith(".png") && path.basename(path.dirname(p)) === "thumbnails" && !p.split(path.sep).includes("..");
}

const isObj = (v: unknown): v is Record<string, Json> => !!v && typeof v === "object" && !Array.isArray(v);
const isBoard = (n: DocNode | undefined) => !!n && n.type === "frame";
const marked = (n: DocNode) => isObj(n.metadata) && n.metadata[KEY] === true;

/** The id of the board marked as the file's thumbnail, or null. A hidden board does not count. */
export function thumbnailFrameOf(doc: Pick<CanvasDoc, "children">): string | null {
  const n = (doc.children ?? []).find((c) => isBoard(c) && c.enabled !== false && marked(c));
  return n ? String(n.id) : null;
}

/** A board's metadata with or without the mark, every other key kept; null when nothing would be left. */
export function withThumbnail(metadata: Json | undefined, on: boolean): Json | null {
  const m: Record<string, Json> = isObj(metadata) ? { ...metadata } : {};
  if (on) {
    if (typeof m.type !== "string") m.type = "canvas";
    m[KEY] = true;
  } else delete m[KEY];
  const keys = Object.keys(m);
  if (!keys.length || (keys.length === 1 && m.type === "canvas")) return null;
  return m;
}

/** The ruler guides of a thumbnail board: the safe area inside the card's rounded corners. */
export function safeGuides(width: number = CARD.width, height: number = CARD.height, inset: number = CARD.inset): { axis: "x" | "y"; at: number }[] {
  return [
    { axis: "x", at: inset }, { axis: "x", at: width - inset },
    { axis: "y", at: inset }, { axis: "y", at: height - inset },
  ];
}

/** A new thumbnail board: the card's size, white, the safe area marked, already the file's thumbnail. */
export function thumbnailBoard(name = "Thumbnail", at: { x?: number; y?: number } = {}): DocNode {
  return {
    type: "frame", name, ...(at.x !== undefined ? { x: at.x } : {}), ...(at.y !== undefined ? { y: at.y } : {}),
    width: CARD.width, height: CARD.height, fill: "#FFFFFF", clip: true, layout: "none", children: [],
    metadata: { type: "canvas", [KEY]: true, canvasGuides: safeGuides() },
  };
}

/**
 * Mark `id` as the thumbnail (null: unmark every board) in `doc`, in place. Returns the boards it changed with their
 * props before and after. Throws when `id` is not a board.
 */
export function markThumbnail(doc: CanvasDoc, id: string | null): NodeOp[] {
  if (id !== null) checkBoard(doc, id);
  const ops: NodeOp[] = [];
  for (const n of doc.children) {
    const want = id !== null && String(n.id) === id;
    if (marked(n) === want) continue;
    const before = propsOf(n);
    const m = withThumbnail(n.metadata, want);
    if (m === null) delete n.metadata;
    else n.metadata = m;
    ops.push(nodeDiff(String(n.id), before, propsOf(n)));
  }
  return ops;
}

/** Throws unless `id` is a board (a top-level frame) of `doc`. */
export function checkBoard(doc: Pick<CanvasDoc, "children">, id: string): void {
  const n = doc.children.find((c) => String(c.id) === id);
  if (isBoard(n)) return;
  let inside = !!n;
  // A layer inside a board is not a board: say so rather than "not found".
  if (!inside) try { findNode(doc as CanvasDoc, id); inside = true; } catch { /* not in the file */ }
  if (!inside) throw new ThumbnailError(404, "not_found", `No board "${id}" in the file`);
  throw new ThumbnailError(422, "invalid", `"${id}" is not a board: only a top-level frame can be the thumbnail`);
}

export class ThumbnailError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Mark (or clear) the thumbnail board of a document on disk: one write, one undo step (joined to `join` when given). */
export async function setThumbnailFrame(docFile: string, id: string | null, who: Who, join?: RecordMeta | null): Promise<{ revision?: string; changed: boolean }> {
  const doc = currentDoc(docFile).doc as CanvasDoc;
  const touches = doc.children.filter((n) => marked(n) || String(n.id) === id).map((n) => String(n.id));
  if (id !== null) checkBoard(doc, id);
  let ops: NodeOp[] = [];
  const { write } = await editDoc(docFile, { touches }, (d) => { ops = markThumbnail(d, id); });
  if (!ops.length) return { revision: write.revision, changed: false };
  const label = id === null ? "Clear thumbnail" : "Set thumbnail";
  record(docFile, ops, { ...(join ?? { label, source: who.source, session: who.session }), edit: write.edit, ...write.history }, write.revision);
  return { revision: write.revision, changed: true };
}

/** Add a thumbnail board on a page (right of what is there, clear of other boards and cards) and make it the thumbnail. */
export async function addThumbnailBoard(docFile: string, opts: { page?: string; x?: number; y?: number }, who: Who): Promise<{ id: string; revision?: string }> {
  const doc = currentDoc(docFile).doc as CanvasDoc;
  const before = doc.children.map((n) => String(n.id));
  const mates = pageMates(docFile, doc as never, { page: opts.page });
  const boards = obstacles(doc as never, new Set(), mates.boards, {});
  const others = [...boards, ...cardBoxes(docFile, mates.page, mates.first)];
  const want = {
    x: opts.x ?? (boards.length ? Math.max(...boards.map((o) => o.x + o.w)) + 40 : 0),
    y: opts.y ?? (boards.length ? Math.min(...boards.map((o) => o.y)) : 0),
    w: CARD.width, h: CARD.height,
  };
  const spot = clearSpot(want, others);
  const body = { file: docFile, op: "add" as const, nodes: [thumbnailBoard("Thumbnail", { x: spot.x, y: spot.y })], place: { parent: null }, ...(mates.page ? { page: mates.page } : {}) };
  const r = await runStructure(docFile, body, who);
  const id = r.select[0];
  await keepOnPage(docFile, body, before);
  // The board came marked: the mark leaves any other board in the same undo step.
  const join = joinTop(docFile);
  const m = await setThumbnailFrame(docFile, id, who, join ?? { label: "Add thumbnail board", source: who.source, session: who.session });
  return { id, revision: m.revision ?? r.revision };
}

/** Draw the file's card picture into `out`: its thumbnail board, else the page's boards fitted. */
export async function renderCard(docFile: string, out: string, deps: Pick<ThumbnailDeps, "port" | "page">, pageId?: string): Promise<{ kind: "board" | "page"; id?: string; width: number; height: number }> {
  const doc = currentDoc(docFile).doc as CanvasDoc;
  const id = thumbnailFrameOf(doc);
  if (id) {
    const scale = pictureScale(doc.children.find((n) => String(n.id) === id)?.width);
    const r = await runExport(deps.port(), docFile, { file: docFile, ids: [id], format: "png", scale, path: out, items: [{ id, format: "png", scale }] }, 30_000);
    return { kind: "board", id, width: r.files[0]?.width ?? 0, height: r.files[0]?.height ?? 0 };
  }
  const page = deps.page(docFile, pageId);
  const r = await runExport(deps.port(), docFile, { file: docFile, ids: [], format: "png", path: out, items: [], overview: { boards: page.boards ?? [], background: page.background ?? CANVAS_BG, width: PICTURE_WIDTH } }, 30_000);
  return { kind: "page", width: r.files[0]?.width ?? 0, height: r.files[0]?.height ?? 0 };
}

export type ThumbnailDeps = {
  prime: (file: string) => Promise<void>;
  docFileOf: (file: string) => string;
  port: () => number;
  /** A page's boards (null: the file's pages are implicit, every board) and its colour; the first page when `id` is not one. */
  page: (docFile: string, id?: string) => { boards: string[] | null; background?: string };
  written: (docFile: string, revision: string | undefined, by: "mcp" | "inspector", ids: string[], label: string) => void;
};

export async function handleThumbnailRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL, deps: ThumbnailDeps): Promise<boolean> {
  if (url.pathname !== "/api/thumbnail-frame") return false;
  const reply = (status: number, v: unknown) => {
    res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(JSON.stringify(v));
  };
  try {
    if (req.method === "GET") {
      const file = url.searchParams.get("file");
      if (!file) return reply(400, { error: "file is required", code: "invalid" }), true;
      await deps.prime(file);
      return reply(200, { id: thumbnailFrameOf(currentDoc(deps.docFileOf(file)).doc as CanvasDoc), card: CARD }), true;
    }
    if (req.method !== "POST" || req.headers["x-canvas"] !== "1") return reply(403, { error: "forbidden", code: "forbidden" }), true;
    const raw = await readBodyText(req, 10_000);
    if (raw === null) return reply(413, { error: "too large", code: "invalid" }), true;
    const b = JSON.parse(raw || "{}") as { file?: unknown; id?: unknown; add?: unknown; page?: unknown; x?: unknown; y?: unknown; render?: unknown };
    if (typeof b.file !== "string" || !b.file) return reply(400, { error: "file is required", code: "invalid" }), true;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    await deps.prime(b.file);
    const docFile = deps.docFileOf(b.file);
    const by = req.headers["x-canvas-source"] === "mcp" ? "mcp" : "inspector";
    const who: Who = { source: by === "mcp" ? "mcp" : "user", session: String(req.headers["x-canvas-session"] ?? "").slice(0, 80) || undefined };
    if (b.render !== undefined) {
      if (!validPicturePath(b.render)) return reply(400, { error: "render must be an absolute .png path in a thumbnails folder", code: "invalid" }), true;
      const r = await renderCard(docFile, b.render, deps, typeof b.page === "string" && b.page ? b.page : undefined);
      return reply(200, { ok: true, ...r }), true;
    }
    if (b.add === true) {
      const r = await addThumbnailBoard(docFile, { page: typeof b.page === "string" && b.page ? b.page : undefined, x: num(b.x), y: num(b.y) }, who);
      deps.written(docFile, r.revision, by, [r.id], "Add thumbnail board");
      return reply(200, { ok: true, id: r.id, revision: r.revision, width: CARD.width, height: CARD.height }), true;
    }
    if (b.id !== null && (typeof b.id !== "string" || !b.id)) return reply(400, { error: "id must be a board id, or null to clear the thumbnail", code: "invalid" }), true;
    const id = b.id as string | null;
    const r = await setThumbnailFrame(docFile, id, who);
    if (r.changed) deps.written(docFile, r.revision, by, id ? [id] : [], id ? "Set thumbnail" : "Clear thumbnail");
    return reply(200, { ok: true, id, changed: r.changed, revision: r.revision }), true;
  } catch (e) {
    if (e instanceof ThumbnailError) return reply(e.status, { error: e.message, code: e.code }), true;
    if (e instanceof StaleFileError) return reply(409, { error: (e as Error).message, code: "stale_revision" }), true;
    if (e instanceof SyntaxError) return reply(400, { error: "The request body must be JSON", code: "invalid" }), true;
    const ex = e as { status?: unknown; code?: unknown };
    if (e instanceof Error && typeof ex.status === "number" && typeof ex.code === "string") return reply(ex.status, { error: e.message, code: ex.code }), true;
    return reply(422, { error: (e as Error).message, code: "failed" }), true;
  }
}
