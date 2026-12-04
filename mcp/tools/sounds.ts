// Sound on board motion: add_sound copies a sound file into the package and places a clip on the board's motion
// timeline, free or tied to a layer's animation; set_sound retimes, trims, fades or removes a clip. get_motion lists
// the clips with their times and render_motion can mix them into a WAV file (tools/motion.ts).
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { checkSounds } from "../../cloud/core/sounds.ts";
import { buildIndex, expand, findNode, loadDoc, resolveDocPath, type CanvasDoc, type DocNode, type Json } from "../../src/engine.ts";
import { editClip, placeClip, resolveSounds, tieClip, type SoundClip } from "../../src/page/sound-logic.js";
import { api, ensureServer, resolveFile, ToolError } from "../client.ts";
import * as S from "../schemas.ts";
import { tool } from "../tool.ts";

const enc = encodeURIComponent;
const flush = (file: string) => api<{ fileRevision?: string | null }>("POST", "/api/flush", { file }, { timeoutMs: 30_000 });

/** The board holding a node, expanded (instances drawn), and its clips on the timeline. */
export function boardSounds(doc: CanvasDoc, id: string) {
  let top: DocNode;
  try {
    const found = findNode(doc, id.split("/")[0]);
    top = found.ancestors[0] ?? found.node;
  } catch { throw new ToolError("not_found", `No node "${id}"`); }
  const root = expand(buildIndex(doc), top, []);
  return { board: String(top.id), root, stored: (Array.isArray(top.sounds) ? top.sounds : []) as unknown as SoundClip[], clips: resolveSounds(root) };
}

/** The tool answer's view of the clips: times in ms on the board's timeline. */
export const soundList = (clips: ReturnType<typeof resolveSounds>) => clips.map(c => ({
  id: c.id, name: c.name, src: c.src, at: c.at, end: c.end, trimStart: c.from, length: c.length, volume: c.volume,
  ...(c.fadeIn ? { fadeIn: c.fadeIn } : {}), ...(c.fadeOut ? { fadeOut: c.fadeOut } : {}),
  ...(c.nodeId ? { nodeId: c.nodeId } : {}), ...(c.animationId ? { animationId: c.animationId } : {}),
  ...(c.unanchored ? { unanchored: "The layer has no such animation now: the clip plays from its own start" } : {}),
}));

async function writeSounds(file: string, board: string, next: SoundClip[], expectedRevision?: string) {
  const errors: string[] = [], warnings: string[] = [];
  checkSounds(next, `board ${board}`, errors, warnings);
  if (errors.length) throw new ToolError("invalid", errors.join("; "));
  const r = await api<{ revision: string }>("POST", "/api/update", { file, id: board, ...(next.length ? { props: { sounds: next as unknown as Json } } : { props: {}, remove: ["sounds"] }), expectedRevision });
  await flush(file);
  const loaded = loadDoc(resolveDocPath(file));
  const after = boardSounds(loaded.doc, board);
  return { board, revision: r.revision, sounds: soundList(after.clips), ...(warnings.length ? { warnings } : {}) };
}

/** The board's stored clips and the revision they were read at. */
async function readBoard(file: string, nodeId: string) {
  const { fileRevision } = await flush(file);
  const loaded = loadDoc(resolveDocPath(file));
  const found = boardSounds(loaded.doc, nodeId);
  const r = await api<{ node: DocNode; revision: string }>("GET", `/api/node?file=${enc(file)}&id=${enc(found.board)}&depth=0`);
  const stored = (Array.isArray(r.node.sounds) ? r.node.sounds : []) as unknown as SoundClip[];
  return { ...found, stored, revision: r.revision ?? fileRevision ?? undefined };
}

const ms = (what: string) => z.number().min(0).max(600000).optional().describe(what);

