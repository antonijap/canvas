import { afterEach, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import type { LayerBox, ShareData } from "../../../protocol-share.ts";
import { newShareId } from "../../../protocol-share.ts";
import { board, createShare, E, limiter, newFile, ok, ORIGIN, ownerCall, publicCall, publish, shareStub, team } from "./share-helpers.ts";

afterEach(() => { vi.restoreAllMocks(); });

const HEADERS = ["content-security-policy", "x-robots-tag", "referrer-policy", "cache-control", "x-content-type-options"];
function expectSecureHeaders(r: Response) {
  const csp = r.headers.get("content-security-policy")!;
  for (const d of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self'", "connect-src 'self'",
    "frame-ancestors 'none'", "base-uri 'none'", "form-action 'self'"]) expect(csp).toContain(d);
  expect(r.headers.get("x-robots-tag")).toContain("noindex");
  expect(r.headers.get("referrer-policy")).toBe("no-referrer");
  expect(r.headers.get("cache-control")).toBe("no-store");
  expect(r.headers.get("x-content-type-options")).toBe("nosniff");
}

async function linkShare() {
  const file = await newFile();
  const { id } = await createShare(file);
  const boards = [await board(0), await board(1, "Page 2", 200, 100)];
  await publish(id, boards);
  return { id, file, boards };
}

async function passwordShare(password = "correct horse") {
  const { id, file, boards } = await linkShare();
  await ok(await ownerCall("PATCH", `/v1/shares/${id}`, { mode: "password", password }));
  return { id, file, boards };
}

const csrfOf = (html: string) => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";
const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

async function unlock(id: string, password: string, init: { origin?: string | null; csrf?: string } = {}, over = {}) {
  const csrf = init.csrf ?? csrfOf(await (await publicCall(`/s/${id}`)).text());
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
  if (init.origin !== null) headers.origin = init.origin ?? ORIGIN;
  return publicCall(`/s/${id}/unlock`, { method: "POST", headers, body: form({ csrf, password }) }, { RL_UNLOCK: limiter(true), ...over });
}

