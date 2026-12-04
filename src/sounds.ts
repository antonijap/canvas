// Sound files for board motion (`sounds` on a board, src/page/sound-logic.js). A sound is copied into the package's
// media folder, as video cards are (videos.ts copyIn), and named by its src relative to the package.
//   POST /api/sounds/import?file=   JSON {path} (agents) or the file's bytes with &name= (a drop on the page)
//                                   -> { src, name, hash, duration }
//   GET  /api/sounds/stream?file=&src=   the file, with HTTP Range support, for the page's playback
// mixBoardSounds turns a board's clips into one WAV file (render_motion's audio).
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { bodyChunks } from "./body.ts";
import { MAX_SOUND_MS, resolveSounds, soundsEnd, SOUND_TYPES, type ResolvedSound } from "./page/sound-logic.js";
import { audioDuration, decodeAudio, mixClips, writeWav } from "./sound-mix.ts";
import { copyIn, resolveSrc, sendRanged } from "./videos.ts";
import { docFileFor } from "./widgets.ts";
import { WidgetError } from "./widgets/types.ts";

export { SOUND_TYPES };
/** Largest sound file a board takes. */
export const MAX_SOUND_FILE = 200 * 1024 * 1024;

const typeOf = (p: string): string | undefined => {
  const ext = path.extname(p).toLowerCase();
  return Object.hasOwn(SOUND_TYPES, ext) ? SOUND_TYPES[ext] : undefined;
};

export type ImportedSound = { src: string; name: string; hash: string; duration: number };

/** Copy a sound file into the document's media folder; its src, name, hash and length. */
export async function importSound(docFile: string, file: string, name = path.basename(file)): Promise<ImportedSound> {
  if (!typeOf(file)) throw new WidgetError(422, "invalid-sound", `Canvas plays ${Object.keys(SOUND_TYPES).join(", ")} sound files`);
  const st = await fs.promises.stat(file).catch(() => null);
  if (!st || !st.isFile()) throw new WidgetError(404, "no-file", `No such file: ${file}`);
  if (st.size > MAX_SOUND_FILE) throw new WidgetError(413, "too-large", "The sound file is larger than 200 MB");
  let duration: number;
  try {
    duration = await audioDuration(file);
  } catch (e) {
    throw new WidgetError(422, "invalid-sound", (e as Error).message);
  }
  if (!(duration > 0)) throw new WidgetError(422, "invalid-sound", "The sound file has no audio");
  if (duration > MAX_SOUND_MS) throw new WidgetError(422, "invalid-sound", "Sounds are at most 10 minutes long");
  const out = await copyIn(docFile, file);
  return { src: out.src, name: path.basename(name, path.extname(name)).slice(0, 100) || "Sound", hash: out.hash, duration };
}

/** A path a person or agent named: absolute (~/ allowed). */
function namedPath(p: unknown): string {
  if (typeof p !== "string" || !p) throw new WidgetError(422, "invalid-sound", "path must be the sound file's absolute path");
  const file = path.normalize(p.startsWith("~/") ? path.join(process.env.HOME ?? "", p.slice(2)) : p);
  if (!path.isAbsolute(file)) throw new WidgetError(422, "invalid-sound", "path must be absolute");
  return file;
}

/** The absolute file a clip's src names inside the document, or null. */
export function soundFile(docFile: string, src: string): string | null {
  if (typeof src !== "string" || !src || path.isAbsolute(src) || !typeOf(src)) return null;
  return resolveSrc(docFile, src);
}

/** A board's clips mixed into one stereo WAV from 0 to `end` ms (default: the last clip's end). */
export async function mixBoardSounds(docFile: string, root: unknown, end?: number): Promise<{ wav: Buffer; clips: ResolvedSound[]; end: number; missing: string[] }> {
  const clips = resolveSounds(root), missing: string[] = [];
  const decoded = new Map<string, Promise<Awaited<ReturnType<typeof decodeAudio>>>>();
  const parts = [];
  for (const clip of clips) {
    const abs = soundFile(docFile, clip.src);
    if (!abs || !fs.existsSync(abs)) { missing.push(clip.id); continue; }
    if (!decoded.has(abs)) decoded.set(abs, decodeAudio(abs));
    parts.push({ ...clip, pcm: await decoded.get(abs)! });
  }
  const length = Math.max(1, end ?? soundsEnd(clips));
  return { wav: writeWav(mixClips(parts, length)), clips, end: length, missing };
}

function reply(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of bodyChunks(req)) {
    size += (c as Buffer).length;
    if (size > max) throw new WidgetError(413, "too-large", "The sound file is larger than 200 MB");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function handleSoundRoute(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  if (url.pathname !== "/api/sounds/import" && url.pathname !== "/api/sounds/stream") return false;
  try {
    const m = req.method ?? "GET";
    const docFile = docFileFor(url.searchParams.get("file") ?? "");
    if (url.pathname === "/api/sounds/stream") {
      if (m !== "GET" && m !== "HEAD") return reply(res, 405, { error: "GET only" }), true;
      const src = url.searchParams.get("src") ?? "";
      const abs = soundFile(docFile, src);
      if (!abs || !fs.existsSync(abs)) return reply(res, 404, { error: `No sound file "${src}" in this document`, code: "no-file" }), true;
      await sendRanged(req, res, abs, typeOf(abs)!);
      return true;
    }
    if (m !== "POST") return reply(res, 405, { error: "POST only" }), true;
    if (req.headers["x-canvas"] !== "1") return reply(res, 403, { error: "forbidden", code: "forbidden" }), true;
    if (String(req.headers["content-type"] ?? "").startsWith("application/json")) {
      const body = JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}") as { path?: unknown };
      return reply(res, 200, await importSound(docFile, namedPath(body.path))), true;
    }
    // The file's own bytes (a drop on the page): written under its name, then copied in like a named file.
    const name = path.basename(url.searchParams.get("name") ?? "").replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 120);
    if (!typeOf(name)) throw new WidgetError(422, "invalid-sound", `Canvas plays ${Object.keys(SOUND_TYPES).join(", ")} sound files`);
    const dir = path.join(os.tmpdir(), `canvas-sound-${process.pid}-${randomBytes(4).toString("hex")}`);
    await fs.promises.mkdir(dir, { recursive: true });
    try {
      const tmp = path.join(dir, name);
      await fs.promises.writeFile(tmp, await readBody(req, MAX_SOUND_FILE));
      return reply(res, 200, await importSound(docFile, tmp, name)), true;
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  } catch (e) {
    if (res.headersSent) { res.destroy(); return true; }
    if (e instanceof WidgetError) reply(res, e.status || 500, { error: e.message, code: e.code });
    else if (e instanceof SyntaxError) reply(res, 400, { error: "The body must be JSON", code: "bad-body" });
    else reply(res, 500, { error: (e as Error).message });
  }
  return true;
}
