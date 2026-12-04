// /api/share (src/share-links.ts): the approval gate, needs_app, passwords only from the Keychain, the order of a publish,
// and what is never in an answer. The Cloud and the app are fakes; the file is a Cloud file on a Cloudflare Cloud.

import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";
import { handleShareRoute, access, publish, state, stop, stopAll, type ShareDeps } from "../src/share-links.ts";

const FILE = "6f1c1b6e-2f0a-4b53-9d0e-7c1a2b3c4d5e";
const SID = "AAAAAAAAAAAAAAAAAAAAAA";
const ORIGIN = "https://canvas-cloud-abc234.studio.workers.dev";
const PW = "correct horse battery";

type Call = { method: string; path: string; body: any };
function fake(over: Partial<ShareDeps> & { shares?: any[]; cloudflare?: boolean; confirm?: ShareDeps["confirm"]; passwords?: Record<string, string> } = {}) {
  const calls: Call[] = [];
  const confirms: { action: string; params: any }[] = [];
  const dropped: string[] = [];
  const shares = over.shares ?? [];
  const deps: ShareDeps = {
    fileOf: (f) => (f === "/x/file.canvas" || f === FILE ? { docFile: "/x/file.canvas", cloud: `canvas-cloud://${"1".repeat(8)}-1111-4111-8111-111111111111`, id: FILE, title: "Brand" } : null),
    boards: () => [{ id: "B1", page: "p1", pageLabel: "Flows", name: "Home" }, { id: "B2", page: "p1", pageLabel: "Flows", name: "Checkout" }],
    async call(_c, method, path, body: any) {
      calls.push({ method, path, body: body instanceof Uint8Array ? `png:${body.length}` : body });
      if (method === "GET" && path.endsWith("/shares")) return shares;
      if (method === "POST" && path.endsWith("/shares")) return { id: SID, mode: "private", liveVersion: null, comments: body.comments, url: `${ORIGIN}/s/${SID}` };
      if (path.endsWith("/versions")) return { v: 3 };
      if (path.endsWith("/commit")) return { id: SID, mode: "private", liveVersion: 3, comments: true };
      if (method === "PATCH") return { id: SID, mode: body.mode ?? "link", comments: true, liveVersion: 3, url: `${ORIGIN}/s/${SID}` };
      return {};
    },
    origin: async () => (over.cloudflare === false ? null : ORIGIN),
    confirm: over.confirm ?? (async (action, params) => { confirms.push({ action, params }); return { ok: true }; }),
    password: async (a) => over.passwords?.[a] ?? null,
    dropPassword: async (a) => { dropped.push(a); },
    port: () => 1,
    render: async () => ({
      manifest: [{ n: 0, pageLabel: "Flows", w: 10, h: 10, logicalW: 5, logicalH: 5, bytes: 3, sha256: "a".repeat(64) }, { n: 1, pageLabel: "Flows", w: 10, h: 10, logicalW: 5, logicalH: 5, bytes: 3, sha256: "b".repeat(64) }],
      pngs: [Buffer.from([1, 2, 3]), Buffer.from([4, 5, 6])],
      layers: { boards: [{ n: 0, boxes: [] }, { n: 1, boxes: [] }], map: [{ l: "l1", page: "p1", board: "B1", node: "secret-node" }] },
      warnings: [],
    }),
  };
  return { deps, calls, confirms, dropped };
}
const existing = (over: object = {}) => ({ id: SID, file: FILE, title: "Brand", mode: "link", gen: 1, expiresAt: null, comments: true, liveVersion: 2, created: "2026-12-01T00:00:00Z", updatedAt: null, url: `${ORIGIN}/s/${SID}`, guestThreads: 0, ...over });

