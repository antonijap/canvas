// Owner share routes (SHARE_ROUTES.owner), after the router checked the ccd_ bearer. The caller must own or have
// created the file, or own the Cloud. Answers null for any other path so the router goes on.
import { isShareId, newShareId } from "../../../../protocol-share.ts";
import type { ExpiresDays, ShareInfo, ShareMode, VersionLayers } from "../../../../protocol-share.ts";
import { isPortError } from "../ports.ts";
import type { Me, Port, RouteShareOwner, WorkerEnv } from "../ports.ts";
import { capsFor } from "./caps.ts";
import { json, readJsonAtMost, ShareHttpError } from "./http.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SMALL_JSON = 64 * 1024;

const error = (status: number, code: string, message: string) => json({ code, message }, status);
const notFound = () => error(404, "not_found", "No such share");
const answer = <T>(x: Port<T>, ok: (v: T) => Response) => isPortError(x) ? error(x.status, x.error, x.message) : ok(x);

async function mayManage(env: WorkerEnv, me: Me, file: string): Promise<boolean | null> {
  const owner = await env.TEAM.getByName("team").fileOwner(file);
  if (!owner) return null;
  return me.role === "owner" || owner.owner === me.id || owner.creator === me.id;
}

/** A link's address: the Cloud's custom domain when it has one (SHARE_DOMAIN, set by the installer), else this origin. */
const HOST = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const linkOrigin = (req: Request, env: WorkerEnv) =>
  env.SHARE_DOMAIN && HOST.test(env.SHARE_DOMAIN) ? `https://${env.SHARE_DOMAIN}` : new URL(req.url).origin;
const withUrl = (req: Request, env: WorkerEnv, info: ShareInfo): ShareInfo => ({ ...info, url: `${linkOrigin(req, env)}/s/${info.id}` });

/** Hands the Room the share's current mirror; tried twice, then the route answers 503 and the app retries. */
async function mirror(env: WorkerEnv, file: string, info: ShareInfo) {
  const m = { id: info.id, gen: info.gen, active: info.mode !== "private", comments: info.comments };
  for (let i = 0; i < 2; i++) {
    try { await env.ROOM.getByName(file).setShare(m); return true; } catch { /* once more */ }
  }
  return false;
}

export const routeShareOwner: RouteShareOwner = async (req, env, me) => {
  try { return await route(req, env, me); }
  catch (e) {
    if (e instanceof ShareHttpError) return error(e.status, e.code, e.message);
    return error(500, "server", "Could not process the request");
  }
};

