// Public link routes (SHARE_ROUTES.public): /s/*, /_s/viewer.js, /_s/viewer.css and /robots.txt. No bearer.
// Cheap checks first (id shape, method, exact Origin, body size), then the rate-limit binding, then the Share DO,
// which checks access on every request. Every refusal of a link is the same 404 page.
import { isShareId } from "../../../../protocol-share.ts";
import type { GuestCommentRequest, GuestMoveRequest, GuestPinsRequest } from "../../../../protocol-share.ts";
import { isPortError } from "../ports.ts";
import type { RateLimit, RoutePublic, WorkerEnv } from "../ports.ts";
import { capsFor } from "./caps.ts";
import { readCookie, setCookie } from "./cookies.ts";
import { checkCsrf, csrfToken } from "./csrf.ts";
import { readAtMost, readJsonAtMost, ShareHttpError } from "./http.ts";
import { busyPage, NOT_FOUND_PAGE, passwordPage, viewerPage } from "./page.ts";
import type { PasswordState } from "./page.ts";
import viewerJs from "./viewer.client.js";
import viewerCss from "./viewer.css";
import { verifyTurnstile } from "./turnstile.ts";

const UNLOCK_BODY = 1024;
const COMMENT_BODY = 16 * 1024;
const TURNSTILE = "https://challenges.cloudflare.com";

/** The headers on every public answer (spec section 4). */
export function publicHeaders(env: Pick<WorkerEnv, "TURNSTILE_SITEKEY">, type: string): Headers {
  const ts = env.TURNSTILE_SITEKEY ? ` ${TURNSTILE}` : "";
  return new Headers({
    "content-type": type,
    "content-security-policy": `default-src 'none'; script-src 'self'${ts}; style-src 'self'; img-src 'self'; connect-src 'self'; ` +
      `frame-src ${ts ? TURNSTILE : "'none'"}; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`,
    "x-robots-tag": "noindex, nofollow",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
  });
}

const HTML = "text/html; charset=utf-8";
const respond = (env: WorkerEnv, body: BodyInit | null, status: number, type: string, extra?: Record<string, string>) => {
  const headers = publicHeaders(env, type);
  for (const [k, v] of Object.entries(extra ?? {})) headers.set(k, v);
  return new Response(body, { status, headers });
};
const notFound = (env: WorkerEnv) => respond(env, NOT_FOUND_PAGE, 404, HTML);
const page = (env: WorkerEnv, html: string, status = 200) => respond(env, html, status, HTML);
const jsonAnswer = (env: WorkerEnv, body: unknown, status = 200) => respond(env, JSON.stringify(body), status, "application/json; charset=utf-8");
const problem = (env: WorkerEnv, status: number, code: string, message: string) => jsonAnswer(env, { code, message }, status);

function busy(env: WorkerEnv) {
  const exhausted = capsFor(env).publicExhausted;
  const now = new Date();
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return respond(env, busyPage(exhausted), 503, HTML, { "retry-after": String(Math.ceil((midnight - now.getTime()) / 1000)) });
}

const ip = (req: Request) => req.headers.get("cf-connecting-ip");

/** False when the binding refuses or is missing (fail closed). */
async function allowed(rl: RateLimit | undefined, req: Request): Promise<boolean> {
  if (!rl) return false;
  try { return (await rl.limit({ key: ip(req) ?? "unknown" })).success; } catch { return false; }
}

const limited = (env: WorkerEnv) => respond(env, "Too many requests. Wait a minute and try again.", 429, "text/plain; charset=utf-8", { "retry-after": "60" });
const sameOrigin = (req: Request) => req.headers.get("origin") === new URL(req.url).origin;

export const routePublic: RoutePublic = async (req, env) => {
  const path = new URL(req.url).pathname;
  if (path === "/robots.txt" || path === "/_s/viewer.js" || path === "/_s/viewer.css") {
    if (req.method !== "GET" && req.method !== "HEAD") return notFound(env);
    if (path === "/robots.txt") return respond(env, "User-agent: *\nDisallow: /\n", 200, "text/plain; charset=utf-8");
    return path.endsWith(".js") ? respond(env, viewerJs, 200, "text/javascript; charset=utf-8") : respond(env, viewerCss, 200, "text/css; charset=utf-8");
  }
  if (!path.startsWith("/s/") && path !== "/s") return null;
  try { return await route(req, env, path); }
  catch (e) {
    if (e instanceof ShareHttpError) return problem(env, e.status, e.code, e.message);
    return problem(env, 503, "server", "Something went wrong. Try again.");
  }
};