test("a first publish asks the app for exactly {file, mode, boards, expiresDays, comments}, shown with the file's title, its page and the board names", async () => {
  const f = fake();
  const r = await publish({ file: "/x/file.canvas", mode: "link" }, f.deps);
  assert.deepEqual(f.confirms, [{ action: "publish", params: { file: FILE, mode: "link", boards: ["B1", "B2"], expiresDays: null, comments: true, title: "Brand", pages: ["Flows"], boardNames: ["Home", "Checkout"] } }]);
  assert.deepEqual(r, { url: `${ORIGIN}/s/${SID}`, mode: "link", version: 3 });
});

test("a first publish makes the share private, uploads the pictures and the map, commits, and only then opens it", async () => {
  const f = fake();
  await publish({ file: FILE, mode: "link", comments: false, expiresDays: 7 }, f.deps);
  assert.deepEqual(f.calls.map((c) => `${c.method} ${c.path.replace(FILE, "F").replace(SID, "S")}`), [
    "GET /v1/files/F/shares", "POST /v1/files/F/shares", "POST /v1/shares/S/versions",
    "PUT /v1/shares/S/versions/3/boards/0", "PUT /v1/shares/S/versions/3/boards/1", "PUT /v1/shares/S/versions/3/layers",
    "POST /v1/shares/S/versions/3/commit", "PATCH /v1/shares/S",
  ]);
  assert.equal(f.calls[1].body.mode, "private");
  assert.equal(f.calls[3].body, "png:3");
  assert.deepEqual(f.calls[6].body, { expect: null });
  assert.deepEqual(f.calls[7].body, { mode: "link", comments: false, expiresDays: 7 });
  assert.equal(f.confirms[0].params.expiresDays, 7);
  assert.equal(f.confirms[0].params.comments, false);
});

test("an update is a new version of the same share, committed against the live one, asked as update-link", async () => {
  const f = fake({ shares: [existing()] });
  const r = await publish({ file: FILE, mode: "link" }, f.deps);
  assert.equal(f.confirms[0].action, "update-link");
  assert.ok(!f.calls.some((c) => c.method === "POST" && c.path.endsWith("/shares")), "no second share");
  assert.deepEqual(f.calls.find((c) => c.path.endsWith("/commit"))!.body, { expect: 2 });
  assert.equal(r.version, 3);
});

test("without the app, nothing is drawn, made or uploaded: needs_app", async () => {
  const f = fake({ confirm: async () => ({ ok: false, code: "needs_app", message: "This needs the Canvas app: open it and approve there." }) });
  let rendered = false;
  f.deps.render = async () => { rendered = true; throw new Error("no"); };
  await assert.rejects(publish({ file: FILE, mode: "link" }, f.deps), (e: any) => e.code === "needs_app" && e.status === 409);
  assert.equal(rendered, false);
  assert.deepEqual(f.calls.map((c) => c.method), ["GET"], "only the lookup of an existing share");
});

test("Deny stops it the same way", async () => {
  const f = fake({ confirm: async () => ({ ok: false, code: "denied", message: "You chose Deny in the app." }) });
  await assert.rejects(publish({ file: FILE, mode: "link" }, f.deps), (e: any) => e.code === "denied");
  assert.deepEqual(f.calls.map((c) => c.method), ["GET"]);
});

test("a file that is not in a Cloudflare Cloud is refused with not_cloudflare", async () => {
  await assert.rejects(publish({ file: FILE, mode: "link" }, fake({ cloudflare: false }).deps), (e: any) => e.code === "not_cloudflare");
  await assert.rejects(state("/somewhere/else.canvas", fake().deps), (e: any) => e.code === "not_cloudflare");
});

test("a password comes only from the Keychain: pending before the share exists, then sent only to the Worker", async () => {
  const pending = `share-pw:pending:${FILE}`;
  const f = fake({ passwords: { [pending]: PW } });
  const r = await publish({ file: FILE, mode: "password" }, f.deps);
  const patch = f.calls.find((c) => c.method === "PATCH")!;
  assert.deepEqual(patch.body, { mode: "password", password: PW, comments: true });
  assert.ok(!JSON.stringify(r).includes(PW));
  assert.ok(!JSON.stringify(f.confirms).includes(PW), "the dialog never carries it");
  assert.ok(!f.calls.filter((c) => c !== patch).some((c) => String(JSON.stringify(c.body)).includes(PW)));
  assert.deepEqual(f.dropped, [pending], "the pending item is removed once used");
});

