// Share links keep themselves current (src/share-auto.ts): after a shared Cloud file changes, its link gets a new
// version by itself, debounced, at the same address, with no approval and no access change, within the scope the
// person allowed. The Cloud and the renderer are fakes.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createAutoShare } from "../src/share-auto.ts";
import { publish, state, type ShareDeps } from "../src/share-links.ts";

const FILE = "6f1c1b6e-2f0a-4b53-9d0e-7c1a2b3c4d5e";
const DOC = "/x/cloud-files/k/file.canvas/document.json";
const SID = "AAAAAAAAAAAAAAAAAAAAAA";
const ORIGIN = "https://canvas-cloud-abc234.studio.workers.dev";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Board = { id: string; page: string; pageLabel: string; name: string };

function world(o: { shared?: boolean; liveBoards?: { n: number; page: string; board: string }[] | null; renderMs?: number } = {}) {
  const pages: Record<string, Board[]> = {
    p1: [{ id: "B1", page: "p1", pageLabel: "Flows", name: "Home" }, { id: "B2", page: "p1", pageLabel: "Flows", name: "Checkout" }],
    p2: [{ id: "H1", page: "p2", pageLabel: "Drafts", name: "Hidden idea" }],
  };
  const share = { id: SID, file: FILE, title: "Brand", mode: "link", gen: 1, expiresAt: "2027-01-03T00:00:00.000Z", comments: true, liveVersion: o.shared ? 2 : null as number | null, created: "2026-12-01T00:00:00Z", updatedAt: null as string | null, url: `${ORIGIN}/s/${SID}`, guestThreads: 1 };
  let exists = !!o.shared;
  const maps = new Map<number, { l: string; page: string; board: string; node: string }[]>();
  let liveMap: { l: string; page: string; board: string; node: string }[] = [];
  let nextV = (share.liveVersion ?? 0) + 1;
  const calls: { method: string; path: string; body: any }[] = [];
  const confirms: string[] = [];
  const rendered: string[][] = [];
  let pixels = "a";
  let renders = 0, inRender = 0, maxInRender = 0;
  const deps: ShareDeps = {
    fileOf: (f) => (f === DOC || f === FILE ? { docFile: DOC, cloud: "canvas-cloud://c", id: FILE, title: "Brand" } : null),
    boards: (_doc, scope) => {
      if (scope?.boards?.length) return Object.values(pages).flat().filter((b) => scope.boards!.includes(b.id));
      return pages[scope?.page ?? "p1"] ?? pages.p1;
    },
    async call(_c, method, p, body: any) {
      calls.push({ method, path: p, body: body instanceof Uint8Array ? "png" : body });
      if (method === "GET" && p.endsWith("/shares")) return exists ? [{ ...share }] : [];
      if (method === "GET" && p.endsWith("/versions")) {
        if (o.liveBoards === null) throw Object.assign(new Error("Not found"), { status: 404 });
        if (o.liveBoards) return { version: share.liveVersion, count: o.liveBoards.length, boards: o.liveBoards };
        const seen = new Map<string, { n: number; page: string; board: string }>();
        liveMap.forEach((m, n) => { if (!seen.has(m.board)) seen.set(m.board, { n, page: m.page, board: m.board }); });
        return { version: share.liveVersion, count: seen.size, boards: [...seen.values()] };
      }
      if (method === "POST" && p.endsWith("/shares")) { exists = true; return { ...share, mode: "private" }; }
      if (method === "POST" && p.endsWith("/versions")) return { v: nextV++ };
      if (method === "PUT" && p.endsWith("/layers")) maps.set(Number(p.split("/").at(-2)), body.map);
      if (p.endsWith("/commit")) {
        if (body.expect !== share.liveVersion) throw Object.assign(new Error("stale"), { status: 409, code: "stale" });
        share.liveVersion = Number(p.split("/").at(-2));
        liveMap = maps.get(share.liveVersion) ?? [];
        share.updatedAt = new Date().toISOString();
        return { ...share };
      }
      if (method === "PATCH") return { ...share, ...body };
      return {};
    },
    origin: async () => ORIGIN,
    confirm: async (action) => { confirms.push(action); return { ok: true }; },
    password: async () => null,
    dropPassword: async () => {},
    port: () => 1,
    render: async (r) => {
      renders++; inRender++; maxInRender = Math.max(maxInRender, inRender);
      const px = pixels;
      await sleep(o.renderMs ?? 1);
      inRender--;
      rendered.push(r.boards.map((b) => b.id));
      return {
        manifest: r.boards.map((b, n) => ({ n, pageLabel: b.pageLabel ?? b.page, w: 10, h: 10, logicalW: 5, logicalH: 5, bytes: 3, sha256: px.repeat(64) })),
        pngs: r.boards.map(() => Buffer.from([1, 2, 3])),
        layers: { boards: r.boards.map((_, n) => ({ n, boxes: [{ l: `l${n + 1}`, x: 0, y: 0, w: 1, h: 1, z: 1 }] })), map: r.boards.map((b, n) => ({ l: `l${n + 1}`, page: b.page, board: b.id, node: `${b.id}-text` })) },
        warnings: [],
      };
    },
  };
  return {
    deps, calls, confirms, rendered, pages, share,
    setPixels: (p: string) => { pixels = p; },
    get renders() { return renders; },
    get maxInRender() { return maxInRender; },
    commits: () => calls.filter((c) => c.path.endsWith("/commit")),
  };
}

