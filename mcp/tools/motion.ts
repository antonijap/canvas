import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { checkMotion, normalizeMotionFallbacks, UPDATE_MOTION_HOST } from "../../cloud/core/motion.ts";
import { buildIndex, expand, findNode, layoutBoxes, loadDoc, resolveDocPath, revisionOf, stateHashOf, type CanvasDoc, type DocNode, type Json } from "../../src/engine.ts";
import { motionFields, motionReport } from "../../src/doc/motion-report.ts";
import { api, cmd, ensureServer, resolveFile, ToolError } from "../client.ts";
import { renderNode } from "../render.ts";
import * as S from "../schemas.ts";
import { Raw, tool } from "../tool.ts";
import { boardSounds, soundList } from "./sounds.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mixBoardSounds } from "../../src/sounds.ts";

type Animation = { id: string; tracks: { delay?: number; keys?: { t: number; v: number }[] }[] };
const enc = encodeURIComponent;
const storedMotion = (node: DocNode) => (Array.isArray(node.motion) ? node.motion : []) as unknown as Animation[];
const flush = (file: string) => api<{ fileRevision?: string | null }>("POST", "/api/flush", { file }, { timeoutMs: 30_000 });

export function mergeMotion(existing: Animation[], incoming: Animation[], remove: string[], delay: number): Animation[] {
  const next = new Map(existing.map(a => [a.id, a]));
  for (const id of remove) next.delete(id);
  for (const a of incoming) {
    next.set(a.id, delay ? { ...a, tracks: a.tracks.map(t => {
      if (!t.keys) return { ...t, delay: (t.delay ?? 0) + delay };
      if (t.keys.at(-1)!.t + delay > 60000) {
        throw new ToolError("invalid", `Animation ${JSON.stringify(a.id)}: stagger of ${delay} ms puts a keyframe past 60000 ms.`);
      }
      return { ...t, keys: t.keys.map(key => ({ ...key, t: key.t + delay })) };
    }) } : a);
  }
  return [...next.values()];
}

/** What the app plays on the boards holding these layers: playback, skipped layers with reasons. */
export function boardsMotion(doc: CanvasDoc, path: string, ids: string[]) {
  const tops = new Map<string, DocNode>();
  for (const id of ids) {
    try {
      const found = findNode(doc, id.split("/")[0]);
      const top = found.ancestors[0] ?? found.node;
      tops.set(String(top.id), top);
    } catch { /* a missing layer is reported by the caller */ }
  }
  const index = buildIndex(doc);
  const roots = [...tops.values()].map(top => expand(index, top, []));
  if (!roots.length) return { playback: "none", skipped: [] };
  try {
    const boxes = layoutBoxes(roots, { doc, file: path });
    const reports = roots.map(root => motionReport(root, boxes));
    const modes = new Set(reports.map(r => r.playback).filter(Boolean));
    return motionFields({
      playback: modes.has("redraw") ? "redraw" : modes.has("lift") ? "lift" : null,
      skipped: reports.flatMap(r => r.skipped),
      redrawBecause: reports.flatMap(r => r.redrawBecause),
    });
  } catch (e) {
    return { playbackUnknown: `Could not lay the board out to check playback: ${(e as Error).message}` };
  }
}

const motionHint = "skipped lists layers that stay still in the app, with the reason; playback redraw means the board is drawn again each frame (it plays, at a higher cost).";