test("a password in the request body is not read, and no password in the Keychain is a clear refusal before anything happens", async () => {
  const f = fake();
  await assert.rejects(publish({ file: FILE, mode: "password", password: PW }, f.deps), (e: any) => e.code === "invalid" && /password/.test(e.message));
  assert.equal(f.calls.filter((c) => c.method !== "GET").length, 0);
  assert.equal(f.confirms.length, 1, "asked, but nothing was made after");
});

test("access: narrowing needs no approval; widening and a password do", async () => {
  const f = fake({ shares: [existing()], passwords: { [`share-pw:${SID}`]: PW } });
  await access({ file: FILE, mode: "private" }, f.deps);
  await access({ file: FILE, comments: false }, f.deps);
  assert.equal(f.confirms.length, 0);
  const g = fake({ shares: [existing({ mode: "private", comments: false })], passwords: { [`share-pw:${SID}`]: PW } });
  await access({ file: FILE, mode: "link" }, g.deps);
  assert.deepEqual(g.confirms.map((c) => c.action), ["access-widen"]);
  assert.deepEqual(Object.keys(g.confirms[0].params).sort(), ["boards", "comments", "expiresDays", "file", "mode"]);
  await access({ file: FILE, mode: "password" }, g.deps);
  assert.equal(g.confirms[1].action, "set-password");
  assert.ok(!JSON.stringify(g.confirms).includes(PW));
  assert.equal(g.calls.filter((c) => c.method === "PATCH").at(-1)!.body.password, PW);
});

test("access on an unshared file is not_found; stop asks nothing and deletes the share", async () => {
  await assert.rejects(access({ file: FILE, mode: "link" }, fake().deps), (e: any) => e.code === "not_found");
  const f = fake({ shares: [existing()] });
  await stop({ file: FILE }, f.deps);
  assert.equal(f.confirms.length, 0);
  assert.deepEqual(f.calls.at(-1), { method: "DELETE", path: `/v1/shares/${SID}`, body: undefined });
});

test("stop-all asks the app first", async () => {
  const f = fake({ confirm: async () => ({ ok: false, code: "needs_app", message: "x" }) });
  await assert.rejects(stopAll(f.deps), (e: any) => e.code === "needs_app");
});

test("the state never carries a verifier or password and names the link", async () => {
  const r = await state(FILE, fake({ shares: [existing()] }).deps);
  assert.equal((r as any).shared, true);
  assert.equal((r as any).url, `${ORIGIN}/s/${SID}`);
  assert.deepEqual(await state(FILE, fake().deps), { shared: false });
});

// ---- HTTP ----

