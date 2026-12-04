import { afterEach, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import type { GuestReceipt } from "../../../protocol-share.ts";
import { Share } from "../src/share/index.ts";
import { board, box, createShare, E, limiter, mapped, newFile, ok, ORIGIN, ownerCall, publicCall, publish, room, shareStub } from "./share-helpers.ts";

afterEach(() => { vi.restoreAllMocks(); });

const csrfOf = (html: string) => /data-csrf="([^"]+)"/.exec(html)?.[1] ?? "";
let nonces = 0;
const nonce = () => `nonce-${Date.now().toString(36)}-${++nonces}-abcdef`;

/** A link share with board 0 (layers l1 under l2) and board 1 (l3 under l4). */
async function live(opts: { comments?: boolean } = {}) {
  const file = await newFile();
  const { id } = await createShare(file, { comments: opts.comments ?? true });
  await publish(id, [await board(0), await board(1, "Page 2")], null, {
    boards: [{ n: 0, boxes: [box("l1", 1, 0, 0, 1, 1), box("l2", 5, 0.5, 0.5, 0.25, 0.25)] }, { n: 1, boxes: [box("l3", 1, 0, 0, 1, 1), box("l4", 2, 0, 0, 0.5, 0.5)] }],
    map: [mapped("l1", 0), mapped("l2", 0), mapped("l3", 1), mapped("l4", 1)],
  });
  const csrf = csrfOf(await (await publicCall(`/s/${id}`)).text());
  return { id, file, csrf };
}

function comment(id: string, body: Record<string, unknown>, init: { origin?: string | null } = {}, over = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (init.origin !== null) headers.origin = init.origin ?? ORIGIN;
  return publicCall(`/s/${id}/comments`, { method: "POST", headers, body: JSON.stringify(body) }, { RL_COMMENT: limiter(true), ...over });
}
const req = (csrf: string, extra: Record<string, unknown> = {}) =>
  ({ csrf, nonce: nonce(), name: "Ben", body: "Make the button bigger", n: 0, layer: "l2", fx: 0.5, fy: 0.25, version: 1, ...extra });

describe("an accepted guest comment", () => {
  it("reaches the Room as a guest thread on the private layer the opaque id maps to", async () => {
    const { id, file, csrf } = await live();
    const sent = req(csrf);
    const receipt = await ok<GuestReceipt>(await comment(id, sent));
    const threads = await room(file).threads();
    expect(threads).toHaveLength(1);
    expect(threads[0]).toMatchObject({
      shareId: id, nonce: sent.nonce, name: "Ben", body: "Make the button bigger",
      anchor: { page: "page-1", board: "board-0", nodeId: "node-l2", x: 0.5, y: 0.25 }, by: { guest: true },
    });
    expect(Object.keys(receipt).sort()).toEqual(["at", "fx", "fy", "id", "layer", "n", "nonce", "version"]);
    expect(receipt).toMatchObject({ nonce: sent.nonce, version: 1, n: 0, layer: "l2", fx: 0.5, fy: 0.25 });
    expect(JSON.stringify(receipt)).not.toMatch(/node-l2|board-0|page-1|seq|thread/);
  });

  it("cleans the name and body before the Room sees them", async () => {
    const { id, file, csrf } = await live();
    await ok(await comment(id, req(csrf, { name: "  Ben‮  ", body: "Line one\r\nLine two\u0007 " })));
    expect((await room(file).threads())[0]).toMatchObject({ name: "Ben", body: "Line one\nLine two" });
  });
});

