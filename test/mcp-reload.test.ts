import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { freePort, tmpDir } from "./helpers.ts";

const repo = path.resolve(import.meta.dirname, "..");

/** A copy of the code the MCP loads, so the test can change its files as an update would. */
function copyOfTheCode(): string {
  const dir = tmpDir("mcp-reload");
  for (const d of ["src", "mcp", "cloud/core"]) fs.cpSync(path.join(repo, d), path.join(dir, d), { recursive: true });
  for (const f of fs.readdirSync(path.join(repo, "cloud"))) if (f.endsWith(".ts")) fs.copyFileSync(path.join(repo, "cloud", f), path.join(dir, "cloud", f));
  fs.copyFileSync(path.join(repo, "package.json"), path.join(dir, "package.json"));
  for (const d of ["node_modules", "vendor"]) fs.symlinkSync(path.join(repo, d), path.join(dir, d));
  return dir;
}

const recipeDescription = async (client: Client) => (await client.listTools()).tools.find((t) => t.name === "get_recipe")?.description ?? "";

test("an updated MCP loads its new files in the same process, between calls, and keeps answering", async (t) => {
  const dir = copyOfTheCode();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(dir, "mcp/server.ts")],
    cwd: dir,
    stderr: "pipe",
    env: { ...process.env, CANVAS_MCP_BACKGROUND: "1", CANVAS_MCP_NO_SPAWN: "1", CANVAS_PORT: String(await freePort()), CANVAS_MCP_RELOAD_CHECK_MS: "1" } as Record<string, string>,
  });
  let log = "";
  transport.stderr?.on("data", (c) => (log += c));
  const client = new Client({ name: "reload-test", version: "1" });
  let listChanged = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => void listChanged++);
  t.after(async () => {
    await client.close().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await client.connect(transport);
  const pid = transport.pid;
  const recipe = async () => {
    const r = await client.callTool({ name: "get_recipe", arguments: { topic: "permission" } });
    assert.equal(r.isError, undefined, JSON.stringify(r));
  };

  await recipe();
  assert.doesNotMatch(await recipeDescription(client), /UPDATED/);

  // A half-copied update that does not load: the running code stays and keeps answering.
  const design = path.join(dir, "mcp/tools/design.ts");
  const original = fs.readFileSync(design, "utf8");
  fs.writeFileSync(design, original + "\nthis is not code(");
  await recipe();
  await new Promise((r) => setTimeout(r, 1500));
  await recipe();
  assert.doesNotMatch(log, /loading the new version/);

  // The whole update: after the next call ends, the new files answer in the same process.
  fs.writeFileSync(design, original.replace("'get_recipe','Before designing screens", "'get_recipe','UPDATED Before designing screens"));
  await recipe();
  for (let i = 0; i < 100 && listChanged === 0; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(listChanged, 1, log);
  assert.match(log, /loading the new version/);
  assert.match(await recipeDescription(client), /^UPDATED /);
  await recipe();
  assert.equal(transport.pid, pid);
});
