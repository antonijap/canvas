// A Cloudflare Cloud's usage against its plan's included amounts, read with the GraphQL Analytics API through the
// Cloud's own sign-in. Usage is the whole account's (the limits are the account's), with this Cloud's share beside it.
// Workers Paid counts the calendar month (UTC); Workers Free counts today, as its limits reset at 00:00 UTC.
// Numbers from developers.cloudflare.com/workers/platform/pricing (December 2026).

import type { CfPlan, CfUsage, CfUsageItem, CfUsageNotice, UsageKey } from "../cloud/protocol-share.ts";

export type { CfUsage };
export type UsageRaw = Record<UsageKey, number>;

const GB = 1e9;
export const USAGE_LIMITS: { readonly free: Partial<UsageRaw>; readonly paid: Partial<UsageRaw> } = {
  free: { workerRequests: 100_000, doRequests: 100_000, doDurationGbs: 13_000, doRowsRead: 5_000_000, doRowsWritten: 100_000, doStoredBytes: 5 * GB },
  paid: { workerRequests: 10_000_000, workerCpuMs: 30_000_000, doRequests: 1_000_000, doDurationGbs: 400_000, doRowsRead: 25_000_000_000, doRowsWritten: 50_000_000, doStoredBytes: 5 * GB },
};
const LABELS: Record<UsageKey, { label: string; unit: CfUsageItem["unit"] }> = {
  workerRequests: { label: "Workers requests", unit: "count" },
  workerCpuMs: { label: "Workers CPU time", unit: "ms" },
  doRequests: { label: "Durable Object requests", unit: "count" },
  doDurationGbs: { label: "Durable Object duration", unit: "GB-s" },
  doRowsRead: { label: "Rows read", unit: "count" },
  doRowsWritten: { label: "Rows written", unit: "count" },
  doStoredBytes: { label: "Stored data", unit: "bytes" },
};
export const NOTICE_LEVELS = [80, 95] as const;
/** At most one read of Cloudflare per Cloud in this time. */
export const USAGE_TTL_MS = 60 * 60_000;

/** Workers Paid or Free from GET /accounts/:a/entitlements: containers and parallel builds come only with Paid. */
export function planFromEntitlements(list: unknown): CfPlan {
  if (!Array.isArray(list)) return "unknown";
  const get = (id: string) => list.find((e: any) => e?.id === id)?.allocation?.value;
  const builds = get("workers_builds.concurrent_builds");
  if (get("containers.enabled") === true || (typeof builds === "number" && builds > 1)) return "paid";
  if (builds === 1) return "free";
  return "unknown";
}

export interface UsagePeriod { kind: "day" | "month"; from: string; to: string; key: string }
export function periodOf(plan: CfPlan, now: Date): UsagePeriod {
  const y = now.getUTCFullYear(), m = now.getUTCMonth(), d = now.getUTCDate();
  if (plan === "paid") return { kind: "month", from: new Date(Date.UTC(y, m, 1)).toISOString(), to: now.toISOString(), key: now.toISOString().slice(0, 7) };
  return { kind: "day", from: new Date(Date.UTC(y, m, d)).toISOString(), to: now.toISOString(), key: now.toISOString().slice(0, 10) };
}

const QUERY = `query ($account: String!, $from: Time!, $to: Time!, $fromDate: Date!, $toDate: Date!) { viewer { accounts(filter: { accountTag: $account }) {
  w: workersInvocationsAdaptive(limit: 1000, filter: { datetime_geq: $from, datetime_lt: $to }) { sum { requests cpuTimeUs } dimensions { scriptName } }
  d: durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: { datetime_geq: $from, datetime_lt: $to }) { sum { requests } dimensions { namespaceId } }
  p: durableObjectsPeriodicGroups(limit: 1000, filter: { datetime_geq: $from, datetime_lt: $to }) { sum { duration rowsRead rowsWritten inboundWebsocketMsgCount } dimensions { namespaceId } }
  s: durableObjectsSqlStorageGroups(limit: 1000, filter: { date_geq: $fromDate, date_leq: $toDate }) { max { storedBytes } dimensions { namespaceId date } }
  k: durableObjectsStorageGroups(limit: 1000, filter: { date_geq: $fromDate, date_leq: $toDate }) { max { storedBytes } dimensions { date } }
} } }`;

