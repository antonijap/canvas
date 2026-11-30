import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { serverCompatibility, UPDATE_NOTE, wantVersion } from "../mcp/client.ts";
import { codeRootId, mcpCodeVersion } from "../src/version.ts";
import { tmpDir } from "./helpers.ts";

test("an older app reports both versions without asking a current MCP to restart", () => {
  const app = { ok: true, root: "other-copy", version: "older-app", mcpVersion: "older-tools" };
  assert.deepEqual(serverCompatibility(app), {
    otherCopy: true,
    note: `This agent's Canvas tools are version ${mcpCodeVersion()}, the Canvas app is version older-tools.`,
  });
  assert.equal(serverCompatibility({ ...app, root: codeRootId(), mcpVersion: undefined }).note,
    `This agent's Canvas tools are version ${mcpCodeVersion()}, the Canvas app is version older-app.`);
});

test("only an MCP whose own files have changed asks the agent to restart", (t) => {
  const dir = tmpDir("mcp-code-update");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ["mcp/client.ts", "src/version.ts"]) {
    const dest = path.join(dir, name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(new URL("../" + name, import.meta.url), dest);
  }
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { writeFileSync } from "node:fs";
    import { serverCompatibility, wantVersion } from "./mcp/client.ts";
    import { codeRootId, mcpCodeVersion } from "./src/version.ts";
    const app = { ok: true, root: codeRootId(), version: wantVersion(), mcpVersion: mcpCodeVersion() };
    const before = serverCompatibility(app);
    writeFileSync("mcp/changed.ts", "export const changed = true;");
    console.log(JSON.stringify({ before, after: serverCompatibility(app) }));
  `], { cwd: dir, encoding: "utf8" });
  assert.deepEqual(JSON.parse(output), { before: {}, after: { note: UPDATE_NOTE } });
  assert.deepEqual(serverCompatibility({ ok: true, version: wantVersion(), root: codeRootId(), mcpVersion: mcpCodeVersion() }), {});
});
