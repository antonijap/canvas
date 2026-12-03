// The Cloud's caps: CAPS (JSON CloudLimits set by the installer) over the plan's defaults. A CAPS value that does not
// parse falls back to the defaults; a field can only tighten a default, never loosen it, so a bad install fails closed.

import { CF_LIMITS, type CloudLimits } from "../../../protocol-share.ts";

export function limitsFor(env: { PLAN?: string; CAPS?: string }): CloudLimits {
  const base: CloudLimits = structuredClone(env.PLAN === "free" ? CF_LIMITS.free : CF_LIMITS.paid);
  if (!env.CAPS) return base;
  let caps: Partial<CloudLimits>;
  try { caps = JSON.parse(env.CAPS); } catch { return base; }
  if (!caps || typeof caps !== "object") return base;
  for (const key of Object.keys(base) as (keyof CloudLimits)[]) {
    const v = caps[key];
    if (typeof base[key] === "number" && typeof v === "number" && Number.isFinite(v) && v >= 0 && v < (base[key] as number))
      (base as unknown as Record<string, number>)[key] = v;
  }
  if (caps.rate && typeof caps.rate === "object") {
    for (const key of Object.keys(base.rate) as (keyof CloudLimits["rate"])[]) {
      const v = caps.rate[key];
      if (typeof v === "number" && Number.isFinite(v) && v > 0 && v < base.rate[key]) base.rate[key] = v;
    }
  }
  return base;
}

/** The cap for one asset by its type: image and video, font, shader. Null for a type Canvas does not store. */
export function assetCap(limits: CloudLimits, type: string): number | null {
  if (type.startsWith("image/") || type.startsWith("video/")) return limits.assetBytes;
  if (type.startsWith("font/")) return limits.fontBytes;
  if (type === "text/wgsl") return limits.shaderBytes;
  return null;
}