export function register(server: McpServer) {
  tool(server, "set_motion", "Add or replace a layer's animations by id, or remove animation ids. nodeIds are in stagger order. Stagger offsets each track's delay or key times in milliseconds per layer. One undo step. Read get_recipe with topic motion for examples. The answer says how the app plays it: " + motionHint, {
    file: S.file,
    nodeIds: z.array(z.string().min(1)).min(1).max(256),
    animations: S.motionAnimations.optional(),
    remove: z.array(z.string().min(1)).min(1).max(4).optional(),
    stagger: z.number().min(0).max(10000).optional(),
    expectedRevision: z.string().optional(),
  }, async a => {
    await ensureServer();
    if (!a.animations?.length && !a.remove?.length) throw new ToolError("invalid", "Pass animations or remove ids.");
    const errors: string[] = [], warnings: string[] = [];
    if (a.animations) checkMotion(a.animations, "animations", errors);
    if (errors.length) throw new ToolError("invalid", errors.join("; "));
    const file = await resolveFile(a.file);
    const ids = [...new Set<string>(a.nodeIds)];
    const each: Record<string, { motion: Json }> = Object.create(null);
    let revision: string | undefined;
    for (let index = 0; index < ids.length; index++) {
      const id = ids[index];
      const r = await api<{ node: DocNode; resolved?: DocNode; revision: string }>("GET", `/api/node?file=${enc(file)}&id=${enc(id)}&depth=0`);
      revision ??= a.expectedRevision ?? r.revision;
      if (revision !== r.revision) throw new ToolError("stale_revision", "The document changed. Read it again before editing.");
      const merged = mergeMotion(storedMotion(r.resolved ?? r.node), (a.animations ?? []) as unknown as Animation[], a.remove ?? [], index * (a.stagger ?? 0));
      const values = normalizeMotionFallbacks(merged as unknown as Json);
      checkMotion(values, `node ${id}`, errors, warnings);
      each[id] = { motion: values };
    }
    if (errors.length) throw new ToolError("invalid", errors.join("; "));
    const r = await api<{ revision: string; cloud?: { actionId: string; status: "pending" } }>("POST", "/api/update", { file, ids, props: {}, each, expectedRevision: revision });
    await flush(file);
    const loaded = loadDoc(resolveDocPath(file));
    const plays = boardsMotion(loaded.doc, loaded.path, ids);
    return { nodeIds: ids, revision: r.revision, counts: ids.map(id => (each[id].motion as Json[]).length), cloud: r.cloud, ...plays, ...(warnings.length ? { warnings } : {}) };
  });
  tool(server, "get_motion", "List animations on a layer or, for a board, on every animated layer inside it. Includes reserved triggers and any older-host motion refusals for the file. " + motionHint, {
    file: S.file,
    nodeId: z.string().min(1),
  }, async a => {
    await ensureServer();
    const file = await resolveFile(a.file);
    const { fileRevision } = await flush(file);
    const loaded = loadDoc(resolveDocPath(file)), doc = loaded.doc;
    if (fileRevision && revisionOf(stateHashOf(loaded)) !== fileRevision) throw new ToolError("stale_revision", "The document changed. Read it again.");
    const id = a.nodeId;
    let node: DocNode, board = false;
    try {
      const entry = findNode(doc, id.split("/")[0]);
      node = expand(buildIndex(doc), entry.node);
      board = !entry.parent && !id.includes("/");
      if (id.includes("/")) {
        const find = (n: DocNode): DocNode | undefined => n.id === id ? n : n.children?.map(find).find(Boolean);
        const match = find(node);
        if (!match) throw new Error("Missing node");
        node = match;
      }
    } catch { throw new ToolError("not_found", `No node "${id}"`); }
    const nodes: { id?: string; animations: Animation[] }[] = [];
    const warnings: string[] = [];
    const visit = (n: DocNode) => {
      const animations = storedMotion(n);
      if (animations.length) {
        nodes.push({ id: n.id, animations });
        checkMotion(animations, `node ${n.id}`, [], warnings);
      }
      if (board) n.children?.forEach(visit);
    };
    visit(node);
    const info = await api<{ refused: { id: string; message: string }[] } | null>("GET", `/api/cloud/files/info?file=${enc(file)}`);
    const cloudRefusals = info?.refused.filter(r => r.message === UPDATE_MOTION_HOST);
    const plays = nodes.length ? boardsMotion(doc, loaded.path, [id]) : {};
    if (Array.isArray(plays.skipped) && !board) plays.skipped = plays.skipped.filter(s => nodes.some(n => n.id === s.id));
    // A board lists all its sound clips; a layer the clips tied to its animation.
    const clips = soundList(boardSounds(doc, id).clips).filter(c => board || c.nodeId === id);
    return { nodeId: id, revision: fileRevision, nodes, count: nodes.reduce((n, r) => n + r.animations.length, 0), ...plays, ...(clips.length ? { sounds: clips } : {}), ...(warnings.length ? { warnings } : {}),
      ...(cloudRefusals?.length ? { cloudRefusals } : {}) };
  }, { readOnlyHint: true });
  tool(server, "play_motion", "Play a board's motion once in the open window, as its play button or Space does, or stop it. nodeId is the board or any layer in it. The board must be in view (fit_view). Use render_motion to look at frames yourself.", {
    file: S.file,
    client: S.client,
    nodeId: z.string().min(1).max(200),
    stop: z.boolean().optional(),
  }, async a => (await cmd({ op: "motion", args: { id: a.nodeId, stop: a.stop }, client: a.client, file: a.file })).result);
  tool(server, "render_motion", "Render a motion filmstrip as PNG using explicit times in milliseconds. Fits layout once and then poses each frame. Uses the selected node's resting box as the crop. Shows only what the app plays: skipped layers stay at rest and are listed with the reason. The answer lists the board's sound clips with their times and, per frame, the clips sounding then; audio: true also mixes the clips (volume, trims, fades) into a stereo WAV file from 0 ms to the last frame or the last clip's end, whichever is later, and returns its path.", {
    file: S.file,
    nodeId: z.string().min(1),
    t: z.number().min(0).max(3600000).optional(),
    frames: z.array(z.number().min(0).max(3600000)).min(1).max(12).optional(),
    audio: z.boolean().optional().describe("Mix the board's sound clips into a WAV file"),
    audioPath: z.string().min(1).max(4096).optional().describe("Absolute .wav path for the mix (default: a file in the temporary folder)"),
  }, async a => {
    if (a.t !== undefined && a.frames) throw new ToolError("invalid", "Pass t or frames.");
    await ensureServer();
    const file = await resolveFile(a.file);
    const times = a.frames ?? (a.t === undefined ? [0, 60, 120, 180, 240, 300] : [a.t]);
    const r = await renderNode({ file, id: a.nodeId, motionTimes: times, settle: async () => (await flush(file)).fileRevision });
    const loaded = loadDoc(resolveDocPath(file));
    const found = boardSounds(loaded.doc, a.nodeId);
    const sound: Record<string, unknown> = {};
    if (found.clips.length) {
      sound.sounds = soundList(found.clips);
      sound.soundsAt = times.map((t: number) => ({ t, clips: found.clips.filter(c => t >= c.at && t < c.end).map(c => c.id) }));
    }
    if (a.audio) {
      if (!found.clips.length) throw new ToolError("invalid", "The board has no sound clips to mix.", "Add one with add_sound.");
      const out = a.audioPath ? path.resolve(a.audioPath.replace(/^~(?=\/)/, os.homedir())) : path.join(os.tmpdir(), "canvas-motion-audio", `${found.board.replace(/[^\w-]/g, "_")}.wav`);
      if (!out.endsWith(".wav")) throw new ToolError("invalid", "audioPath must end in .wav");
      const mix = await mixBoardSounds(loaded.path, found.root, Math.max(...times, ...found.clips.map(c => c.end)));
      await fs.promises.mkdir(path.dirname(out), { recursive: true });
      await fs.promises.writeFile(out, mix.wav);
      Object.assign(sound, { audioFile: out, audioMs: Math.round(mix.end), ...(mix.missing.length ? { missingSounds: mix.missing } : {}) });
    }
    return new Raw([{ type: "image", data: r.image.toString("base64"), mimeType: r.mime },
      { type: "text", text: JSON.stringify({ nodeId: r.id, frames: times, ...(r.motion ? motionFields(r.motion) : {}), ...sound, warnings: r.warnings.slice(0, 10) }) }]);
  }, { readOnlyHint: true });
}
