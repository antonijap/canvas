// Sound on a board's motion, the pure part shared by the page, the server, the agent tools and the tests.
// A board keeps its clips in `sounds` (times in milliseconds):
//   { id, src, name?, hash?, duration?, start, trimStart?, trimEnd?, volume?, fadeIn?, fadeOut?, nodeId?, animationId? }
// src names a file in the package's media folder. duration is the file's length. A clip plays the file from trimStart
// to trimEnd (default: the end). start is its time on the timeline; with nodeId it is an offset from the start of
// that layer's animation (animationId: one of its animations, else all of them), so the sound moves with it.
import { motionTrackKeys } from "./motion-logic.js";

export const SOUND_TYPES = { ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".aif": "audio/aiff", ".aiff": "audio/aiff", ".caf": "audio/x-caf" };
export const MAX_SOUNDS = 16;
export const MAX_SOUND_MS = 600000;
const finite = (v, fallback) => (typeof v === "number" && Number.isFinite(v) ? v : fallback);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/** The time a layer's animation starts: its earliest key, or null when the layer has none (or is gone). */
export function animationStart(root, nodeId, animationId) {
  let found = null;
  const visit = node => {
    if (found !== null || !node || typeof node !== "object") return;
    if (node.id === nodeId) {
      let start = Infinity;
      for (const a of Array.isArray(node.motion) ? node.motion : []) {
        if (!a || (animationId && a.id !== animationId) || !Array.isArray(a.tracks)) continue;
        for (const track of a.tracks) {
          if (!track || typeof track.prop !== "string") continue;
          const keys = motionTrackKeys(track, finite(node.opacity, 1));
          if (Number.isFinite(keys[0]?.t)) start = Math.min(start, keys[0].t);
        }
      }
      found = Number.isFinite(start) ? start : -1;
      return;
    }
    for (const child of Array.isArray(node.children) ? node.children : []) visit(child);
  };
  visit(root);
  return found === null || found < 0 ? null : found;
}

/**
 * The board's clips on the timeline: at (ms on the timeline), from (ms into the file), length (ms played), end,
 * gain and fades. A clip tied to a layer without that animation plays from its own start, with `unanchored` set.
 */
export function resolveSounds(root) {
  const clips = [];
  for (const clip of Array.isArray(root?.sounds) ? root.sounds.slice(0, MAX_SOUNDS) : []) {
    if (!clip || typeof clip.src !== "string" || !clip.src || typeof clip.id !== "string") continue;
    const from = clamp(finite(clip.trimStart, 0), 0, MAX_SOUND_MS);
    const duration = finite(clip.duration, null);
    const stop = finite(clip.trimEnd, duration ?? from + 1000);
    const length = Math.max(0, Math.min(stop, duration ?? stop) - from);
    let anchor = 0, unanchored = false;
    if (typeof clip.nodeId === "string" && clip.nodeId) {
      const start = animationStart(root, clip.nodeId, typeof clip.animationId === "string" ? clip.animationId : undefined);
      if (start === null) unanchored = true;
      else anchor = start;
    }
    const at = Math.max(0, anchor + finite(clip.start, 0));
    const fadeIn = clamp(finite(clip.fadeIn, 0), 0, length), fadeOut = clamp(finite(clip.fadeOut, 0), 0, length);
    clips.push({
      id: clip.id, src: clip.src, name: typeof clip.name === "string" ? clip.name : clip.src.split("/").pop(),
      at, from, length, end: at + length, volume: clamp(finite(clip.volume, 1), 0, 1), fadeIn, fadeOut,
      ...(clip.nodeId ? { nodeId: clip.nodeId } : {}), ...(clip.animationId ? { animationId: clip.animationId } : {}),
      ...(unanchored ? { unanchored } : {}),
    });
  }
  return clips;
}

/** The last time any clip sounds. */
export const soundsEnd = clips => Math.max(0, ...clips.map(c => c.end));

/** A clip's gain at timeline time t: its volume shaped by the fades, 0 outside it. */
export function clipGain(clip, t) {
  if (t < clip.at || t >= clip.end) return 0;
  const into = t - clip.at, left = clip.end - t;
  let g = clip.volume;
  if (clip.fadeIn > 0 && into < clip.fadeIn) g *= into / clip.fadeIn;
  if (clip.fadeOut > 0 && left < clip.fadeOut) g *= left / clip.fadeOut;
  return g;
}

/** Clips that sound at time t. */
export const clipsAt = (clips, t) => clips.filter(c => t >= c.at && t < c.end);

/** Where a clip's start counts from: its layer's animation start, else 0. */
export function clipAnchor(root, clip) {
  return clip?.nodeId ? animationStart(root, clip.nodeId, clip.animationId) ?? 0 : 0;
}

/** The clip moved to timeline time `at` (ms, at least 0), its start kept relative to its layer. */
export function placeClip(root, clip, at) {
  const anchor = clipAnchor(root, clip);
  return { ...clip, start: Math.round(Math.max(0, Math.min(MAX_SOUND_MS, at)) - anchor) };
}

/** The clip tied to another layer's animation (or to none), staying where it plays now. */
export function tieClip(root, clip, nodeId, animationId) {
  const at = Math.max(0, clipAnchor(root, clip) + finite(clip.start, 0));
  const next = editClip(clip, { nodeId: nodeId || null, animationId: nodeId && animationId || null });
  return placeClip(root, next, at);
}

/** A clip with its edits applied, keeping only fields the format knows; null fields are dropped. */
export function editClip(clip, changes) {
  const next = { ...clip, ...changes };
  for (const k of Object.keys(next)) if (next[k] === null || next[k] === undefined) delete next[k];
  if (!next.nodeId) delete next.animationId;
  return next;
}