const store = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "share-auto-")), "share-auto.json");

function setup(w: ReturnType<typeof world>, o: { delayMs?: number; file?: string; adoptRetryMs?: number } = {}) {
  const auto = createAutoShare({ deps: () => w.deps, file: o.file ?? store(), delayMs: o.delayMs ?? 40, retryMs: 40, watch: false, adoptRetryMs: o.adoptRetryMs });
  w.deps.auto = auto;
  return auto;
}

test("an edit to a shared file makes a new version by itself after the debounce: one version for a burst, no approval, no access change", async () => {
  const w = world();
  const auto = setup(w);
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  assert.deepEqual(w.confirms, ["publish"]);
  const before = w.calls.length;
  w.setPixels("b");
  for (let i = 0; i < 5; i++) { auto.changed(DOC); await sleep(10); }
  assert.equal(w.commits().length, 1, "nothing yet: the debounce is still waiting");
  await auto.idle();
  const after = w.calls.slice(before);
  assert.deepEqual(after.map((c) => `${c.method} ${c.path.replace(FILE, "F").replace(SID, "S")}`), [
    "GET /v1/files/F/shares", "POST /v1/shares/S/versions", "PUT /v1/shares/S/versions/2/boards/0", "PUT /v1/shares/S/versions/2/boards/1",
    "PUT /v1/shares/S/versions/2/layers", "POST /v1/shares/S/versions/2/commit",
  ]);
  assert.deepEqual(after.at(-1)!.body, { expect: 1 }, "committed against the live version");
  assert.deepEqual(w.confirms, ["publish"], "the one Allow covers it");
  assert.equal(w.share.liveVersion, 2);
  const s = await state(FILE, w.deps) as any;
  assert.equal(s.liveVersion, 2);
  assert.equal(s.url, `${ORIGIN}/s/${SID}`, "the same link");
  assert.equal(s.autoUpdate.on, true);
  assert.equal(s.autoUpdate.pending, false);
  assert.equal(s.autoUpdate.lastError, null);
  assert.equal(s.autoUpdate.lastVersion, 2);
  assert.ok(s.autoUpdate.lastPublished);
});

test("a whole page picks up a board added to that page; boards of other pages never join", async () => {
  const w = world();
  const auto = setup(w);
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  w.pages.p1.push({ id: "B3", page: "p1", pageLabel: "Flows", name: "New" });
  auto.changed(DOC);
  await auto.idle();
  assert.deepEqual(w.rendered.at(-1), ["B1", "B2", "B3"]);
});

test("a hand-picked board list does not grow by itself", async () => {
  const w = world();
  const auto = setup(w);
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1"] } }, w.deps);
  w.pages.p1.push({ id: "B3", page: "p1", pageLabel: "Flows", name: "New" });
  w.setPixels("c");
  auto.changed(DOC);
  await auto.idle();
  assert.deepEqual(w.rendered.at(-1), ["B1"]);
});

test("the page it shows is gone: nothing is published from another page, and the failure is reported", async () => {
  const w = world();
  const auto = setup(w);
  await publish({ file: FILE, mode: "link", scope: { page: "p1" } }, w.deps);
  const commits = w.commits().length;
  delete (w.pages as any).p1;
  w.deps.boards = (_d, scope) => (scope?.page === "p1" ? w.pages.p2 : []);
  auto.changed(DOC);
  await auto.idle();
  assert.equal(w.commits().length, commits);
  const s = auto.status(FILE)!;
  assert.equal(s.lastError?.code, "scope_gone");
});

test("an edit while a publish is in flight waits for it: never two at once", async () => {
  const w = world({ renderMs: 120 });
  const auto = setup(w, { delayMs: 10 });
  const first = publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  await sleep(20);
  w.setPixels("d");
  auto.changed(DOC);
  await first;
  await auto.idle();
  assert.equal(w.maxInRender, 1);
  assert.equal(w.commits().length, 2);
});

test("an edit that changes nothing a visitor sees makes no new version", async () => {
  const w = world();
  const auto = setup(w);
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  auto.changed(DOC);
  await auto.idle();
  assert.equal(w.commits().length, 1);
});

test("a link whose access changed elsewhere is not republished under it, and says why", async () => {
  const w = world();
  const auto = setup(w);
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  w.share.comments = false;
  w.setPixels("e");
  auto.changed(DOC);
  await auto.idle();
  assert.equal(w.commits().length, 1);
  assert.equal(auto.status(FILE)!.lastError?.code, "changed");
});

