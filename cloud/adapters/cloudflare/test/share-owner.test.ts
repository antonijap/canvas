import { afterEach, describe, expect, it, vi } from "vitest";
import { runDurableObjectAlarm } from "cloudflare:test";
import { CF_LIMITS } from "../../../protocol-share.ts";
import type { ShareInfo, ShareRevocation } from "../../../protocol-share.ts";
import { anna, ben, board, box, createShare, mapped, newFile, ok, ownerCall, png, publicCall, publish, room, sha, shareStub, team } from "./share-helpers.ts";

afterEach(() => { vi.restoreAllMocks(); });

const MB = 1024 * 1024;
const stage = (id: string, boards: unknown[]) => ownerCall("POST", `/v1/shares/${id}/versions`, { boards });

describe("create and list", () => {
  it("gives links the custom domain's address when the Cloud has one (SHARE_DOMAIN)", async () => {
    const file = await newFile();
    const info = await createShare(file);
    const list = await ok<{ shares: ShareInfo[] }>(await ownerCall("GET", `/v1/files/${file}/shares`, undefined, anna, { SHARE_DOMAIN: "share.example.com" }));
    expect(list.shares[0].url).toBe(`https://share.example.com/s/${info.id}`);
  });

  it("creates a link share for the file's owner with an absolute url, indexes it and mirrors it in the Room", async () => {
    const file = await newFile();
    const info = await createShare(file);
    expect(info).toMatchObject({ file, mode: "link", gen: 1, comments: true, liveVersion: null, guestThreads: 0, title: "Studio review" });
    expect(info.url).toBe(`https://canvas-cloud-abc123.studio.workers.dev/s/${info.id}`);
    expect(await team().hasShare(info.id)).toBe(true);
    expect(await room(file).mirror(info.id)).toEqual({ id: info.id, gen: 1, active: true, comments: true });
    const list = await ok<{ shares: ShareInfo[] }>(await ownerCall("GET", `/v1/files/${file}/shares`));
    expect(list.shares.map(s => s.id)).toEqual([info.id]);
  });

  it("refuses a member who neither owns nor created the file", async () => {
    const file = await newFile();
    const response = await ownerCall("POST", `/v1/files/${file}/shares`, { title: "x" }, { ...ben, role: "editor" });
    expect(response!.status).toBe(403);
    expect(await team().sharesFor(file)).toEqual([]);
  });

  it("lets the file's owner who is not the Cloud owner create a share", async () => {
    const file = await newFile(ben.id);
    await ok(await ownerCall("POST", `/v1/files/${file}/shares`, { title: "x" }, ben));
  });

  it("answers null for a path that is not a share route, so the router goes on", async () => {
    expect(await ownerCall("GET", "/v1/files")).toBeNull();
  });

  it("refuses past the Cloud's live share cap without creating anything", async () => {
    const file = await newFile();
    await team().setLiveShares(0);
    expect((await ownerCall("POST", `/v1/files/${file}/shares`, { title: "x" }))!.status).toBe(409);
    await team().setLiveShares(50);
  });
});

describe("stage and byte reservation", () => {
  it("reserves the version's bytes in the Team", async () => {
    const { id } = await createShare(await newFile());
    const a = await board(0), b = await board(1);
    const { v } = await ok<{ v: number }>(await stage(id, [a.manifest, b.manifest]));
    expect((await team().reserved())[`bytes:${id}|${v}`]).toBe(a.manifest.bytes + b.manifest.bytes);
  });

  it("refuses a manifest past the publish total or a board past 4096 px", async () => {
    const { id } = await createShare(await newFile());
    const big = (await board(0)).manifest;
    expect((await stage(id, Array.from({ length: 7 }, (_, n) => ({ ...big, n, bytes: 6 * MB })))).status).toBe(413);
    expect((await stage(id, [{ ...big, w: 4097 }])).status).toBe(400);
    expect((await stage(id, [{ ...big, bytes: 6 * MB + 1 }])).status).toBe(413);
    expect((await stage(id, Array.from({ length: 41 }, (_, n) => ({ ...big, n })))).status).toBe(413);
    expect(Object.keys(await team().reserved()).filter(k => k.includes(id))).toEqual([]);
  });

  it("stages nothing when the Team refuses the bytes", async () => {
    const { id } = await createShare(await newFile());
    await team().setShareBytes(10);
    const response = await stage(id, [(await board(0)).manifest]);
    await team().setShareBytes(500 * MB);
    expect(response.status).toBe(413);
    expect((await ownerCall("PUT", `/v1/shares/${id}/versions/1/boards/0`, (await board(0)).bytes))!.status).toBe(404);
  });

  it("drops a staged version after an hour and releases its bytes", async () => {
    const { id } = await createShare(await newFile());
    const a = await board(0);
    const { v } = await ok<{ v: number }>(await stage(id, [a.manifest]));
    const later = Date.now() + CF_LIMITS.free.stagedVersionMs + 1000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await runDurableObjectAlarm(shareStub(id))).toBe(true);
    expect((await team().reserved())[`bytes:${id}|${v}`]).toBeUndefined();
    expect((await ownerCall("PUT", `/v1/shares/${id}/versions/${v}/boards/0`, a.bytes))!.status).toBe(404);
  });
});

