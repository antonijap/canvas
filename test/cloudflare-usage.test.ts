// Cloudflare usage against the plan's included amounts (src/cloudflare-usage.ts): the plan from the account's
// entitlements, the period (today on Free, this month on Paid), the items and the notices at 80% and 95%.
import assert from "node:assert/strict";
import test from "node:test";
import { dueNotices, periodOf, planFromEntitlements, readUsage, summarize, USAGE_LIMITS, type UsageRaw } from "../src/cloudflare-usage.ts";

const zero: UsageRaw = { workerRequests: 0, workerCpuMs: 0, doRequests: 0, doDurationGbs: 0, doRowsRead: 0, doRowsWritten: 0, doStoredBytes: 0 };
const now = new Date("2026-12-04T09:30:00Z");

test("the plan comes from the entitlements: containers or more than one concurrent build is Paid, one build is Free", () => {
  const e = (pairs: [string, unknown][]) => pairs.map(([id, value]) => ({ id, allocation: { value } }));
  assert.equal(planFromEntitlements(e([["containers.enabled", true], ["workers_builds.concurrent_builds", 6]])), "paid");
  assert.equal(planFromEntitlements(e([["workers_builds.concurrent_builds", 6]])), "paid");
  assert.equal(planFromEntitlements(e([["workers_builds.concurrent_builds", 1], ["containers.enabled", false]])), "free");
  assert.equal(planFromEntitlements(e([["workers.enabled", true]])), "unknown");
  assert.equal(planFromEntitlements(null), "unknown");
});

test("Paid counts this calendar month (UTC), Free counts today, as its limits reset at 00:00 UTC", () => {
  assert.deepEqual(periodOf("paid", now), { kind: "month", from: "2026-12-01T00:00:00.000Z", to: now.toISOString(), key: "2026-12" });
  assert.deepEqual(periodOf("free", now), { kind: "day", from: "2026-12-04T00:00:00.000Z", to: now.toISOString(), key: "2026-12-04" });
  assert.equal(periodOf("unknown", now).kind, "day");
});

test("Paid compares against the included amounts, with the Cloud's own share of each", () => {
  const u = summarize({ ...zero, workerRequests: 8_200_000, doRequests: 500_000, doDurationGbs: 12, doStoredBytes: 14e6 }, { ...zero, workerRequests: 200_000, doRequests: 6_000 }, "paid", now);
  assert.equal(u.limitsOf, "paid");
  const req = u.items.find((i) => i.key === "workerRequests")!;
  assert.deepEqual([req.used, req.limit, req.cloud, req.pct], [8_200_000, USAGE_LIMITS.paid.workerRequests, 200_000, 82]);
  assert.equal(USAGE_LIMITS.paid.workerRequests, 10_000_000);
  assert.equal(USAGE_LIMITS.paid.doRequests, 1_000_000);
  assert.equal(USAGE_LIMITS.paid.doDurationGbs, 400_000);
  assert.equal(u.items.find((i) => i.key === "doRequests")!.pct, 50);
  assert.ok(u.items.some((i) => i.key === "workerCpuMs"), "Paid includes CPU time");
});

test("Free and unknown compare against the daily free limits; Free has no CPU total", () => {
  const u = summarize({ ...zero, workerRequests: 96_000, doDurationGbs: 13_000 }, zero, "unknown", now);
  assert.equal(u.limitsOf, "free");
  assert.equal(u.items.find((i) => i.key === "workerRequests")!.pct, 96);
  assert.equal(u.items.find((i) => i.key === "doDurationGbs")!.pct, 100);
  assert.ok(!u.items.some((i) => i.key === "workerCpuMs"));
  assert.equal(USAGE_LIMITS.free.doStoredBytes, 5e9);
});

test("a notice at 80% and at 95%, once per level per period", () => {
  const items = summarize({ ...zero, workerRequests: 9_600_000, doRequests: 810_000 }, zero, "paid", now).items;
  const first = dueNotices(items, [], "2026-12");
  assert.deepEqual(first.notices.map((n) => [n.key, n.level]), [["workerRequests", 95], ["doRequests", 80]]);
  assert.match(first.notices[0].text, /Workers requests.*96%.*10M/);
  assert.deepEqual(dueNotices(items, first.seen, "2026-12").notices, [], "not again this month");
  assert.equal(dueNotices(items, first.seen, "2027-01").notices.length, 2, "again next month");
  // Under 80%: nothing. Crossing 80 then 95 in one go shows only the higher level, and marks both.
  assert.deepEqual(dueNotices(summarize({ ...zero, workerRequests: 100 }, zero, "paid", now).items, [], "2026-12").notices, []);
  assert.ok(first.seen.includes("2026-12:workerRequests:80"));
});

test("readUsage sums the account's GraphQL groups and picks the Cloud's script and namespaces out of them", async () => {
  const calls: any[] = [];
  const api = {
    graphql: async (query: string, variables: any) => {
      calls.push({ query, variables });
      return { viewer: { accounts: [{
        w: [{ sum: { requests: 900, cpuTimeUs: 4_000_000 }, dimensions: { scriptName: "canvas-cloud-abc123" } }, { sum: { requests: 100, cpuTimeUs: 1_000_000 }, dimensions: { scriptName: "other" } }],
        d: [{ sum: { requests: 50 }, dimensions: { namespaceId: "ns-room" } }, { sum: { requests: 10 }, dimensions: { namespaceId: "ns-other" } }],
        p: [{ sum: { duration: 2.5, rowsRead: 30, rowsWritten: 7, inboundWebsocketMsgCount: 40 }, dimensions: { namespaceId: "ns-room" } }],
        s: [{ max: { storedBytes: 1000 }, dimensions: { namespaceId: "ns-room", date: "2026-12-03" } }, { max: { storedBytes: 1200 }, dimensions: { namespaceId: "ns-room", date: "2026-12-04" } }, { max: { storedBytes: 300 }, dimensions: { namespaceId: "ns-other", date: "2026-12-04" } }],
        k: [],
      }] } };
    },
    doNamespaces: async () => [{ id: "ns-room", script: "canvas-cloud-abc123" }, { id: "ns-other", script: "other" }],
  };
  const r = await readUsage(api, "acct", "canvas-cloud-abc123", periodOf("paid", now));
  assert.deepEqual(r.account, { workerRequests: 1000, workerCpuMs: 5000, doRequests: 62, doDurationGbs: 2.5, doRowsRead: 30, doRowsWritten: 7, doStoredBytes: 1500 });
  assert.deepEqual(r.cloud, { workerRequests: 900, workerCpuMs: 4000, doRequests: 52, doDurationGbs: 2.5, doRowsRead: 30, doRowsWritten: 7, doStoredBytes: 1200 });
  assert.equal(calls.length, 1, "one GraphQL query");
  assert.equal(calls[0].variables.account, "acct");
  assert.equal(calls[0].variables.from, "2026-12-01T00:00:00.000Z");
});