async function route(req: Request, env: WorkerEnv, path: string): Promise<Response> {
  const m = /^\/s\/([^/]+)(?:\/(data|version|unlock|comments|move|pins)|\/v\/(\d{1,9})\/(b|l)\/(\d{1,3})(\.png)?)?$/.exec(path);
  if (!m || !isShareId(m[1])) return notFound(env);
  const [, id, action, v, kind, n, ext] = m;
  const cookie = readCookie(req.headers.get("cookie"), id);
  const share = env.SHARE.getByName(id);

  if (req.method === "GET" && !action) {
    if (!await allowed(env.RL_VIEW, req)) return limited(env);
    if (v) {
      if ((kind === "b") !== (ext === ".png")) return notFound(env);
      if (kind === "b") {
        const png = await share.png(cookie, Number(v), Number(n));
        return png ? respond(env, png, 200, "image/png") : notFound(env);
      }
      const boxes = await share.layers(cookie, Number(v), Number(n));
      return boxes ? jsonAnswer(env, boxes) : notFound(env);
    }
    const access = await share.access(cookie);
    if (access.ok) return page(env, viewerPage(id, await csrfToken(env.COOKIE_KEY, id, access.gen, Date.now()), !!env.TURNSTILE_SITEKEY && access.comments));
    if (access.reason === "password") return page(env, passwordPage(id, await csrfToken(env.COOKIE_KEY, id, access.gen, Date.now()), "ask"));
    return access.reason === "busy" ? busy(env) : notFound(env);
  }
  if (req.method === "GET" && action === "data") {
    if (!await allowed(env.RL_VIEW, req)) return limited(env);
    const data = await share.data(cookie);
    return data ? jsonAnswer(env, data) : notFound(env);
  }
  if (req.method === "GET" && action === "version") {
    // The open viewer's check for a newer version: rate-limited, but not counted against the Cloud's daily budget.
    if (!await allowed(env.RL_VIEW, req)) return limited(env);
    const at = await share.version(cookie);
    return at ? jsonAnswer(env, at) : notFound(env);
  }
  if (req.method !== "POST" || !action || action === "data" || action === "version") return notFound(env);
  if (!sameOrigin(req)) return problem(env, 403, "forbidden", "This form must be sent from its own page");

  if (action === "unlock") {
    const type = req.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    if (type !== "application/x-www-form-urlencoded") return problem(env, 415, "invalid", "Form body required");
    const form = new URLSearchParams(new TextDecoder().decode(await readAtMost(req, UNLOCK_BODY)));
    if (!await allowed(env.RL_UNLOCK, req)) return limited(env);
    const access = await share.access(null);
    if (access.ok) return respond(env, null, 303, HTML, { location: `/s/${id}` });
    if (access.reason === "busy") return busy(env);
    if (access.reason !== "password") return notFound(env);
    if (!await checkCsrf(env.COOKIE_KEY, id, access.gen, form.get("csrf"), Date.now())) return problem(env, 403, "forbidden", "This form expired. Reload the page.");
    const result = await share.unlock(form.get("password") ?? "");
    if (result.ok) return respond(env, null, 303, HTML, { location: `/s/${id}`, "set-cookie": setCookie(id, result.cookie, result.maxAge) });
    if (result.reason === "not_found") return notFound(env);
    const state: PasswordState = result.reason;
    return page(env, passwordPage(id, await csrfToken(env.COOKIE_KEY, id, access.gen, Date.now()), state), state === "limited" ? 429 : 401);
  }

  const type = req.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (type !== "application/json") return problem(env, 415, "invalid", "JSON body required");
  const body = await readJsonAtMost(req, COMMENT_BODY) as GuestCommentRequest | null;
  if (!body || typeof body !== "object" || Array.isArray(body)) return problem(env, 400, "invalid", "JSON body required");
  if (action === "move" || action === "pins") {
    // No human check: a move or a read names only the guest's own comments, by the nonce their tab holds.
    if (!await allowed(env.RL_VIEW, req)) return limited(env);
    const access = await share.access(cookie);
    if (!access.ok) return access.reason === "busy" ? busy(env) : notFound(env);
    if (!await checkCsrf(env.COOKIE_KEY, id, access.gen, (body as { csrf?: unknown }).csrf as string, Date.now())) return problem(env, 403, "forbidden", "This page expired. Reload it.");
    const answer = action === "move"
      ? await share.guestMove(cookie, body as unknown as GuestMoveRequest)
      : await share.guestPins(cookie, body as unknown as GuestPinsRequest);
    if (isPortError(answer)) return answer.status === 404 ? notFound(env) : problem(env, answer.status, answer.error, answer.message);
    return jsonAnswer(env, answer);
  }
  // The human check first: a failed check costs no Durable Object call and never counts toward the rate limit.
  if (env.TURNSTILE_SECRET) {
    const check = await verifyTurnstile(env.TURNSTILE_SECRET, body.turnstile);
    if (!check.ok) {
      console.warn(`turnstile failed: ${check.codes.join(",")}`);
      return problem(env, 403, "forbidden", `The check did not pass (${check.codes.join(", ")}). Try again.`);
    }
  }
  if (!await allowed(env.RL_COMMENT, req)) return limited(env);
  const access = await share.access(cookie);
  if (!access.ok) return access.reason === "busy" ? busy(env) : notFound(env);
  if (!await checkCsrf(env.COOKIE_KEY, id, access.gen, body.csrf, Date.now())) return problem(env, 403, "forbidden", "This page expired. Reload it to comment.");
  const receipt = await share.guestComment(cookie, body, ip(req));
  if (isPortError(receipt)) return receipt.status === 404 ? notFound(env) : problem(env, receipt.status, receipt.error, receipt.message);
  return jsonAnswer(env, receipt);
}