describe("board PNGs", () => {
  const put = (id: string, v: number, n: number, bytes: Uint8Array) => ownerCall("PUT", `/v1/shares/${id}/versions/${v}/boards/${n}`, bytes);
  async function staged() {
    const { id } = await createShare(await newFile());
    const a = await board(0);
    const { v } = await ok<{ v: number }>(await stage(id, [a.manifest]));
    return { id, v, a };
  }

  it("refuses bytes without the PNG signature", async () => {
    const { id, v, a } = await staged();
    const bad = a.bytes.slice(); bad[1] = 0;
    expect((await put(id, v, 0, bad))!.status).toBe(400);
  });

  it("refuses an IHDR size other than the manifest's", async () => {
    const { id } = await createShare(await newFile());
    const other = png(401, 300);
    const { v } = await ok<{ v: number }>(await stage(id, [{ n: 0, pageLabel: "P", w: 400, h: 300, logicalW: 1, logicalH: 1, bytes: other.byteLength, sha256: await sha(other) }]));
    expect((await put(id, v, 0, other))!.status).toBe(400);
  });

  it("refuses a length or sha256 other than the manifest's", async () => {
    const { id, v, a } = await staged();
    expect((await put(id, v, 0, png(400, 300, 65)))!.status).toBe(400);
    const flipped = a.bytes.slice(); flipped[40] ^= 1;
    expect((await put(id, v, 0, flipped))!.status).toBe(400);
  });

  it("allows two attempts per board, then refuses even the right bytes", async () => {
    const { id, v, a } = await staged();
    const flipped = a.bytes.slice(); flipped[40] ^= 1;
    expect((await put(id, v, 0, flipped))!.status).toBe(400);
    expect((await put(id, v, 0, flipped))!.status).toBe(400);
    expect((await put(id, v, 0, a.bytes))!.status).toBe(429);
  });

  it("refuses a board number the manifest does not list", async () => {
    const { id, v, a } = await staged();
    expect((await put(id, v, 1, a.bytes))!.status).toBe(404);
  });
});

describe("layers", () => {
  const putLayers = (id: string, v: number, body: unknown) => ownerCall("PUT", `/v1/shares/${id}/versions/${v}/layers`, body);
  async function staged() {
    const { id } = await createShare(await newFile());
    const { v } = await ok<{ v: number }>(await stage(id, [(await board(0)).manifest]));
    return { id, v };
  }

  it("accepts opaque boxes with a private map entry for each", async () => {
    const { id, v } = await staged();
    await ok(await putLayers(id, v, { boards: [{ n: 0, boxes: [box("l1"), box("l2", 2)] }], map: [mapped("l1"), mapped("l2")] }));
  });

  it("refuses a box id that is not opaque, a box off the board, a board not staged, or a box without a map entry", async () => {
    const { id, v } = await staged();
    expect((await putLayers(id, v, { boards: [{ n: 0, boxes: [box("node-7")] }], map: [mapped("node-7")] }))!.status).toBe(400);
    expect((await putLayers(id, v, { boards: [{ n: 0, boxes: [box("l1", 1, 0.8, 0, 0.5, 0.5)] }], map: [mapped("l1")] }))!.status).toBe(400);
    expect((await putLayers(id, v, { boards: [{ n: 3, boxes: [box("l1")] }], map: [mapped("l1", 3)] }))!.status).toBe(400);
    expect((await putLayers(id, v, { boards: [{ n: 0, boxes: [box("l1"), box("l2")] }], map: [mapped("l1")] }))!.status).toBe(400);
    expect((await putLayers(id, v, { boards: [{ n: 0, boxes: [box("l1")] }], map: [mapped("l1"), mapped("l9")] }))!.status).toBe(400);
  });

  it("refuses more boxes than the per-board cap", async () => {
    const { id, v } = await staged();
    const boxes = Array.from({ length: 5001 }, (_, i) => box(`l${i + 1}`));
    expect((await putLayers(id, v, { boards: [{ n: 0, boxes }], map: boxes.map(b => mapped(b.l)) }))!.status).toBe(413);
  });
});

