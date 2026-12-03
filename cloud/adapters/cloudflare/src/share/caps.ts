// The caps the share package enforces: CF_LIMITS for the plan, overridden by the CAPS binding (JSON) when set.
// An unknown plan gets the Paid caps (spec v5.1 #11).
import { CF_LIMITS } from "../../../../protocol-share.ts";
import type { CloudLimits } from "../../../../protocol-share.ts";

const cache = new Map<string, CloudLimits>();

export function capsFor(env: { PLAN?: string; CAPS?: string }): CloudLimits {
  const key = `${env.PLAN}\u0000${env.CAPS ?? ""}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const base = env.PLAN === "free" ? CF_LIMITS.free : CF_LIMITS.paid;
  let caps: CloudLimits = base;
  if (env.CAPS) {
    try {
      const over = JSON.parse(env.CAPS) as Partial<CloudLimits>;
      if (over && typeof over === "object") caps = { ...base, ...over, rate: { ...base.rate, ...over.rate } };
    } catch { /* a broken CAPS keeps the plan's defaults */ }
  }
  cache.set(key, caps);
  return caps;
}