describe("dedup and caps", () => {
  it("answers the same receipt for the same nonce and makes one thread", async () => {
    const { id, file, csrf } = await live();
    const sent = req(csrf);
    const first = await ok<GuestReceipt>(await comment(id, sent));
    const again = await ok<GuestReceipt>(await comment(id, sent));
    expect(again).toEqual(first);
    expect(await room(file).threads()).toHaveLength(1);
    expect(await shareStub(id).guestCounts()).toEqual({ today: 1, total: 1 });
  });

  it("counts a comment once when the Room's answer was lost and the guest retries", async () => {
    const { id, file, csrf } = await live();
    const sent = req(csrf);
    await room(file).failNext("guestComment", "lost");
    expect((await comment(id, sent)).status).toBe(503);
    expect(await shareStub(id).guestCounts()).toEqual({ today: 0, total: 0 });
    await ok(await comment(id, sent));
    expect(await room(file).threads()).toHaveLength(1);
    expect(await shareStub(id).guestCounts()).toEqual({ today: 1, total: 1 });
  });

  it("stops at 100 guest threads a day with a busy answer, and the Room sees no more", async () => {
    const { id, file, csrf } = await live();
    for (let i = 0; i < 100; i++) expect((await comment(id, req(csrf))).status).toBe(200);
    const r = await comment(id, req(csrf));
    expect(r.status).toBe(429);
    expect((await r.json<{ message: string }>()).message).toBe("This link is busy until 00:00 UTC");
    expect(await room(file).count("guestComment")).toBe(100);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86400_000);
    expect((await comment(id, req(csrf))).status).not.toBe(429);
  });

  it("lets only one of two comments racing through Turnstile take the day's last slot", async () => {
    const { id, file, csrf } = await live();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise(r => setTimeout(r, 20));
      return Response.json({ success: true });
    });
    const withSecret = { ...E, TURNSTILE_SECRET: "secret-test" };
    const results = await runInDurableObject(shareStub(id), (_i, state) => {
      state.storage.sql.exec("INSERT INTO counters (day, kind, n) VALUES (?, 'threads', 99)", new Date().toISOString().slice(0, 10));
      const share = new Share(state, withSecret);
      return Promise.all([1, 2].map(() => share.guestComment(null, req(csrf, { turnstile: "good-token" }) as never, "203.0.113.7")));
    });
    expect(results.filter(r => !("error" in r))).toHaveLength(1);
    expect(await room(file).count("guestComment")).toBe(1);
  });

  it("checks the comment rate limit before the Share counts anything", async () => {
    const { id, file, csrf } = await live();
    const rl = limiter(false);
    expect((await comment(id, req(csrf), {}, { RL_COMMENT: rl })).status).toBe(429);
    expect(rl.calls).toBe(1);
    expect(await shareStub(id).guestCounts()).toEqual({ today: 0, total: 0 });
    expect(await room(file).count("guestComment")).toBe(0);
  });
});

describe("refusals", () => {
  it("refuses comments when the owner turned them off, without calling the Room", async () => {
    const { id, file, csrf } = await live({ comments: false });
    const r = await comment(id, req(csrf));
    expect(r.status).toBe(403);
    expect(await room(file).count("guestComment")).toBe(0);
  });

  it("binds the layer lookup to the board: an id from another board is refused", async () => {
    const { id, file, csrf } = await live();
    expect((await comment(id, req(csrf, { n: 1, layer: "l2" }))).status).toBe(400);
    expect((await comment(id, req(csrf, { n: 0, layer: "l9" }))).status).toBe(400);
    expect((await comment(id, req(csrf, { n: 0, layer: "node-l2" }))).status).toBe(400);
    expect(await room(file).count("guestComment")).toBe(0);
  });

  it("binds the lookup to the live version: a comment on the old version is stale", async () => {
    const { id, file, csrf } = await live();
    await publish(id, undefined, 1);
    const r = await comment(id, req(csrf, { version: 1 }));
    expect(r.status).toBe(409);
    expect((await r.json<{ code: string }>()).code).toBe("stale");
    expect(await room(file).count("guestComment")).toBe(0);
  });

  it("refuses without the exact Origin or with a bad CSRF token", async () => {
    const { id, file, csrf } = await live();
    expect((await comment(id, req(csrf), { origin: null })).status).toBe(403);
    expect((await comment(id, req(csrf), { origin: "https://canvas-cloud-abc123.studio.workers.dev.example.com" })).status).toBe(403);
    expect((await comment(id, req("A".repeat(43)))).status).toBe(403);
    expect((await comment(id, req(csrf.slice(1) + "A"))).status).toBe(403);
    expect(await room(file).count("guestComment")).toBe(0);
  });

  it("refuses a body over 2,000 characters, an empty name and a place off the layer", async () => {
    const { id, csrf } = await live();
    expect((await comment(id, req(csrf, { body: "x".repeat(2001) }))).status).toBe(400);
    expect((await comment(id, req(csrf, { name: "   " }))).status).toBe(400);
    expect((await comment(id, req(csrf, { fx: 1.5 }))).status).toBe(400);
    expect((await comment(id, req(csrf, { nonce: "short" }))).status).toBe(400);
  });

  it("refuses a comment after sharing stops, and the Room refuses one already in flight", async () => {
    const { id, file, csrf } = await live();
    await ownerCall("DELETE", `/v1/shares/${id}`);
    expect((await comment(id, req(csrf))).status).toBe(404);
    expect(await room(file).count("guestComment")).toBe(0);
    expect(await room(file).guestComment(1, { shareId: id, nonce: nonce(), name: "Ben", body: "late", anchor: { x: 0, y: 0 } }))
      .toMatchObject({ status: 404 });
  });

  it("answers the Room's generation refusal as the same 404", async () => {
    const { id, file, csrf } = await live();
    await room(file).setShare({ id, gen: 9, active: true, comments: true });
    const r = await comment(id, req(csrf));
    expect(r.status).toBe(404);
    expect(await shareStub(id).guestCounts()).toEqual({ today: 0, total: 0 });
  });
});

