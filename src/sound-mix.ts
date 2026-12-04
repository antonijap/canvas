// Sound files on disk: their length, their samples, and a mix of a board's clips into one WAV file (render_motion's
// audio). WAV is read here; every other type is turned into WAV first by macOS's own afconvert. No dependency.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Pcm = { rate: number; channels: Float32Array[] };

/** Samples of a WAV file (PCM 8/16/24/32-bit or 32/64-bit float), or null when it is not one this reads. */
export function readWav(buf: Buffer): Pcm | null {
  if (buf.length < 12 || buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return null;
  let format = 0, count = 0, rate = 0, bits = 0, data: Buffer | null = null;
  for (let at = 12; at + 8 <= buf.length;) {
    const id = buf.toString("ascii", at, at + 4), size = buf.readUInt32LE(at + 4), body = at + 8;
    if (id === "fmt " && body + 16 <= buf.length) {
      format = buf.readUInt16LE(body);
      count = buf.readUInt16LE(body + 2);
      rate = buf.readUInt32LE(body + 4);
      bits = buf.readUInt16LE(body + 14);
      if (format === 0xfffe && size >= 26) format = buf.readUInt16LE(body + 24);
    } else if (id === "data") data = buf.subarray(body, Math.min(buf.length, body + size));
    at = body + size + (size % 2);
  }
  if (!data || !count || !rate || !((format === 1 && [8, 16, 24, 32].includes(bits)) || (format === 3 && [32, 64].includes(bits)))) return null;
  const width = bits / 8, frames = Math.floor(data.length / (width * count));
  const channels = Array.from({ length: count }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < count; c++) {
      const o = (i * count + c) * width;
      channels[c][i] = format === 3 ? (bits === 32 ? data.readFloatLE(o) : data.readDoubleLE(o))
        : bits === 8 ? (data[o] - 128) / 128 : bits === 16 ? data.readInt16LE(o) / 32768
        : bits === 24 ? data.readIntLE(o, 3) / 8388608 : data.readInt32LE(o) / 2147483648;
    }
  }
  return { rate, channels };
}

/** A 16-bit PCM WAV file of these channels. */
export function writeWav(pcm: Pcm): Buffer {
  const count = pcm.channels.length, frames = pcm.channels[0]?.length ?? 0, bytes = frames * count * 2;
  const out = Buffer.alloc(44 + bytes);
  out.write("RIFF", 0, "ascii"); out.writeUInt32LE(36 + bytes, 4); out.write("WAVE", 8, "ascii");
  out.write("fmt ", 12, "ascii"); out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(count, 22);
  out.writeUInt32LE(pcm.rate, 24); out.writeUInt32LE(pcm.rate * count * 2, 28); out.writeUInt16LE(count * 2, 32); out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii"); out.writeUInt32LE(bytes, 40);
  for (let i = 0; i < frames; i++) for (let c = 0; c < count; c++) {
    const v = Math.max(-1, Math.min(1, pcm.channels[c][i]));
    out.writeInt16LE(Math.round(v < 0 ? v * 32768 : v * 32767), 44 + (i * count + c) * 2);
  }
  return out;
}

/** The samples of any audio file macOS can read. */
export async function decodeAudio(file: string): Promise<Pcm> {
  if (path.extname(file).toLowerCase() === ".wav") {
    const pcm = readWav(await fs.promises.readFile(file));
    if (pcm) return pcm;
  }
  const tmp = path.join(os.tmpdir(), `canvas-sound-${process.pid}-${randomBytes(4).toString("hex")}.wav`);
  try {
    await run("/usr/bin/afconvert", ["-f", "WAVE", "-d", "LEI16", file, tmp], { timeout: 60_000 });
    const pcm = readWav(await fs.promises.readFile(tmp));
    if (!pcm) throw new Error("the converted file could not be read");
    return pcm;
  } catch (e) {
    throw new Error(`Could not read the sound file ${path.basename(file)}: ${(e as Error).message}`);
  } finally {
    await fs.promises.rm(tmp, { force: true });
  }
}

/** The file's length in milliseconds. */
export async function audioDuration(file: string): Promise<number> {
  try {
    const { stdout } = await run("/usr/bin/afinfo", [file], { timeout: 20_000 });
    const m = /estimated duration:\s*([\d.]+)\s*sec/.exec(stdout);
    if (m && Number(m[1]) > 0) return Math.round(Number(m[1]) * 1000);
  } catch { /* decode instead */ }
  const pcm = await decodeAudio(file);
  return Math.round(pcm.channels[0].length / pcm.rate * 1000);
}

export type MixClip = { pcm: Pcm; at: number; from: number; length: number; volume: number; fadeIn: number; fadeOut: number };

/** Clips mixed into stereo at `rate` from time 0 to `end` (ms): each placed at `at`, gain shaped by its fades. */
export function mixClips(clips: MixClip[], end: number, rate = 48000): Pcm {
  const frames = Math.max(1, Math.ceil(end / 1000 * rate));
  const out = [new Float32Array(frames), new Float32Array(frames)];
  for (const clip of clips) {
    const src = clip.pcm, ratio = src.rate / rate, n = src.channels[0]?.length ?? 0;
    const first = Math.max(0, Math.round(clip.at / 1000 * rate)), count = Math.round(clip.length / 1000 * rate);
    const fadeIn = clip.fadeIn / 1000 * rate, fadeOut = clip.fadeOut / 1000 * rate, offset = clip.from / 1000 * src.rate;
    for (let i = 0; i < count && first + i < frames; i++) {
      const pos = offset + i * ratio, j = Math.floor(pos), frac = pos - j;
      if (j >= n) break;
      let g = clip.volume;
      if (fadeIn > 0 && i < fadeIn) g *= i / fadeIn;
      if (fadeOut > 0 && count - i < fadeOut) g *= (count - i) / fadeOut;
      for (let c = 0; c < 2; c++) {
        const ch = src.channels[Math.min(c, src.channels.length - 1)];
        const v = ch[j] + (j + 1 < n ? (ch[j + 1] - ch[j]) * frac : 0);
        out[c][first + i] += v * g;
      }
    }
  }
  return { rate, channels: out };
}
