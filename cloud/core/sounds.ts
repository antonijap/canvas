// Sound clips on a board's motion (`sounds` on a board, see src/page/sound-logic.js for the fields). Pure, shared by
// the Canvas server and a Cloud's apply.
import { MAX_SOUND_MS, MAX_SOUNDS, SOUND_TYPES } from "../../src/page/sound-logic.js";

const clipKeys = new Set(["id", "src", "name", "hash", "duration", "start", "trimStart", "trimEnd", "volume", "fadeIn", "fadeOut", "nodeId", "animationId"]);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const number = (v: unknown, min: number, max: number): v is number => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const text = (v: unknown, max = 200) => typeof v === "string" && !!v.trim() && v.length <= max;

export function checkSounds(value: unknown, where: string, errors: string[], warnings?: string[]) {
  if (!Array.isArray(value) || value.length > MAX_SOUNDS) {
    errors.push(`${where}: sounds must be a list of up to ${MAX_SOUNDS} clips`);
    return;
  }
  const ids = new Set<string>();
  for (const [i, c] of value.entries()) {
    const at = `${where}.sounds[${i}]`;
    if (!object(c)) { errors.push(`${at}: expected a clip object`); continue; }
    if (!text(c.id, 80) || (c.id as string).includes("/") || ids.has(c.id as string)) errors.push(`${at}: id must be unique, non-empty and contain no "/"`);
    else ids.add(c.id as string);
    const src = c.src;
    if (!text(src, 4096) || (src as string).startsWith("/") || (src as string).split(/[\\/]/).includes("..")) errors.push(`${at}: src must be a file in the package's media folder`);
    else {
      const ext = (src as string).slice((src as string).lastIndexOf(".")).toLowerCase();
      if (!Object.hasOwn(SOUND_TYPES, ext)) errors.push(`${at}: src must be one of ${Object.keys(SOUND_TYPES).join(", ")}`);
    }
    const nodeOffset = c.nodeId !== undefined;
    if (!number(c.start, nodeOffset ? -MAX_SOUND_MS : 0, MAX_SOUND_MS)) errors.push(`${at}: start must be ${nodeOffset ? "-600000" : "0"} to 600000 ms`);
    for (const k of ["duration", "trimStart", "trimEnd", "fadeIn", "fadeOut"] as const) {
      if (c[k] !== undefined && !number(c[k], 0, MAX_SOUND_MS)) errors.push(`${at}: ${k} must be 0 to 600000 ms`);
    }
    if (number(c.trimStart, 0, MAX_SOUND_MS) && number(c.trimEnd, 0, MAX_SOUND_MS) && c.trimEnd <= c.trimStart) errors.push(`${at}: trimEnd must be after trimStart`);
    if (c.volume !== undefined && !number(c.volume, 0, 1)) errors.push(`${at}: volume must be 0 to 1`);
    for (const k of ["name", "hash", "nodeId", "animationId"] as const) if (c[k] !== undefined && !text(c[k])) errors.push(`${at}: ${k} must be a non-empty string`);
    if (c.animationId !== undefined && c.nodeId === undefined) errors.push(`${at}: animationId needs nodeId`);
    if (warnings) for (const k of Object.keys(c)) if (!clipKeys.has(k)) warnings.push(`${at}: unknown field "${k}", kept as it is`);
  }
}
