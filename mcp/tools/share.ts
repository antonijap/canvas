// Share links: a file in a Cloudflare Cloud as a web page anyone with the link can look at (and comment on, when allowed).
// An agent can ask for one, never grant it: the Canvas app shows Allow or Deny for exactly what will be published, and in
// password mode the person types the password in the app. Without the app the answer is needs_app. No tool takes or
// returns a password, a token or an invite.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { api, ensureServer, resolveFile } from "../client.ts";
import * as S from "../schemas.ts";
import { tool } from "../tool.ts";

const HOUR = 60 * 60 * 1000;

export function register(server: McpServer) {
  tool(server, "share_file", "Publish a Cloud file as a link. The file must be in a Cloudflare Cloud (move_to_cloud). The Canvas app asks the person to Allow or Deny what is published (boards, mode, expiry, comments), unless they turned on Settings > Cloud \"Agents can move and share files without asking\", which only they can; in password mode the person types the password in the app first. Without the app this answers needs_app. Boards default to the current page. Publishing again updates the same link with a new version. After that the link keeps itself current: about 25 seconds after the file's last edit (from the app, these tools or a teammate) Canvas publishes a new version by itself, with the same boards scope, access and comments, so there is no need to call this again to update it (get_share shows autoUpdate). Answers { url, mode, version }.", {
    file: S.fileRequired,
    mode: z.enum(["link", "password"]).describe("link: anyone with the link. password: the person sets the password in the app"),
    scope: z.object({ page: z.string().optional(), boards: z.array(z.string()).max(40).optional() }).optional().describe("A page id, or exact board ids. Default: the current page"),
    comments: z.boolean().optional().describe("Let visitors leave comments (default true)"),
    expiresDays: z.union([z.literal(7), z.literal(30), z.null()]).optional().describe("Days until the link stops working, or null for never (default)"),
  }, async (a) => {
    await ensureServer();
    const file = await resolveFile(a.file);
    return api("POST", "/api/share/publish", { file, mode: a.mode, ...(a.scope ? { scope: a.scope } : {}), ...(a.comments !== undefined ? { comments: a.comments } : {}), ...(a.expiresDays !== undefined ? { expiresDays: a.expiresDays } : {}) }, { timeoutMs: HOUR });
  });

  tool(server, "unshare_file", "Stop sharing a file: its link stops working at once. No prompt; the person can always take a share back.", { file: S.fileRequired }, async (a) => {
    await ensureServer();
    return api("POST", "/api/share/stop", { file: await resolveFile(a.file) });
  }, { destructiveHint: true });

  tool(server, "get_share", "Is this file shared, and how: { shared: false } or { shared: true, mode, url, version, updatedAt, guestThreads, autoUpdate }. guestThreads counts comments visitors left. autoUpdate is how the link keeps itself current after edits: { on, scope ({ page } picks up new boards on that page, { boards } stays exactly those), pending (an edit waits to be published), lastPublished, lastVersion, lastError ({ code, message, at } or null) }, or null when this Mac does not keep it current.", { file: S.fileRequired }, async (a) => {
    await ensureServer();
    const r = await api<any>("GET", "/api/share?file=" + encodeURIComponent(await resolveFile(a.file)));
    if (!r.shared) return { shared: false };
    return { shared: true, mode: r.mode, url: r.url, version: r.liveVersion, updatedAt: r.updatedAt, guestThreads: r.guestThreads, comments: r.comments, expiresAt: r.expiresAt, autoUpdate: r.autoUpdate ?? null };
  }, { readOnlyHint: true });
}
