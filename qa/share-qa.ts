// Share links without a real Cloudflare account: a headless server and a stdio MCP client check what an agent can and
// cannot do (no app, no Cloudflare Cloud) and that the installer's routes refuse without a token. Worker behaviour is
// tested in cloud/adapters/cloudflare; the real-account run is in .planning (spec section 7).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { PLAYGROUND } from "./playground.ts";
import { ROOT, startServer } from "./lib.ts";

export async function exerciseShare() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "canvas-share-qa-")));
  const home = path.join(root, "home");
  fs.mkdirSync(home);
  const host = await startServer(home, { HOME: home, CANVAS_HEADLESS: "1", CANVAS_STATE_DIR: path.join(home, "state"), CANVAS_CLOUD_SECRETS_FILE: path.join(home, "secrets.json") });
  let mcp: Client | undefined;
  try {
    const { version } = await (await fetch(host.base + "/health")).json() as { version: string };
    mcp = new Client({ name: "share-qa", version: "1" });
    await mcp.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, "mcp/server.ts")], stderr: "pipe",
      env: { ...(process.env as Record<string, string>), HOME: home, CANVAS_PORT: new URL(host.base).port, CANVAS_MCP_NO_SPAWN: "1", CANVAS_MCP_NO_APP: "1", CANVAS_MCP_WANT_VERSION: version } }));
    const local = path.join(home, "Design.canvas");
    fs.cpSync(PLAYGROUND, local, { recursive: true });
    const text = async (name: string, args: Record<string, unknown>) => { const r: any = await mcp!.callTool({ name, arguments: args }); return { error: r.isError === true, text: String(r.content?.[0]?.text ?? "") }; };
    const share = await text("share_file", { file: local, mode: "link" });
    assert.ok(share.error && /^not_cloudflare:/.test(share.text), share.text);
    const status = await text("cloudflare_status", { cloud: "canvas-cloud://6f1c1b6e-2f0a-4b53-9d0e-7c1a2b3c4d5e" });
    assert.equal(JSON.parse(status.text).installed, false);
    const post = (p: string, body: unknown) => fetch(host.base + p, { method: "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: JSON.stringify(body) });
    const noToken = await post("/api/cloud/cloudflare/verify", { nonce: "n".repeat(20) });
    assert.equal(noToken.status, 401);
    assert.equal(((await noToken.json()) as any).code, "no_token");
    const noApp = await post("/api/cloud/cloudflare/invite", { hostId: "6f1c1b6e-2f0a-4b53-9d0e-7c1a2b3c4d5e", label: "ben@studio.test" });
    assert.equal(((await noApp.json()) as any).code, "needs_app", "an invite needs the app's approval");
    const stopAll = await post("/api/share/stop-all", {});
    assert.equal(((await stopAll.json()) as any).code, "needs_app");
    return { checked: 6 };
  } finally {
    await mcp?.close().catch(() => {});
    await host.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
}
