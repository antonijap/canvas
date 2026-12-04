// Settings > Cloud "Agents can move and share files without asking" (apps/macos/SettingsLogic.swift
// agentsActWithoutAsking) is the person's alone: the server, MCP and the page never name it, and in the app only
// the Settings switch and loading the saved value set it. No tool, route or file the server writes can turn it on.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.join(import.meta.dirname, "..");
const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(dir, e.name);
  if (e.isDirectory()) return e.name === "node_modules" || e.name === "dist" ? [] : walk(p);
  return /\.(ts|js|mjs)$/.test(e.name) ? [p] : [];
});

test("the server, MCP, the Cloud and the page never name the switch", () => {
  const hits = ["src", "mcp", "cloud"].flatMap((d) => walk(path.join(root, d)))
    .filter((f) => /agentsActWithoutAsking|agentsAct/.test(fs.readFileSync(f, "utf8")));
  assert.deepEqual(hits.map((f) => path.relative(root, f)), []);
});

test("in the app only Settings and the saved value set the switch", () => {
  const dir = path.join(root, "apps/macos");
  const writers = fs.readdirSync(dir).filter((f) => f.endsWith(".swift"))
    .filter((f) => /agentsActWithoutAsking\s*=[^=]|\$model\.prefs\.agentsActWithoutAsking/.test(fs.readFileSync(path.join(dir, f), "utf8")));
  assert.deepEqual(writers.sort(), ["CloudSettings.swift", "SettingsLogic.swift"]);
  const bridge = fs.readFileSync(path.join(dir, "Bridge.swift"), "utf8");
  assert.match(bridge, /AgentApproval\.allows\(action: action, switchOn: model\.prefs\.agentsActWithoutAsking\)/);
});
