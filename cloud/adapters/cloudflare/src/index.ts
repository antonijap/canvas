// The Worker's fetch: routes, cheap refusals, then the Durable Objects. In order (protocol-share.ts ROUTE_AUTH):
// public share routes (/s/*, /_s/*, /robots.txt) go to the share package before any auth; everything under /v1/
// refuses browsers (Origin or Sec-Fetch-Site present); /v1/info is open; /v1/bootstrap takes the owner token and
// /v1/join a ccj_ code, both before any ccd_ check; every other route needs a ccd_ device bearer. A malformed bearer
// costs one RL_AUTH count and never reaches the Team; every refusal is the same 401 (429 once RL_AUTH says so).

import { FILE_TRANSFER, FILE_TRANSFER_PARTS } from "../../../file-transfer.ts";
import { EXTENDED_BLOB_PATHS, FILES_PROTOCOL, WHITEBOARD } from "../../../protocol-files.ts";
import { COMMENTS_CAPABILITIES_HEADER, LIMITS, PER_VOTE_DESIGN, PROTOCOL_VERSION, supportsPrivateVoteViews, voteRoomCapabilities, type ServerInfo } from "../../../protocol.ts";
import { cleanCfOrigin, formatInviteV2, routeAuth, SHARE_ROUTES, type RouteAuth } from "../../../protocol-share.ts";
import { route as routeComments } from "../../../core/router.ts";
import { bearer, parseSecret } from "./auth.ts";
import { docRoomOf, roomOf, teamOf, type Env } from "./env.ts";
import { errorResponse, failure, HttpError, json, readJson, sinceValue, uuid } from "./http.ts";
import { limitsFor } from "./limits.ts";
import { isPortError, type Me, type WorkerEnv } from "./ports.ts";
import { routePublic, routeShareOwner } from "./share/index.ts";

export { Team } from "./team.ts";
export { Room } from "./room.ts";
export { Share } from "./share/index.ts";

const SMALL_BODY = 4 * 1024;
const UNAUTHENTICATED = "A valid device token is required";
const isShareOwnerRoute = (method: string, path: string) =>
  Object.values(SHARE_ROUTES.owner).some(r => r.method === method && routeAuth(method, path)?.path === r.path);

function serverInfo(env: Env): ServerInfo & { hostId: string } {
  return {
    protocol: PROTOCOL_VERSION, filesProtocol: FILES_PROTOCOL, server: env.SERVER_VERSION,
    capabilities: ["comments", "hosted", "files", FILE_TRANSFER, FILE_TRANSFER_PARTS, EXTENDED_BLOB_PATHS, WHITEBOARD, ...voteRoomCapabilities(true), PER_VOTE_DESIGN],
    hostId: env.INSTALL_ID, limits: limitsFor(env),
  };
}

/** A failed sign-in: one RL_AUTH count by address, then the same 401 for every reason (429 once the binding says no). */
async function refused(req: Request, env: Env): Promise<Response> {
  const key = req.headers.get("cf-connecting-ip") ?? "unknown";
  let ok = true;
  try { ok = (await env.RL_AUTH.limit({ key })).success; } catch { ok = true; }
  return ok
    ? failure(401, "unauthenticated", UNAUTHENTICATED, {})
    : failure(429, "quota", "Too many failed sign-ins", { retryAfterSec: limitsFor(env).rate.periodSec });
}

const publicMe = (me: Me) => ({ id: me.id, email: me.email, name: me.name, role: me.role });