async function route(req: Request, env: WorkerEnv, me: Me): Promise<Response | null> {
  const url = new URL(req.url), path = url.pathname, method = req.method;
  const files = /^\/v1\/files\/([^/]+)\/shares$/.exec(path);
  if (path === "/v1/shares") {
    if (method !== "GET") return error(405, "invalid", "Method not allowed");
    // Straight from the Team's index: a file moved out or in Trash keeps its entry until its links are revoked.
    const list: { id: string; file: string }[] = [];
    for (const s of await env.TEAM.getByName("team").allShares()) if (me.role === "owner" || await mayManage(env, me, s.file)) list.push(s);
    return json({ shares: list });
  }
  const share = /^\/v1\/shares\/([^/]+)(?:\/versions(?:\/(\d{1,9})\/(?:boards\/(\d{1,3})|(layers|commit)))?)?$/.exec(path);
  if (!files && !share) return null;
  const caps = capsFor(env);

  if (files) {
    const file = files[1];
    if (!UUID.test(file)) return notFound();
    if (method !== "GET" && method !== "POST") return error(405, "invalid", "Method not allowed");
    const may = await mayManage(env, me, file);
    if (may === null) return error(404, "not_found", "No such file");
    if (!may) return error(403, "forbidden", "Only the file's owner can share it");
    if (method === "GET") {
      const list: ShareInfo[] = [];
      for (const id of await env.TEAM.getByName("team").sharesFor(file)) {
        const info = await env.SHARE.getByName(id).info();
        if (info) list.push(withUrl(req, env, info));
      }
      return json({ shares: list });
    }
    const body = await readJsonAtMost(req, SMALL_JSON) as { title?: unknown; mode?: unknown; comments?: unknown; expiresDays?: unknown } | null;
    if (!body || typeof body !== "object") return error(400, "invalid", "JSON body required");
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 200) : "Shared design";
    const mode = (body.mode ?? "link") as ShareMode;
    const comments = body.comments ?? true;
    const expiresDays = (body.expiresDays ?? null) as ExpiresDays;
    const id = newShareId();
    const added = await env.TEAM.getByName("team").addShare({ id, file, by: me.id });
    if (isPortError(added)) return error(added.status, added.error, added.message);
    const stub = env.SHARE.getByName(id);
    const created = await stub.create({ id, file, title, mode, comments: comments as boolean, expiresDays, by: me.id });
    if (isPortError(created)) {
      await env.TEAM.getByName("team").removeShare(id).catch(() => {});
      return error(created.status, created.error, created.message);
    }
    if (!await mirror(env, file, created)) return error(503, "server", "Could not reach the file's room; try again");
    return json(withUrl(req, env, created));
  }

  const [, id, v, n, action] = share!;
  if (!isShareId(id)) return notFound();
  const stub = env.SHARE.getByName(id);
  const info = await stub.info();
  if (!info) {
    // A stop that is still retrying may be pushed on by any member: it can only finish what the owner started.
    if (method === "DELETE" && !v) {
      const state = await stub.revocation();
      if (state.state === "revoking") return json(await stub.revoke());
    }
    return notFound();
  }
  const may = await mayManage(env, me, info.file);
  if (!may) return may === null ? notFound() : error(403, "forbidden", "Only the file's owner can change its link");

  if (!v) {
    if (path.endsWith("/versions")) {
      if (method === "GET") return json(await stub.liveBoards());
      if (method !== "POST") return error(405, "invalid", "Method not allowed");
      const manifest = await readJsonAtMost(req, SMALL_JSON);
      if (!manifest || typeof manifest !== "object") return error(400, "invalid", "JSON body required");
      return answer(await stub.stage(manifest as never), x => json(x));
    }
    if (method === "PATCH") {
      const patch = await readJsonAtMost(req, SMALL_JSON);
      if (!patch || typeof patch !== "object" || Array.isArray(patch)) return error(400, "invalid", "JSON body required");
      const next = await stub.setAccess(patch);
      if (isPortError(next)) return error(next.status, next.error, next.message);
      if (!await mirror(env, info.file, next)) return error(503, "server", "Could not reach the file's room; try again");
      return json(withUrl(req, env, next));
    }
    if (method === "DELETE") return json(await stub.revoke());
    return error(405, "invalid", "Method not allowed");
  }

  const version = Number(v);
  if (n !== undefined) {
    if (method !== "PUT") return error(405, "invalid", "Method not allowed");
    const length = Number(req.headers.get("content-length") ?? "0");
    if (length > caps.pngBytes) return error(413, "quota", "A board picture is too large");
    if (!req.body) return error(400, "invalid", "PNG body required");
    return answer(await stub.putBoard(version, Number(n), req.body), x => json(x));
  }
  if (action === "layers") {
    if (method !== "PUT") return error(405, "invalid", "Method not allowed");
    const body = await readJsonAtMost(req, caps.opsJsonBytes) as VersionLayers | null;
    if (!body || typeof body !== "object") return error(400, "invalid", "JSON body required");
    return answer(await stub.putLayers(version, body.boards, body.map), x => json(x));
  }
  if (method !== "POST") return error(405, "invalid", "Method not allowed");
  const body = await readJsonAtMost(req, SMALL_JSON) as { expect?: unknown } | null;
  if (!body || typeof body !== "object" || !("expect" in body)) return error(400, "invalid", "expect is required");
  const committed = await stub.commit(version, body.expect as number | null);
  if (isPortError(committed)) return error(committed.status, committed.error, committed.message);
  if (!await mirror(env, info.file, committed)) return error(503, "server", "Could not reach the file's room; try again");
  return json(withUrl(req, env, committed));
}