async function serve(deps: ShareDeps) {
  const server = http.createServer(async (req, res) => { if (!(await handleShareRoute(req, res, new URL(req.url ?? "/", "http://127.0.0.1"), deps))) { res.writeHead(404); res.end(); } });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

test("POSTs need x-canvas and JSON; GET state works without", async () => {
  const f = fake();
  const s = await serve(f.deps);
  try {
    const post = (headers: Record<string, string>) => fetch(`${s.base}/api/share/publish`, { method: "POST", headers, body: JSON.stringify({ file: FILE, mode: "link" }) });
    assert.equal((await post({ "content-type": "application/json" })).status, 403);
    assert.equal((await post({ "x-canvas": "1" })).status, 415);
    assert.equal(f.calls.length, 0);
    const ok = await post({ "x-canvas": "1", "content-type": "application/json" });
    assert.equal(ok.status, 200);
    assert.equal(((await ok.json()) as any).version, 3);
    const g = await fetch(`${s.base}/api/share?file=${encodeURIComponent(FILE)}`);
    assert.deepEqual(await g.json(), { shared: false });
    const bad = await fetch(`${s.base}/api/share/publish`, { method: "POST", headers: { "x-canvas": "1", "content-type": "application/json" }, body: JSON.stringify({ file: FILE, mode: "everyone" }) });
    assert.equal(bad.status, 400);
  } finally { s.close(); }
});

test("access: any later expiry than the stored one asks the app, even a 7-day renewal of a link ending tomorrow", async () => {
  const f = fake({ shares: [existing({ expiresAt: new Date(Date.now() + 86_400_000).toISOString() })] });
  await access({ file: FILE, expiresDays: 7 }, f.deps);
  assert.deepEqual(f.confirms.map((c) => c.action), ["access-widen"]);
});

test("access: an earlier expiry than the stored one needs no approval", async () => {
  const f = fake({ shares: [existing({ expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString() })] });
  await access({ file: FILE, expiresDays: 7 }, f.deps);
  assert.equal(f.confirms.length, 0);
});

test("an update that adds a password sets it before the new boards go live", async () => {
  const f = fake({ shares: [existing()], passwords: { [`share-pw:${SID}`]: PW } });
  await publish({ file: FILE, mode: "password" }, f.deps);
  const order = f.calls.map((c) => `${c.method} ${c.path.replace(SID, "S")}`);
  assert.ok(order.indexOf("PATCH /v1/shares/S") >= 0 && order.indexOf("PATCH /v1/shares/S") < order.indexOf("POST /v1/shares/S/versions/3/commit"), order.join(", "));
  assert.equal(f.calls.find((c) => c.method === "PATCH")!.body.password, PW);
});

test("an update whose password cannot be set never commits its boards", async () => {
  const f = fake({ shares: [existing()], passwords: { [`share-pw:${SID}`]: PW } });
  const call = f.deps.call;
  f.deps.call = async (cloud, method, path, body) => {
    if (method === "PATCH") throw Object.assign(new Error("down"), { status: 503 });
    return call(cloud, method, path, body);
  };
  await assert.rejects(publish({ file: FILE, mode: "password" }, f.deps), (e: any) => e.code === "down");
  assert.ok(!f.calls.some((c) => c.path.endsWith("/commit")), "no commit");
});

test("stop-all stops every share in the Team's index, files in Trash included, and reports what it could not stop", async () => {
  const other = "BBBBBBBBBBBBBBBBBBBBBB";
  const f = fake();
  f.deps.clouds = () => ["canvas-cloud://one"];
  f.deps.call = async (_c, method, path) => {
    f.calls.push({ method, path, body: undefined });
    if (method === "GET" && path === "/v1/shares") return { shares: [{ id: SID, file: FILE }, { id: other, file: FILE }] };
    if (method === "DELETE" && path.endsWith(other)) throw Object.assign(new Error("down"), { status: 503 });
    if (method === "DELETE") return { state: "revoked" };
    throw new Error(`unexpected ${method} ${path}`);
  };
  const r = await stopAll(f.deps);
  assert.deepEqual(f.calls.filter((c) => c.method === "DELETE").map((c) => c.path), [`/v1/shares/${SID}`, `/v1/shares/${other}`]);
  assert.deepEqual(r, { ok: false, stopped: 1, outstanding: [other] });
});

test("a link on the Cloud's custom domain keeps that address; any other address falls back to the Cloud's origin", async () => {
  const custom = await state(FILE, fake({ shares: [existing({ url: `https://share.example.com/s/${SID}` })] }).deps);
  assert.equal((custom as any).url, `https://share.example.com/s/${SID}`);
  for (const url of [`http://share.example.com/s/${SID}`, `https://share.example.com/s/${SID}/x`, `https://share.example.com/s/other`, `javascript:alert(1)//s/${SID}`]) {
    assert.equal(((await state(FILE, fake({ shares: [existing({ url })] }).deps)) as any).url, `${ORIGIN}/s/${SID}`, url);
  }
});