test("a failure is kept and shown; the next edit tries again", async () => {
  const w = world();
  const auto = setup(w);
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  const real = w.deps.render;
  w.deps.render = async () => { throw Object.assign(new Error("too detailed"), { status: 422, code: "quota" }); };
  auto.changed(DOC);
  await auto.idle();
  assert.equal(auto.status(FILE)!.lastError?.code, "quota");
  w.deps.render = real;
  w.setPixels("f");
  auto.changed(DOC);
  await auto.idle();
  assert.equal(auto.status(FILE)!.lastError, null);
  assert.equal(w.commits().length, 2);
});

test("stopping the link forgets it: later edits publish nothing", async () => {
  const w = world();
  const auto = setup(w);
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  auto.stopped(FILE);
  w.setPixels("g");
  auto.changed(DOC);
  await auto.idle();
  assert.equal(w.commits().length, 1);
  assert.equal(auto.status(FILE), null);
});

test("the allowed scope survives a restart of the app", async () => {
  const w = world();
  const file = store();
  setup(w, { file });
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  const again = setup(w, { file });
  w.setPixels("h");
  again.changed(DOC);
  await again.idle();
  assert.equal(w.commits().length, 2);
});

test("a link shared before this existed is adopted when its live boards are exactly one page", async () => {
  const w = world({ shared: true, liveBoards: [{ n: 0, page: "p1", board: "B1" }, { n: 1, page: "p1", board: "B2" }] });
  const auto = setup(w);
  auto.changed(DOC);
  await auto.idle();
  assert.equal(w.commits().length, 1);
  assert.deepEqual(w.confirms, []);
  assert.deepEqual(auto.status(FILE)!.scope, { page: "p1" });
  w.pages.p1.push({ id: "B3", page: "p1", pageLabel: "Flows", name: "New" });
  auto.changed(DOC);
  await auto.idle();
  assert.deepEqual(w.rendered.at(-1), ["B1", "B2", "B3"]);
});

test("a link shared before this existed with part of a page keeps exactly those boards", async () => {
  const w = world({ shared: true, liveBoards: [{ n: 0, page: "p1", board: "B2" }] });
  const auto = setup(w);
  auto.changed(DOC);
  await auto.idle();
  assert.deepEqual(auto.status(FILE)!.scope, { boards: ["B2"] });
  assert.deepEqual(w.rendered.at(-1), ["B2"]);
});

test("a Worker that cannot list a link's live boards adopts nothing", async () => {
  const w = world({ shared: true, liveBoards: null });
  const auto = setup(w);
  auto.changed(DOC);
  await auto.idle();
  assert.equal(w.commits().length, 0);
  assert.equal(auto.status(FILE), null);
});

test("a record on disk that asks for more than the live link shows is not trusted: nothing is published", async () => {
  const w = world();
  const file = store();
  setup(w, { file });
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1"] } }, w.deps);
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  raw.links[FILE].scope = { boards: ["B1", "H1"] };
  fs.writeFileSync(file, JSON.stringify(raw));
  const again = setup(w, { file });
  w.setPixels("i");
  again.changed(DOC);
  await again.idle();
  assert.equal(w.commits().length, 1);
  assert.equal(again.status(FILE)!.lastError?.code, "unverified");
  again.changed(DOC);
  await again.idle();
  assert.equal(w.commits().length, 1, "and it stays put until the person publishes again");
});

test("a publish the person makes while an update waits for the lock wins: the update uses the new scope", async () => {
  const w = world({ renderMs: 60 });
  const auto = setup(w, { delayMs: 5 });
  await publish({ file: FILE, mode: "link", scope: { boards: ["B1", "B2"] } }, w.deps);
  w.setPixels("j");
  const narrowed = publish({ file: FILE, mode: "link", scope: { boards: ["B1"] } }, w.deps);
  auto.changed(DOC);
  await narrowed;
  w.setPixels("k");
  auto.changed(DOC);
  await auto.idle();
  assert.ok(w.rendered.slice(1).every((r) => r.length === 1 && r[0] === "B1"), JSON.stringify(w.rendered));
});

test("a link whose boards could not be read yet (an older Worker) is adopted on a later edit once they can", async () => {
  const opts: { shared: boolean; liveBoards: { n: number; page: string; board: string }[] | null } = { shared: true, liveBoards: null };
  const w = world(opts);
  const auto = setup(w, { adoptRetryMs: 0 });
  auto.changed(DOC);
  await auto.idle();
  assert.equal(auto.status(FILE), null);
  opts.liveBoards = [{ n: 0, page: "p1", board: "B1" }, { n: 1, page: "p1", board: "B2" }];
  auto.changed(DOC);
  await auto.idle();
  assert.deepEqual(auto.status(FILE)?.scope, { page: "p1" });
  assert.equal(w.commits().length, 1);
});