export interface UsageApi {
  graphql(query: string, variables: Record<string, unknown>): Promise<any>;
  doNamespaces(account: string): Promise<{ id: string; script: string }[]>;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const empty = (): UsageRaw => ({ workerRequests: 0, workerCpuMs: 0, doRequests: 0, doDurationGbs: 0, doRowsRead: 0, doRowsWritten: 0, doStoredBytes: 0 });

/** One GraphQL read: the account's totals for the period, and the part from this Cloud's Worker and its namespaces. */
export async function readUsage(api: UsageApi, account: string, scriptName: string, period: UsagePeriod): Promise<{ account: UsageRaw; cloud: UsageRaw }> {
  const [data, namespaces] = await Promise.all([
    api.graphql(QUERY, { account, from: period.from, to: period.to, fromDate: period.from.slice(0, 10), toDate: period.to.slice(0, 10) }),
    api.doNamespaces(account),
  ]);
  const a = data?.viewer?.accounts?.[0] ?? {};
  const mine = new Set(namespaces.filter((n) => n.script === scriptName).map((n) => n.id));
  const account_ = empty(), cloud = empty();
  const add = (k: UsageKey, v: number, ours: boolean) => { account_[k] += v; if (ours) cloud[k] += v; };
  for (const g of a.w ?? []) {
    const ours = g.dimensions?.scriptName === scriptName;
    add("workerRequests", num(g.sum?.requests), ours);
    add("workerCpuMs", num(g.sum?.cpuTimeUs) / 1000, ours);
  }
  for (const g of a.d ?? []) add("doRequests", num(g.sum?.requests), mine.has(g.dimensions?.namespaceId));
  for (const g of a.p ?? []) {
    const ours = mine.has(g.dimensions?.namespaceId);
    // Incoming WebSocket messages bill as requests at 20:1.
    add("doRequests", Math.ceil(num(g.sum?.inboundWebsocketMsgCount) / 20), ours);
    add("doDurationGbs", num(g.sum?.duration), ours);
    add("doRowsRead", num(g.sum?.rowsRead), ours);
    add("doRowsWritten", num(g.sum?.rowsWritten), ours);
  }
  // Stored data: each namespace's latest day, plus the older key-value storage's latest day.
  const latest = new Map<string, { date: string; bytes: number }>();
  for (const g of a.s ?? []) {
    const id = String(g.dimensions?.namespaceId ?? ""), date = String(g.dimensions?.date ?? "");
    if (!latest.has(id) || latest.get(id)!.date < date) latest.set(id, { date, bytes: num(g.max?.storedBytes) });
  }
  for (const [id, v] of latest) add("doStoredBytes", v.bytes, mine.has(id));
  const kv = [...(a.k ?? [])].sort((x: any, y: any) => String(y.dimensions?.date).localeCompare(String(x.dimensions?.date)))[0];
  if (kv) add("doStoredBytes", num(kv.max?.storedBytes), false);
  return { account: account_, cloud };
}

/** The items Settings and MCP show: used against the included amount, as a whole percent. */
export function summarize(account: UsageRaw, cloud: UsageRaw, plan: CfPlan, now: Date): Omit<CfUsage, "notices"> {
  const limitsOf = plan === "paid" ? "paid" : "free";
  const limits = USAGE_LIMITS[limitsOf];
  const period = periodOf(plan, now);
  const items: CfUsageItem[] = (Object.keys(LABELS) as UsageKey[]).filter((k) => limits[k] !== undefined).map((k) => ({
    key: k, ...LABELS[k], used: account[k], cloud: cloud[k], limit: limits[k]!, pct: Math.floor((account[k] / limits[k]!) * 100),
  }));
  return { plan, limitsOf, period: { kind: period.kind, from: period.from, to: period.to }, items, readAt: now.toISOString() };
}

export function short(n: number, unit: CfUsageItem["unit"]): string {
  if (unit === "bytes") return n >= GB ? `${+(n / GB).toFixed(1)} GB` : `${+(n / 1e6).toFixed(1)} MB`;
  const s = n >= 1e9 ? `${+(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}K` : unit === "count" ? `${Math.round(n)}` : `${+n.toFixed(1)}`;
  return unit === "count" ? s : `${s} ${unit}`;
}

/** The notices not yet shown this period: the highest level each item reached. `seen` gains every level reached. */
export function dueNotices(items: CfUsageItem[], seen: string[], periodKey: string, planName = "your plan"): { notices: CfUsageNotice[]; seen: string[] } {
  const out: CfUsageNotice[] = [], next = new Set(seen);
  for (const i of items) {
    const reached = NOTICE_LEVELS.filter((l) => i.pct >= l);
    if (!reached.length) continue;
    const level = reached[reached.length - 1];
    const key = `${periodKey}:${i.key}:${level}`;
    for (const l of reached) next.add(`${periodKey}:${i.key}:${l}`);
    if (seen.includes(key)) continue;
    out.push({ key: i.key, level, text: `${i.label} at ${i.pct}% of ${planName}'s ${short(i.limit, i.unit)} ${periodKey.length === 7 ? "this month" : "today"}` });
  }
  return { notices: out, seen: [...next].filter((k) => k.startsWith(periodKey + ":")) };
}