/** The request as a Room gets it: every client header named x-canvas-internal-* goes, the caller goes in one. */
function forward(req: Request, me: Me): Request {
  const headers = new Headers(req.headers);
  for (const name of [...headers.keys()]) if (name.startsWith("x-canvas-internal-")) headers.delete(name);
  headers.set("x-canvas-internal-me", JSON.stringify(me));
  return new Request(req, { headers });
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname, method = req.method;
  if (path.startsWith("/s/") || path.startsWith("/_s/") || path === "/robots.txt")
    return (await routePublic(req, env as unknown as WorkerEnv)) ?? failure(404, "not_found", "Not found");
  if (!path.startsWith("/v1/")) return failure(404, "not_found", "Not found");
  // Browsers are not served the API: only Canvas, which sends neither header.
  if (req.headers.has("origin") || req.headers.has("sec-fetch-site")) return failure(403, "forbidden", "Browsers are not served");
  if ([...req.headers.keys()].some(k => k.startsWith("x-canvas-internal-"))) return failure(401, "unauthenticated", UNAUTHENTICATED);
  // A /v1 route the table does not name still needs a member token first, so nothing is said to a stranger.
  const rule: Pick<RouteAuth, "auth" | "path"> = routeAuth(method, path) ?? { auth: "ccd-member", path: "" };
  if (rule.auth === "app" || rule.auth === "none" && !(path === "/v1/info" && method === "GET")) return failure(404, "not_found", "Not found");
  const binary = method === "PUT" && /^\/v1\/files\/[^/]+\/(import\/blobs|(import\/)?uploads\/[^/]+(\/parts\/\d+)?)$/.test(path);
  if (method !== "GET" && !binary && !isShareOwnerRoute(method, path)) {
    const type = (req.headers.get("content-type") ?? "").split(";", 1)[0].trim().toLowerCase();
    if (type !== "application/json") return failure(415, "invalid", "JSON required");
  }
  const team = teamOf(env);

  if (rule.auth === "none") return json(200, serverInfo(env));

  if (rule.auth === "owner-bootstrap") {
    const token = bearer(req);
    if (!parseSecret("ccd", token)) return refused(req, env);
    const body = await readJson(req, SMALL_BODY).catch(() => ({}));
    let reset: { gen: number; hash: string } | null = null;
    try { const r = env.OWNER_RESET ? JSON.parse(env.OWNER_RESET) : null; if (r && Number.isSafeInteger(r.gen) && typeof r.hash === "string") reset = { gen: r.gen, hash: r.hash }; } catch { reset = null; }
    const me = await team.bootstrap(token!, { name: String(body?.device?.name ?? body?.device ?? "") }, reset);
    if (isPortError(me)) return me.status === 401 ? refused(req, env) : failure(me.status, me.error, me.message);
    return json(200, { hostId: me.hostId, me: publicMe(me) });
  }

  if (rule.auth === "ccj") {
    const code = bearer(req);
    if (!parseSecret("ccj", code)) return refused(req, env);
    const body = await readJson(req, SMALL_BODY);
    const me = await team.join(code!, { token: body?.token, device: { name: String(body?.device?.name ?? body?.device ?? "") } });
    if (isPortError(me)) return me.status === 401 ? refused(req, env) : failure(me.status, me.error, me.message);
    return json(200, { hostId: me.hostId, member: null, memberKey: null, me: publicMe(me) });
  }

  const token = bearer(req);
  if (!parseSecret("ccd", token)) return refused(req, env);
  const me = await team.identify(token!);
  if (!me) return refused(req, env);

  if (rule.auth === "ccd-owner") {
    if (me.role !== "owner") return failure(403, "forbidden", "Owner role required");
    if (path === "/v1/admin/lock") { await team.lock(); return json(200, { ok: true }); }
    if (path === "/v1/admin/people") return json(200, await team.people());
    if (path === "/v1/admin/invites") {
      const b = await readJson(req, SMALL_BODY);
      const out = await team.invite(b?.label, b?.role);
      if (isPortError(out)) return failure(out.status, out.error, out.message);
      const origin = cleanCfOrigin(url.origin);
      return json(200, { ...out, ...(origin ? { link: formatInviteV2({ name: typeof b?.name === "string" ? b.name : "Cloud", hostId: env.INSTALL_ID, origin, code: out.code }) } : {}) });
    }
    const person = /^\/v1\/admin\/people\/([^/]+)$/.exec(path)?.[1];
    if (person && method === "DELETE") return (await team.remove(person)) ? json(200, { ok: true }) : failure(404, "not_found", "No such person, or the owner");
    return failure(404, "not_found", "No such route");
  }

  // Share owner routes: the file's creator or the Cloud's owner (the share package checks /v1/shares/:s itself).
  if (rule.path && isShareOwnerRoute(method, path)) {
    const file = /^\/v1\/files\/([^/]+)\/shares$/.exec(path)?.[1];
    if (file) {
      const owner = await team.fileOwner(file);
      if (!owner) return failure(404, "not_found", "No such file");
      if (me.role !== "owner" && owner.creator !== me.id) return failure(403, "forbidden", "Only the file's creator or the Cloud's owner can share it");
    }
    return (await routeShareOwner(req, env as unknown as WorkerEnv, me)) ?? failure(404, "not_found", "No such route");
  }

  if (path === "/v1/me" && method === "GET") return json(200, { ...publicMe(me), hostId: env.INSTALL_ID });
  if (path === "/v1/members" && method === "GET") return json(200, await team.members());
  if (path === "/v1/usage" && method === "GET") {
    if (me.role !== "owner") return failure(403, "forbidden", "Owner role required");
    return json(200, await team.usage());
  }
  if (path === "/v1/files") {
    if (method === "GET") {
      const files = await team.fileList(url.searchParams.get("q") ?? "");
      return json(200, { files: files.map(row => ({ ...row, can_delete: me.role === "owner" || (me.role === "editor" && row.created_by === me.id) })), role: me.role, filesProtocol: FILES_PROTOCOL });
    }
    if (method !== "POST") return failure(405, "invalid", "GET or POST");
    if (me.role !== "owner" && me.role !== "editor") return failure(403, "read_only", "This Cloud is read only for you");
    const b = await readJson(req, limitsFor(env).jsonBytes);
    const id = b?.id ?? crypto.randomUUID();
    if (!uuid(id) || typeof b?.name !== "string" || !b.name.trim() || b.name.length > 200) return failure(400, "invalid", "A file needs a uuid and name");
    const registered = await team.registerFile(id, me, b.name);
    if (isPortError(registered)) return failure(registered.status, registered.error, registered.message);
    try {
      const out = await roomOf(env, id).create(me, { id, name: b.name, importing: b.importing === true, transfer: b.transfer === true, sourceVisible: b.sourceVisible === true, version: typeof b.version === "string" ? b.version : undefined });
      if (out.status >= 300) await team.fileDrop(id);
      return json(out.status, out.body);
    } catch (e) {
      await team.fileDrop(id).catch(() => {});
      throw e;
    }
  }
  const fileRoute = /^\/v1\/files\/([0-9a-f-]{36})(\/|$)/.exec(path);
  if (fileRoute && uuid(fileRoute[1])) return roomOf(env, fileRoute[1]).fetch(forward(req, me));

  // Comments-only documents.
  if (path === "/v1/docs" && method === "POST") {
    if (me.role !== "owner" && me.role !== "editor") return failure(403, "forbidden", "Owner or editor role required");
    const body = await readJson(req, limitsFor(env).opsJsonBytes);
    const doc = body && typeof body === "object" && "doc" in body ? body.doc : null;
    if (!uuid(doc)) return failure(400, "invalid", "doc must be a uuid");
    if (await team.fileRow(doc)) return failure(409, "conflict", "That id is a file");
    if (!await team.registerDoc(doc, me.id)) return failure(409, "quota", "This Cloud has too many documents");
    return json(200, { doc });
  }
  const design = /^\/v1\/docs\/([0-9a-f-]+)\/vote-design$/.exec(path);
  if (design && method === "PUT" && uuid(design[1]) && await team.hasDoc(design[1])) {
    if (me.role !== "owner" && me.role !== "editor") return failure(403, "forbidden", "Owner or editor role required");
    const value = await readJson(req, limitsFor(env).jsonBytes);
    const out = await docRoomOf(env, design[1]).docVoteDesign(me, value);
    if (out === "forbidden") return failure(403, "forbidden", "Owner or editor role required");
    return out ? json(200, { ok: true }) : failure(400, "invalid", "Invalid vote design");
  }
  const socket = /^\/v1\/docs\/([^/]+)\/socket$/.exec(path);
  if (socket && method === "GET") {
    if (!uuid(socket[1])) return failure(400, "invalid", "doc must be a uuid");
    if (!await team.hasDoc(socket[1])) return failure(404, "not_found", "Document is not registered");
    if (req.headers.get("upgrade")?.toLowerCase() !== "websocket") return failure(400, "invalid", "WebSocket upgrade required");
    return docRoomOf(env, socket[1]).fetch(forward(req, me));
  }
  const voting = supportsPrivateVoteViews(req.headers.get(COMMENTS_CAPABILITIES_HEADER)?.split(/\s*,\s*/));
  const result = await routeComments({
    kind: "cloudflare",
    team: () => ({ hasDoc: doc => team.hasDoc(doc) }),
    room: doc => ({
      read: async r => ({ status: 200, body: await docRoomOf(env, doc).docRead(doc, sinceValue(r.query.get("since") ?? "0"), voting ? me : undefined) }),
      submit: async r => {
        const body = await r.body() as { ops?: unknown } | null;
        const ops = body && typeof body === "object" && "ops" in body ? body.ops : null;
        if (!Array.isArray(ops)) throw new HttpError(400, "invalid", "ops must be a list");
        if (ops.length > LIMITS.opsPerMessage) throw new HttpError(429, "quota", "Too many ops in one message");
        const members = await team.members();
        return { status: 200, body: await docRoomOf(env, doc).docSubmit(doc, ops, me, voting, members) };
      },
    }),
  }, { method, path, query: url.searchParams, headers: req.headers, body: () => readJson(req, limitsFor(env).opsJsonBytes) });
  return json(result.status, result.body);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try { return await route(request, env); }
    catch (e) { return errorResponse(e); }
  },
} satisfies ExportedHandler<Env>;