export function register(server: McpServer) {
  tool(server, "add_sound", "Add a sound to a board's motion: the file (.mp3, .m4a, .aac, .wav, .aif, .aiff, .caf) is copied into the package and placed on the board's motion timeline. nodeId is the board (the clip plays free on the timeline) or a layer in it (the clip is tied to that layer's animation: start counts from the animation's first key and moves with it; free: true places it on the board's timeline instead). Sounds play with hover motion, the timeline and the motion preview, and render_motion mixes them (audio: true). Times are milliseconds. One undo step. Returns the board's clips with their times.", {
    file: S.file,
    nodeId: z.string().min(1).max(200).describe("The board, or a layer whose animation the sound goes with"),
    path: z.string().min(1).max(4096).describe("Absolute path of the sound file (~/ allowed)"),
    start: z.number().min(-600000).max(600000).optional().describe("Ms on the board's timeline, or after the layer's animation starts (negative: before it). Default 0"),
    animationId: z.string().min(1).max(200).optional().describe("With a layer: one of its animations to follow (default: all of them, the earliest start)"),
    free: z.boolean().optional().describe("With a layer: place the clip on the board's timeline, not tied to the layer"),
    trimStart: ms("Ms into the file where the clip starts (default 0)"),
    trimEnd: ms("Ms into the file where the clip ends (default: the file's end)"),
    volume: z.number().min(0).max(1).optional().describe("0 to 1 (default 1)"),
    fadeIn: ms("Fade in, ms"), fadeOut: ms("Fade out, ms"),
    name: z.string().min(1).max(100).optional(),
    id: z.string().min(1).max(80).regex(/^[^/]+$/).optional().describe("Clip id (default: a new one)"),
    expectedRevision: z.string().optional(),
  }, async a => {
    await ensureServer();
    const file = await resolveFile(a.file);
    const at = await readBoard(file, a.nodeId);
    if (a.expectedRevision && a.expectedRevision !== at.revision) throw new ToolError("stale_revision", "The document changed. Read it again before editing.");
    const id = a.id ?? randomUUID().slice(0, 8);
    if (at.stored.some(c => c.id === id)) throw new ToolError("invalid", `The board already has a clip "${id}". Use set_sound to change it.`);
    const layer = a.nodeId !== at.board && !a.free ? a.nodeId : undefined;
    if (a.animationId && !layer) throw new ToolError("invalid", "animationId needs nodeId to be a layer (and free not set).");
    const made = await api<{ src: string; name: string; hash: string; duration: number }>("POST", `/api/sounds/import?file=${enc(file)}`, { path: a.path }, { timeoutMs: 120_000 });
    if (a.trimStart !== undefined && a.trimStart >= made.duration) throw new ToolError("invalid", `trimStart is past the file's end (${made.duration} ms).`);
    const clip = editClip({ id, src: made.src, name: a.name ?? made.name, hash: made.hash, duration: made.duration, start: a.start ?? 0 } as SoundClip, {
      nodeId: layer, animationId: layer ? a.animationId : undefined, trimStart: a.trimStart || undefined,
      trimEnd: a.trimEnd !== undefined && a.trimEnd < made.duration ? a.trimEnd : undefined,
      volume: a.volume, fadeIn: a.fadeIn || undefined, fadeOut: a.fadeOut || undefined,
    });
    const out = await writeSounds(file, at.board, [...at.stored, clip], at.revision);
    return { id, duration: made.duration, ...out };
  });

  tool(server, "set_sound", "Change or remove a sound clip on a board's motion (add_sound adds one; get_motion lists them). Pass only what changes. at moves the clip to that time on the board's timeline; start sets its offset (from its layer's animation start when tied). nodeId ties it to a layer's animation, null plays it free; either keeps it where it plays now. Times are milliseconds. One undo step.", {
    file: S.file,
    boardId: z.string().min(1).max(200).describe("The board, or any layer in it"),
    id: z.string().min(1).max(80).describe("Clip id"),
    remove: z.boolean().optional(),
    at: ms("Ms on the board's timeline"),
    start: z.number().min(-600000).max(600000).optional(),
    nodeId: z.string().min(1).max(200).nullable().optional().describe("Layer to follow, or null to play free"),
    animationId: z.string().min(1).max(200).nullable().optional(),
    trimStart: ms("Ms into the file"), trimEnd: z.number().min(0).max(600000).nullable().optional().describe("Ms into the file; null: the file's end"),
    volume: z.number().min(0).max(1).optional(),
    fadeIn: ms("Fade in, ms"), fadeOut: ms("Fade out, ms"),
    name: z.string().min(1).max(100).optional(),
    expectedRevision: z.string().optional(),
  }, async a => {
    await ensureServer();
    const file = await resolveFile(a.file);
    const now = await readBoard(file, a.boardId);
    if (a.expectedRevision && a.expectedRevision !== now.revision) throw new ToolError("stale_revision", "The document changed. Read it again before editing.");
    const old = now.stored.find(c => c.id === a.id);
    if (!old) throw new ToolError("not_found", `No sound clip "${a.id}" on board ${now.board}.`, "get_motion lists the board's clips.");
    if (a.remove) return { removed: a.id, ...(await writeSounds(file, now.board, now.stored.filter(c => c !== old), now.revision)) };
    if (a.at !== undefined && a.start !== undefined) throw new ToolError("invalid", "Pass at or start, not both.");
    let clip: SoundClip = old;
    if (a.nodeId !== undefined || a.animationId !== undefined) {
      const nodeId = a.nodeId === undefined ? old.nodeId : a.nodeId;
      if (nodeId === now.board) throw new ToolError("invalid", "nodeId must be a layer inside the board (null plays the clip free).");
      const inside = (n: DocNode): boolean => n.id === nodeId || !!n.children?.some(inside);
      if (nodeId && !inside(now.root)) throw new ToolError("not_found", `No layer "${nodeId}" in board ${now.board}.`);
      if (a.animationId && !nodeId) throw new ToolError("invalid", "animationId needs nodeId.");
      clip = tieClip(now.root, clip, nodeId, a.animationId === undefined ? (a.nodeId === undefined ? old.animationId : undefined) : a.animationId);
    }
    if (a.at !== undefined) clip = placeClip(now.root, clip, a.at);
    clip = editClip(clip, {
      ...(a.start !== undefined && { start: a.start }), ...(a.trimStart !== undefined && { trimStart: a.trimStart || null }),
      ...(a.trimEnd !== undefined && { trimEnd: a.trimEnd }), ...(a.volume !== undefined && { volume: a.volume }),
      ...(a.fadeIn !== undefined && { fadeIn: a.fadeIn || null }), ...(a.fadeOut !== undefined && { fadeOut: a.fadeOut || null }),
      ...(a.name !== undefined && { name: a.name }),
    });
    return writeSounds(file, now.board, now.stored.map(c => c === old ? clip : c), now.revision);
  });
}