describe("Turnstile", () => {
  it("checks the token with siteverify in the Worker, without the guest's IP", async () => {
    const { id, file, csrf } = await live();
    const calls: { url: string; body: FormData }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      calls.push({ url: String(input), body: init!.body as FormData });
      const good = (init!.body as FormData).get("response") === "good-token";
      return Response.json(good ? { success: true } : { success: false, "error-codes": ["invalid-input-response"] });
    });
    const secret = { TURNSTILE_SECRET: "secret-test" };
    expect((await comment(id, req(csrf), {}, secret)).status).toBe(403);
    const bad = await comment(id, req(csrf, { turnstile: "bad-token" }), {}, secret);
    expect(bad.status).toBe(403);
    // The reason Cloudflare gave is in the answer, so a failure on a real phone can be told apart from a wrong secret.
    expect(((await bad.json()) as { message: string }).message).toContain("invalid-input-response");
    expect((await comment(id, req(csrf, { turnstile: "good-token" }), {}, secret)).status).toBe(200);
    expect(calls.map(c => c.url)).toEqual(Array(2).fill("https://challenges.cloudflare.com/turnstile/v0/siteverify"));
    // A phone's address can change between the check and the comment (mobile networks, relays): not sent.
    expect(calls[1].body.get("remoteip")).toBeNull();
    expect(calls[1].body.get("secret")).toBe("secret-test");
    expect(await room(file).threads()).toHaveLength(1);
  });

  it("sends siteverify a request the Workers runtime accepts", async () => {
    const { id, csrf } = await live();
    // The runtime's own Request: an option it does not support (redirect "error") throws here as it does in production.
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => { new Request(String(input), init); return Response.json({ success: true }); });
    expect((await comment(id, req(csrf, { turnstile: "good-token" }), {}, { TURNSTILE_SECRET: "secret-test" })).status).toBe(200);
  });

  it("does not count a failed human check toward the comment rate limit", async () => {
    const { id, csrf } = await live();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ success: false, "error-codes": ["timeout-or-duplicate"] }));
    const rl = limiter(true);
    for (let i = 0; i < 8; i++) expect((await comment(id, req(csrf, { turnstile: "used-token" }), {}, { TURNSTILE_SECRET: "secret-test", RL_COMMENT: rl })).status).toBe(403);
    expect(rl.calls).toBe(0);
    expect(await shareStub(id).guestCounts()).toEqual({ today: 0, total: 0 });
  });

  it("names the site key in the data only when comments are on", async () => {
    const on = await live();
    const off = await live({ comments: false });
    const over = { TURNSTILE_SITEKEY: "0x4AAAAAAA-test" };
    const data = (id: string) => runInDurableObject(shareStub(id), (_i, state) => new Share(state, { ...E, ...over }).data(null));
    expect((await data(on.id))!.turnstile).toBe("0x4AAAAAAA-test");
    expect((await data(off.id))!.turnstile).toBeUndefined();
  });
});