describe("commit", () => {
  it("makes the first version live with expect null", async () => {
    const { id } = await createShare(await newFile());
    const info = await publish(id);
    expect(info.liveVersion).toBe(1);
    expect(info.updatedAt).not.toBeNull();
  });

  it("refuses a stale expect and keeps the live version", async () => {
    const { id } = await createShare(await newFile());
    await publish(id);
    const { v } = await ok<{ v: number }>(await stage(id, [(await board(0)).manifest]));
    const b = await board(0);
    await ok(await ownerCall("PUT", `/v1/shares/${id}/versions/${v}/boards/0`, b.bytes));
    expect((await ownerCall("POST", `/v1/shares/${id}/versions/${v}/commit`, { expect: null }))!.status).toBe(409);
    expect((await ownerCall("POST", `/v1/shares/${id}/versions/${v}/commit`, { expect: 7 }))!.status).toBe(409);
    expect((await shareInfo(id)).liveVersion).toBe(1);
  });

  it("swaps to the new version and releases the old version's bytes", async () => {
    const { id } = await createShare(await newFile());
    await publish(id);
    const info = await publish(id, [await board(0, "Page 1", 200, 100)], 1);
    expect(info.liveVersion).toBe(2);
    const reserved = await team().reserved();
    expect(reserved[`bytes:${id}|1`]).toBeUndefined();
    expect(reserved[`bytes:${id}|2`]).toBeGreaterThan(0);
    expect((await publicCall(`/s/${id}/v/1/b/0.png`)).status).toBe(404);
    expect((await publicCall(`/s/${id}/v/2/b/0.png`))!.status).toBe(200);
  });

  it("lists the live version's boards from the private map for the owner, and nothing before a version is live", async () => {
    const { id } = await createShare(await newFile());
    expect(await ok(await ownerCall("GET", `/v1/shares/${id}/versions`))).toEqual({ version: null, count: 0, boards: [] });
    await publish(id);
    expect(await ok(await ownerCall("GET", `/v1/shares/${id}/versions`))).toEqual({
      version: 1, count: 2, boards: [{ n: 0, page: "page-1", board: "board-0" }, { n: 1, page: "page-1", board: "board-1" }],
    });
    expect((await ownerCall("GET", `/v1/shares/${id}/versions`, undefined, ben))!.status).toBe(403);
  });

  it("refuses to commit while a board's PNG is missing", async () => {
    const { id } = await createShare(await newFile());
    const { v } = await ok<{ v: number }>(await stage(id, [(await board(0)).manifest, (await board(1)).manifest]));
    await ok(await ownerCall("PUT", `/v1/shares/${id}/versions/${v}/boards/0`, (await board(0)).bytes));
    expect((await ownerCall("POST", `/v1/shares/${id}/versions/${v}/commit`, { expect: null }))!.status).toBe(409);
  });
});

async function shareInfo(id: string) {
  const info = await shareStub(id).info() as ShareInfo;
  return info;
}

