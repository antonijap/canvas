import { expect, it } from "vitest";
import text from "../wrangler.jsonc?raw";

const config = JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));

it("serves workers.dev only, with preview URLs, logs and traces off", () => {
  expect(config.workers_dev).toBe(true);
  expect(config.preview_urls).toBe(false);
  expect(config.observability.enabled).toBe(false);
  expect(config.observability.traces.enabled).toBe(false);
});
it("declares the three SQLite classes in one fresh migration, and no R2, KV, D1 or cron", () => {
  expect(config.migrations).toEqual([{ tag: "cf1", new_sqlite_classes: ["Team", "Room", "Share"] }]);
  expect(config.durable_objects.bindings.map((b: { name: string }) => b.name)).toEqual(["TEAM", "ROOM", "SHARE"]);
  for (const key of ["r2_buckets", "kv_namespaces", "d1_databases", "triggers"]) expect(config[key]).toBeUndefined();
});
it("bundles the viewer's script and styles as text", () => {
  expect(config.rules).toEqual([{ type: "Text", globs: ["**/*.client.js", "**/*.css"], fallthrough: true }]);
  expect(config.ratelimits.map((r: { name: string }) => r.name)).toEqual(["RL_AUTH", "RL_VIEW", "RL_COMMENT", "RL_UNLOCK"]);
});