describe("a guest moves their own comment", () => {
  const call = (id: string, action: "move" | "pins", body: Record<string, unknown>, origin: string | null = ORIGIN) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (origin) headers.origin = origin;
    return publicCall(`/s/${id}/${action}`, { method: "POST", headers, body: JSON.stringify(body) }, { RL_VIEW: limiter(true) });
  };

  it("to another layer on another board: the Room gets the private anchor, the guest a public receipt", async () => {
    const { id, file, csrf } = await live();
    const sent = req(csrf);
    await ok(await comment(id, sent));
    const moved = await ok<GuestReceipt>(await call(id, "move", { csrf, nonce: sent.nonce, n: 1, layer: "l4", fx: 0.2, fy: 0.7, version: 1 }));
    expect(moved).toMatchObject({ nonce: sent.nonce, n: 1, layer: "l4", fx: 0.2, fy: 0.7, version: 1 });
    expect(JSON.stringify(moved)).not.toMatch(/node-l4|board-1|page-1/);
    expect((await room(file).threads())[0].anchor).toEqual({ page: "page-1", board: "board-1", nodeId: "node-l4", x: 0.2, y: 0.7 });
  });

  it("never moves a comment this share did not take from that nonce", async () => {
    const { id, file, csrf } = await live();
    const sent = req(csrf);
    await ok(await comment(id, sent));
    expect((await call(id, "move", { csrf, nonce: nonce(), n: 0, layer: "l1", fx: 0.1, fy: 0.1, version: 1 })).status).toBe(404);
    // The same nonce on another share of the same file.
    const other = await createShare(file, { comments: true });
    await publish(other.id, [await board(0)], null, { boards: [{ n: 0, boxes: [box("l1", 1, 0, 0, 1, 1)] }], map: [mapped("l1", 0)] });
    const csrf2 = csrfOf(await (await publicCall(`/s/${other.id}`)).text());
    expect((await call(other.id, "move", { csrf: csrf2, nonce: sent.nonce, n: 0, layer: "l1", fx: 0.1, fy: 0.1, version: 1 })).status).toBe(404);
    expect((await room(file).threads())[0].anchor).toMatchObject({ nodeId: "node-l2", x: 0.5, y: 0.25 });
  });

  it("refuses another origin, a bad csrf, an unknown layer or a stale version", async () => {
    const { id, csrf } = await live();
    const sent = req(csrf);
    await ok(await comment(id, sent));
    const to = { csrf, nonce: sent.nonce, n: 0, layer: "l1", fx: 0.1, fy: 0.1, version: 1 };
    expect((await call(id, "move", to, "https://evil.example.com")).status).toBe(403);
    expect((await call(id, "move", { ...to, csrf: "nope" })).status).toBe(403);
    expect((await call(id, "move", { ...to, layer: "l9" })).status).toBe(400);
    expect((await call(id, "move", { ...to, fx: 2 })).status).toBe(400);
    expect((await call(id, "move", { ...to, version: 2 })).status).toBe(409);
  });

  it("pins answers where each of the guest's comments is now, hidden when a member moved it off the link's layers", async () => {
    const { id, file, csrf } = await live();
    const a = req(csrf), b = req(csrf, { layer: "l1", fx: 0.1, fy: 0.2 });
    await ok(await comment(id, a));
    await ok(await comment(id, b));
    await room(file).moveByMember(id, a.nonce, { page: "page-1", board: "board-1", nodeId: "node-l3", x: 0.4, y: 0.6 });
    await room(file).moveByMember(id, b.nonce, { page: "page-1", x: 1200, y: 40 });
    const pins = await ok<unknown[]>(await call(id, "pins", { csrf, nonces: [a.nonce, b.nonce, nonce()] }));
    expect(pins).toEqual([
      { nonce: a.nonce, n: 1, layer: "l3", fx: 0.4, fy: 0.6, version: 1 },
      { nonce: b.nonce, hidden: true },
    ]);
    expect(JSON.stringify(pins)).not.toMatch(/node-|board-|page-/);
  });

  it("a new version keeps the guest's comment on its layer, after boards moved and a board was added", async () => {
    const { id, csrf } = await live();
    const sent = req(csrf);
    await ok(await comment(id, sent));
    // The link updates by itself: a new board comes first, so the old boards move to n 1 and 2 with fresh layer ids.
    const at = (l: string, n: number, b: string, node: string) => ({ l, page: "page-1", board: b, node, n });
    const map = [at("l4", 0, "board-9", "node-new"), at("l9", 1, "board-0", "node-l1"), at("l8", 1, "board-0", "node-l2"), at("l2", 2, "board-1", "node-l3"), at("l3", 2, "board-1", "node-l4")];
    const info = await publish(id, [await board(0, "Page 1"), await board(1, "Page 1"), await board(2, "Page 2")], 1, {
      boards: [0, 1, 2].map((n) => ({ n, boxes: map.filter((m) => m.n === n).map((m, z) => box(m.l, z + 1, 0, 0, 1, 1)) })),
      map: map.map(({ n: _n, ...m }) => m),
    });
    expect(info.liveVersion).toBe(2);
    const pins = await ok<unknown[]>(await call(id, "pins", { csrf, nonces: [sent.nonce] }));
    expect(pins).toEqual([{ nonce: sent.nonce, n: 1, layer: "l8", fx: sent.fx, fy: sent.fy, version: 2 }]);
  });
});