describe("access", () => {
  const patch = (id: string, body: unknown) => ownerCall("PATCH", `/v1/shares/${id}`, body);

  it("bumps gen when access widens, not when it narrows, and mirrors it", async () => {
    const file = await newFile();
    const { id } = await createShare(file, { mode: "private" });
    expect((await ok<ShareInfo>(await patch(id, { mode: "link" }))).gen).toBe(2);
    expect((await ok<ShareInfo>(await patch(id, { mode: "private" }))).gen).toBe(2);
    expect(await room(file).mirror(id)).toMatchObject({ gen: 2, active: false });
  });

  it("bumps gen on a password change and refuses password mode without one", async () => {
    const { id } = await createShare(await newFile());
    expect((await patch(id, { mode: "password" }))!.status).toBe(400);
    const set = await ok<ShareInfo>(await patch(id, { mode: "password", password: "correct horse" }));
    expect(set).toMatchObject({ mode: "password", gen: 1 });
    expect(JSON.stringify(set)).not.toContain("correct horse");
    expect((await ok<ShareInfo>(await patch(id, { password: "battery staple" }))).gen).toBe(2);
    expect((await ok<ShareInfo>(await patch(id, { mode: "link" }))).gen).toBe(3);
  });

  it("sets expiry and comments", async () => {
    const file = await newFile();
    const { id } = await createShare(file);
    const info = await ok<ShareInfo>(await patch(id, { expiresDays: 7, comments: false }));
    expect(Date.parse(info.expiresAt!) - Date.now()).toBeGreaterThan(6.9 * 86400_000);
    expect(info.comments).toBe(false);
    expect(await room(file).mirror(id)).toMatchObject({ comments: false });
    expect((await ok<ShareInfo>(await patch(id, { expiresDays: null }))).expiresAt).toBeNull();
  });

  it("refuses unknown fields and modes", async () => {
    const { id } = await createShare(await newFile());
    expect((await patch(id, { mode: "public" }))!.status).toBe(400);
    expect((await patch(id, { expiresDays: 3 }))!.status).toBe(400);
  });
});

describe("stop sharing", () => {
  const stop = (id: string) => ownerCall("DELETE", `/v1/shares/${id}`);

  it("revokes the Share first, then disables the Room's mirror, then drops the Team's index", async () => {
    const file = await newFile();
    const { id } = await createShare(file);
    await publish(id);
    const state = await ok<ShareRevocation>(await stop(id));
    expect(state.state).toBe("revoked");
    expect((await room(file).mirror(id))?.active).toBe(false);
    expect(await team().hasShare(id)).toBe(false);
    expect(Object.keys(await team().reserved()).filter(k => k.includes(id))).toEqual([]);
    expect((await publicCall(`/s/${id}`)).status).toBe(404);
    expect((await publicCall(`/s/${id}/v/1/b/0.png`)).status).toBe(404);
  });

  it("keeps public reads dead and retries the Room by alarm when its answer is lost", async () => {
    const file = await newFile();
    const { id } = await createShare(file);
    await publish(id);
    await room(file).failNext("disableShare", "lost");
    const state = await ok<ShareRevocation>(await stop(id));
    expect(state).toMatchObject({ state: "revoking", steps: { share: true, room: false, team: false } });
    expect((await publicCall(`/s/${id}/v/1/b/0.png`)).status).toBe(404);
    expect(await team().hasShare(id)).toBe(true);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600_000);
    expect(await runDurableObjectAlarm(shareStub(id))).toBe(true);
    expect(await room(file).count("disableShare")).toBe(2);
    expect(await team().hasShare(id)).toBe(false);
    expect(await shareStub(id).revocation()).toMatchObject({ state: "revoked" });
  });

  it("retries the Team by alarm when it fails, without calling the Room again", async () => {
    const file = await newFile();
    const { id } = await createShare(file);
    await team().failNext("removeShare", "throw");
    expect(await ok<ShareRevocation>(await stop(id))).toMatchObject({ state: "revoking", steps: { share: true, room: true, team: false } });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 3600_000);
    await runDurableObjectAlarm(shareStub(id));
    expect(await room(file).count("disableShare")).toBe(1);
    expect(await team().hasShare(id)).toBe(false);
    expect(await shareStub(id).revocation()).toMatchObject({ state: "revoked" });
  });

  it("answers the same revoked state when asked again, and the id stays dead", async () => {
    const file = await newFile();
    const { id } = await createShare(file);
    const first = await ok<ShareRevocation>(await stop(id));
    expect(await shareStub(id).revoke()).toEqual(first);
    expect(await shareStub(id).info()).toBeNull();
    expect((await ownerCall("PATCH", `/v1/shares/${id}`, { mode: "link" }))!.status).toBe(404);
  });

  it("refuses a member who does not own the file", async () => {
    const { id } = await createShare(await newFile());
    expect((await ownerCall("DELETE", `/v1/shares/${id}`, undefined, ben))!.status).toBe(403);
    expect(await shareStub(id).revocation()).toEqual({ state: "live" });
  });
});
