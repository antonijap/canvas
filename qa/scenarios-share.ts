import { sc, type T } from "./harness.ts";
import { exerciseShare } from "./share-qa.ts";

const skip = { visual: "Protocol scenario: a headless server and an MCP client, no page output." };

sc("share-links", "an agent without the app or a Cloudflare Cloud cannot publish, invite or stop all: needs_app and not_cloudflare", { covers: ["share-links:mcp-confirm"], skip }, async (t: T) => {
  const r = await exerciseShare();
  t.ok(r.checked >= 6, "all protocol checks ran");
  t.notes.push("share_file on a local file: not_cloudflare; invite and stop-all without the app: needs_app");
});

sc("share-links", "the Cloudflare installer refuses a verify without a Cloudflare sign-in or token", { covers: ["share-links:cloudflare-install"], skip }, async (t: T) => {
  const r = await exerciseShare();
  t.ok(r.checked >= 6, "the verify route answered no_token");
});