describe("one 404 for every refusal", () => {
  it("answers the same page and headers for unknown, revoked, expired, private, unpublished and locked links", async () => {
    const unknown = await publicCall(`/s/${newShareId()}`);
    const body = await unknown.text();
    expect(unknown.status).toBe(404);
    expectSecureHeaders(unknown);

    const revoked = await linkShare();
    await ownerCall("DELETE", `/v1/shares/${revoked.id}`);
    const priv = await linkShare();
    await ok(await ownerCall("PATCH", `/v1/shares/${priv.id}`, { mode: "private" }));
    const unpublished = await createShare(await newFile());
    const expired = await linkShare();
    await ok(await ownerCall("PATCH", `/v1/shares/${expired.id}`, { expiresDays: 7 }));
    const locked = await passwordShare();

    const answers = [
      await publicCall(`/s/${revoked.id}`), await publicCall(`/s/${revoked.id}/data`), await publicCall(`/s/${revoked.id}/v/1/b/0.png`),
      await publicCall(`/s/${priv.id}`), await publicCall(`/s/${priv.id}/data`),
      await publicCall(`/s/${unpublished.id}`),
      await publicCall(`/s/${locked.id}/data`), await publicCall(`/s/${locked.id}/v/1/b/0.png`), await publicCall(`/s/${locked.id}/v/1/l/0`),
      await publicCall("/s/not-a-share-id"), await publicCall(`/s/${newShareId()}/x`),
    ];
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 8 * 86400_000);
    answers.push(await publicCall(`/s/${expired.id}`), await publicCall(`/s/${expired.id}/v/1/b/0.png`));
    for (const r of answers) {
      expect(r.status).toBe(404);
      expect(await r.text()).toBe(body);
      expect(HEADERS.map(h => r.headers.get(h))).toEqual(HEADERS.map(h => unknown.headers.get(h)));
    }
  });

  it("keeps nothing in storage for an unknown link, whatever is asked of it", async () => {
    const id = newShareId();
    for (const path of [`/s/${id}`, `/s/${id}/data`, `/s/${id}/v/1/b/0.png`, `/s/${id}/v/1/l/0`]) expect((await publicCall(path)).status).toBe(404);
    const stub = shareStub(id);
    expect(await stub.unlock("guess")).toMatchObject({ ok: false });
    expect(await stub.revocation()).toEqual({ state: "live" });
    expect(await stub.unlockAttempts()).toBe(0);
    const tables = await runInDurableObject(stub, (_s, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\'").one().n);
    expect(tables).toBe(0);
  });

  it("refuses a cookie from before a password change with the same 404", async () => {
    const { id } = await passwordShare();
    const set = (await unlock(id, "correct horse")).headers.get("set-cookie")!;
    const cookie = set.split(";")[0];
    expect((await publicCall(`/s/${id}/data`, { cookie })).status).toBe(200);
    await ok(await ownerCall("PATCH", `/v1/shares/${id}`, { password: "battery staple" }));
    const stale = await publicCall(`/s/${id}/data`, { cookie });
    expect(stale.status).toBe(404);
    expect(await stale.text()).toBe(await (await publicCall(`/s/${newShareId()}`)).text());
    expect(await (await publicCall(`/s/${id}`, { cookie })).text()).toContain("needs a password");
  });
});

describe("headers", () => {
  it("sends the full header set on pages, data, pictures, layers, scripts, styles and robots.txt", async () => {
    const { id } = await linkShare();
    for (const path of [`/s/${id}`, `/s/${id}/data`, `/s/${id}/v/1/b/0.png`, `/s/${id}/v/1/l/0`, "/_s/viewer.js", "/_s/viewer.css", "/robots.txt"]) {
      const r = await publicCall(path);
      expect(r.status, path).toBe(200);
      expectSecureHeaders(r);
    }
  });

  it("allows the Turnstile frame and script only when a site key is configured", async () => {
    const without = (await publicCall("/robots.txt")).headers.get("content-security-policy")!;
    expect(without).not.toContain("challenges.cloudflare.com");
    const withKey = (await publicCall("/robots.txt", {}, { TURNSTILE_SITEKEY: "0x4AAAAAAA-test" })).headers.get("content-security-policy")!;
    expect(withKey).toContain("script-src 'self' https://challenges.cloudflare.com");
    expect(withKey).toContain("frame-src https://challenges.cloudflare.com");
  });

  it("tells every robot to stay away", async () => {
    expect(await (await publicCall("/robots.txt")).text()).toBe("User-agent: *\nDisallow: /\n");
  });

  it("serves the viewer script and style as static files", async () => {
    const js = await publicCall("/_s/viewer.js");
    expect(js.headers.get("content-type")).toContain("text/javascript");
    expect(await js.text()).toContain("canvas-guest-name:");
    expect((await publicCall("/_s/viewer.css")).headers.get("content-type")).toContain("text/css");
  });

  it("answers null for paths that are not public, so the router goes on", async () => {
    expect(await publicCall("/v1/info")).toBeNull();
  });
});

describe("a link share", () => {
  it("serves the viewer shell with the share id and a CSRF token, but no title or data", async () => {
    const { id } = await linkShare();
    const html = await (await publicCall(`/s/${id}`)).text();
    expect(html).toContain(`data-share="${id}"`);
    expect(html).toMatch(/data-csrf="[A-Za-z0-9_-]{43}"/);
    expect(html).toContain(`<script src="/_s/viewer.js" defer></script>`);
    expect(html).not.toContain("Studio review");
    expect(html).not.toMatch(/<script>|style="/);
  });

  it("serves the live version's boards without hashes or sizes, and boxes per board", async () => {
    const { id } = await linkShare();
    const data = await ok<ShareData>(await publicCall(`/s/${id}/data`));
    expect(data).toMatchObject({ title: "Studio review", version: 1, comments: true });
    expect(Date.parse(data.updatedAt!)).toBeGreaterThan(0);
    expect(await ok(await publicCall(`/s/${id}/version`))).toEqual({ version: 1, updatedAt: data.updatedAt });
    expect(data.boards).toEqual([
      { n: 0, pageLabel: "Page 1", w: 400, h: 300, logicalW: 200, logicalH: 150 },
      { n: 1, pageLabel: "Page 2", w: 200, h: 100, logicalW: 100, logicalH: 50 },
    ]);
    expect(await ok<LayerBox[]>(await publicCall(`/s/${id}/v/1/l/1`))).toEqual([
      { l: "l3", x: 0.1, y: 0.1, w: 0.5, h: 0.5, z: 1 }, { l: "l4", x: 0.2, y: 0.2, w: 0.2, h: 0.2, z: 2 }]);
  });

  it("streams the board's exact PNG bytes and refuses another version's", async () => {
    const { id, boards } = await linkShare();
    const r = await publicCall(`/s/${id}/v/1/b/1.png`);
    expect(r.headers.get("content-type")).toBe("image/png");
    expect(new Uint8Array(await r.arrayBuffer())).toEqual(boards[1].bytes);
    expect((await publicCall(`/s/${id}/v/2/b/1.png`)).status).toBe(404);
    expect((await publicCall(`/s/${id}/v/1/b/9.png`)).status).toBe(404);
  });

  it("streams a picture larger than one storage chunk", async () => {
    const { id } = await createShare(await newFile());
    const big = await board(0, "Page 1", 400, 300, 2.5 * 1024 * 1024);
    await publish(id, [big]);
    expect(new Uint8Array(await (await publicCall(`/s/${id}/v/1/b/0.png`)).arrayBuffer())).toEqual(big.bytes);
  });

  it("refuses the next picture once sharing stops", async () => {
    const { id } = await linkShare();
    expect((await publicCall(`/s/${id}/v/1/b/0.png`)).status).toBe(200);
    await ownerCall("DELETE", `/v1/shares/${id}`);
    expect((await publicCall(`/s/${id}/v/1/b/0.png`)).status).toBe(404);
  });

  it("checks the view rate limit before asking the Share", async () => {
    const { id } = await linkShare();
    const rl = limiter(false);
    const before = await team().count("leasePublic");
    expect((await publicCall(`/s/${id}`, {}, { RL_VIEW: rl })).status).toBe(429);
    expect((await publicCall(`/s/${id}/v/1/b/0.png`, {}, { RL_VIEW: rl })).status).toBe(429);
    expect(rl.calls).toBe(2);
    expect(await team().count("leasePublic")).toBe(before);
  });
});

describe("the day's public budget", () => {
  it("leases blocks from the Team and says busy until 00:00 UTC once the day is spent", async () => {
    const { id } = await linkShare();
    await team().setPublicLeft(0);
    try {
      const r = await publicCall(`/s/${id}`);
      expect(r.status).toBe(503);
      expect(await r.text()).toContain("This link is busy until 00:00 UTC");
      expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
      expectSecureHeaders(r);
    } finally { await team().setPublicLeft(1_000_000_000); }
  });

  it("asks the Team once per block, not per request", async () => {
    const { id } = await linkShare();
    const before = await team().count("leasePublic");
    for (let i = 0; i < 5; i++) await publicCall(`/s/${id}/v/1/b/0.png`);
    expect(await team().count("leasePublic") - before).toBe(1);
  });
});

describe("password links", () => {
  it("shows a password form with a CSRF token and no data", async () => {
    const { id } = await passwordShare();
    const html = await (await publicCall(`/s/${id}`)).text();
    expect(html).toContain(`action="/s/${id}/unlock"`);
    expect(csrfOf(html)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(html).not.toContain("viewer.js");
  });

  it("sets a 7-day __Host- cookie for the right password and serves data with it", async () => {
    const { id } = await passwordShare();
    const r = await unlock(id, "correct horse");
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe(`/s/${id}`);
    const set = r.headers.get("set-cookie")!;
    expect(set).toMatch(new RegExp(`^__Host-s${id}=\\d+\\.[A-Za-z0-9_-]{43}; `));
    for (const a of ["Max-Age=604800", "Path=/", "Secure", "HttpOnly", "SameSite=Lax"]) expect(set).toContain(a);
    expect(set).not.toContain("Domain");
    expect((await publicCall(`/s/${id}/data`, { cookie: set.split(";")[0] })).status).toBe(200);
  });

  it("gives no working cookie for the old password when the password changes during the unlock", async () => {
    const { id } = await passwordShare("old secret");
    const stub = shareStub(id);
    // The unlock's PBKDF2 waits until the password change has landed.
    const real = crypto.subtle.deriveBits.bind(crypto.subtle);
    let release = () => {}, waiting = false;
    const gate = new Promise<void>(r => { release = r; });
    vi.spyOn(crypto.subtle, "deriveBits").mockImplementation(async (...args: Parameters<SubtleCrypto["deriveBits"]>) => {
      if (!waiting) { waiting = true; await gate; }
      return real(...args);
    });
    const pending = stub.unlock("old secret");
    while (!waiting) await new Promise(r => setTimeout(r, 5));
    await stub.setAccess({ password: "new secret" });
    release();
    const r = await pending;
    const works = r.ok && (await publicCall(`/s/${id}/data`, { cookie: `__Host-s${id}=${r.cookie}` })).status === 200;
    expect(works).toBe(false);
  });

  it("refuses a wrong password, counts the attempt and sets no cookie", async () => {
    const { id } = await passwordShare();
    const r = await unlock(id, "wrong");
    expect(r.status).toBe(401);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await r.text()).toContain("That password is not right.");
    expect(await shareStub(id).unlockAttempts()).toBe(1);
  });

  it("counts attempts before hashing: past 30 in an hour, even the right password is refused without PBKDF2", async () => {
    const { id } = await passwordShare();
    const csrf = csrfOf(await (await publicCall(`/s/${id}`)).text());
    for (let i = 0; i < 30; i++) expect((await unlock(id, `guess ${i}`, { csrf })).status).toBe(401);
    const derive = vi.spyOn(crypto.subtle, "deriveBits");
    const r = await unlock(id, "correct horse", { csrf });
    expect(r.status).toBe(429);
    expect(await r.text()).toContain("Too many tries");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(derive).not.toHaveBeenCalled();
    expect(await shareStub(id).unlockAttempts()).toBe(31);
  });

  it("refuses an unlock without the exact Origin, with a bad CSRF token or over 1 KB, before counting", async () => {
    const { id } = await passwordShare();
    expect((await unlock(id, "correct horse", { origin: null })).status).toBe(403);
    expect((await unlock(id, "correct horse", { origin: "https://evil.example.com" })).status).toBe(403);
    expect((await unlock(id, "correct horse", { origin: ORIGIN + ":443" })).status).toBe(403);
    expect((await unlock(id, "correct horse", { csrf: "A".repeat(43) })).status).toBe(403);
    expect((await unlock(id, "x".repeat(1100))).status).toBe(413);
    expect(await shareStub(id).unlockAttempts()).toBe(0);
  });

  it("checks the unlock rate limit before the Share counts anything", async () => {
    const { id } = await passwordShare();
    const rl = limiter(false);
    expect((await unlock(id, "correct horse", {}, { RL_UNLOCK: rl })).status).toBe(429);
    expect(rl.calls).toBe(1);
    expect(await shareStub(id).unlockAttempts()).toBe(0);
  });

  it("treats a password share's CSRF token as dead after a gen bump", async () => {
    const { id } = await passwordShare();
    const csrf = csrfOf(await (await publicCall(`/s/${id}`)).text());
    await ok(await ownerCall("PATCH", `/v1/shares/${id}`, { password: "battery staple" }));
    expect((await unlock(id, "battery staple", { csrf })).status).toBe(403);
  });

  it("escapes what it puts in a page", async () => {
    expect(E.COOKIE_KEY).toBeTruthy();
    const { escapeHtml } = await import("../src/share/page.ts");
    expect(escapeHtml(`<img src=x onerror="a">'&`)).toBe("&lt;img src=x onerror=&quot;a&quot;&gt;&#39;&amp;");
  });
});
