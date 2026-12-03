import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { bindings, call, envelope, member, owner } from "./helpers.ts";
import { action, blobBatch, board, gunzip, manifest, MB, newFile, png, sha } from "./files-helpers.ts";

describe("files", () => {
  it("creates a file, lists it and reads its row and first manifest", async () => {
    await owner();
    const id = await newFile({ name: "Launch plan" });
    const list = await (await call("/v1/files")).json<any>();
    expect(list.files.map((f: any) => f.id)).toContain(id);
    expect(list.files.find((f: any) => f.id === id).can_delete).toBe(true);
    const row = await (await call(`/v1/files/${id}`)).json<any>();
    expect(row).toMatchObject({ id, name: "Launch plan", state: "live" });
    const m = await manifest(id);
    expect(m).toMatchObject({ file: id, seq: 0, boards: [] });
  });

  it("refuses a file id that is taken", async () => {
    await owner();
    const id = await newFile();
    const r = await call("/v1/files", { body: { id, name: "Again" } });
    expect(r.status).toBe(409);
  });

  it("keeps an importing file private to its importer", async () => {
    await owner();
    const ben = await member("editor");
    const id = await newFile({ importing: true });
    expect((await call(`/v1/files/${id}`, { token: ben.token })).status).toBe(404);
    expect((await call(`/v1/files/${id}`)).status).toBe(200);
  });

  it("imports blobs, actions and comments, reads everything back, then publishes", async () => {
    await owner();
    const id = await newFile({ importing: true });
    const a = png(3000, 1), b = png(5000, 2);
    const items = [{ path: "media/a.png", bytes: a, sha256: await sha(a) }, { path: "media/b.png", bytes: b, sha256: await sha(b) }];
    const put = await call(`/v1/files/${id}/import/blobs`, { method: "PUT", raw: blobBatch(items), headers: { "content-type": "application/octet-stream" } });
    expect(put.status).toBe(200);
    const ops = [...items.map(i => ({ k: "blob", path: i.path, sha256: i.sha256, bytes: i.bytes.length, type: "image/png" })), board("b1"), board("b2")];
    const acted = await call(`/v1/files/${id}/import/actions`, { body: { actions: [action(0, ops)] } });
    expect(acted.status).toBe(200);
    const comment = envelope(id);
    const commented = await call(`/v1/files/${id}/import/comments`, { body: { ops: [comment] } });
    expect(commented.status).toBe(200);
    const social = await commented.json<any>();
    expect(social.seq).toBe(1);

    const m = await manifest(id);
    expect(m.boards.map((x: any) => x.id).sort()).toEqual(["b1", "b2"]);
    expect(m.blobs.map((x: any) => x.path).sort()).toEqual(["media/a.png", "media/b.png"]);
    const boardObject = await call(`/v1/files/${id}/boards/${m.boards[0].sha256}`);
    expect(boardObject.status).toBe(200);
    expect(JSON.parse(await gunzip(await boardObject.arrayBuffer())).id).toBe(m.boards[0].id);

    const batch = await call(`/v1/files/${id}/blob-batch`, { body: { hashes: [items[0].sha256, items[1].sha256] } });
    expect(batch.status).toBe(200);
    const bytes = new Uint8Array(await batch.arrayBuffer());
    expect(bytes.length).toBe(8000);
    expect(await sha(bytes.subarray(0, 3000))).toBe(items[0].sha256);
    expect(await sha(bytes.subarray(3000))).toBe(items[1].sha256);

    const done = await call(`/v1/files/${id}/import/complete`, { body: { seq: m.seq, epoch: m.epoch, commentsSeq: 1 } });
    expect(done.status).toBe(200);
    expect((await (await call(`/v1/files/${id}`)).json<any>()).state).toBe("live");
    // A lost answer repeats the completion: still fine.
    expect((await call(`/v1/files/${id}/import/complete`, { body: { seq: m.seq, epoch: m.epoch, commentsSeq: 1 } })).status).toBe(200);
  });

  it("refuses the completion when the file changed since the client verified it", async () => {
    await owner();
    const id = await newFile({ importing: true });
    expect((await call(`/v1/files/${id}/import/actions`, { body: { actions: [action(0, [board("b1")])] } })).status).toBe(200);
    const r = await call(`/v1/files/${id}/import/complete`, { body: { seq: 0, epoch: 1, commentsSeq: 0 } });
    expect(r.status).toBe(409);
    expect((await r.json<any>()).code).toBe("file_changed");
  });

  it("takes a large asset in parts, checks it once at completion, and serves ranges", async () => {
    await owner();
    const id = await newFile();
    const bytes = png(9 * MB + 123, 3);
    const hash = await sha(bytes);
    const up = await call(`/v1/files/${id}/uploads`, { body: { sha256: hash, bytes: bytes.length, type: "image/png" } });
    expect(up.status).toBe(201);
    const { id: upload } = await up.json<any>();
    const p0 = await call(`/v1/files/${id}/uploads/${upload}/parts/0`, { method: "PUT", raw: bytes.slice(0, 8 * MB), headers: { "content-length": String(8 * MB) } });
    expect(p0.status).toBe(200);
    // The same part again is a conflict, not a second copy.
    expect((await call(`/v1/files/${id}/uploads/${upload}/parts/0`, { method: "PUT", raw: bytes.slice(0, 8 * MB), headers: { "content-length": String(8 * MB) } })).status).toBe(409);
    const early = await call(`/v1/files/${id}/uploads/${upload}/complete`, { body: {} });
    expect(early.status).toBe(400);
    const rest = bytes.slice(8 * MB);
    expect((await call(`/v1/files/${id}/uploads/${upload}/parts/1`, { method: "PUT", raw: rest, headers: { "content-length": String(rest.length) } })).status).toBe(200);
    const done = await call(`/v1/files/${id}/uploads/${upload}/complete`, { body: {} });
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ sha256: hash, stored: true });
    // The file names it, then the bytes read back whole and by range.
    const sync = await call(`/v1/files/${id}/sync`, { body: { type: "actions", epoch: 1, actions: [action(0, [{ k: "blob", path: "media/big.png", sha256: hash, bytes: bytes.length, type: "image/png" }])] }, headers: { "x-canvas-files-protocol": "3" } });
    expect(sync.status).toBe(200);
    const whole = await call(`/v1/files/${id}/blobs/${hash}`);
    expect(whole.status).toBe(200);
    expect(await sha(new Uint8Array(await whole.arrayBuffer()))).toBe(hash);
    const part = await call(`/v1/files/${id}/blobs/${hash}`, { headers: { range: `bytes=${8 * MB - 2}-${8 * MB + 1}` } });
    expect(part.status).toBe(206);
    expect([...new Uint8Array(await part.arrayBuffer())]).toEqual([...bytes.slice(8 * MB - 2, 8 * MB + 2)]);
    // Its parts are gone; its bytes are held on the Team's ledger.
    const parts = await runInDurableObject(bindings.ROOM.getByName(id), (_r, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM objects WHERE key LIKE 'uploads/%'").one().n);
    expect(parts).toBe(0);
    const held = await bindings.TEAM.getByName("team").storageHeld();
    expect(held).toBeGreaterThanOrEqual(bytes.length);
  });

  it("refuses parts with a wrong hash at completion and gives their storage back", async () => {
    await owner();
    const id = await newFile();
    const bytes = png(1000, 4);
    const up = await (await call(`/v1/files/${id}/uploads`, { body: { sha256: "0".repeat(64), bytes: 1000, type: "image/png" } })).json<any>();
    expect((await call(`/v1/files/${id}/uploads/${up.id}/parts/0`, { method: "PUT", raw: bytes, headers: { "content-length": "1000" } })).status).toBe(200);
    const done = await call(`/v1/files/${id}/uploads/${up.id}/complete`, { body: {} });
    expect(done.status).toBe(400);
    const room = bindings.ROOM.getByName(id);
    const left = await runInDurableObject(room, (_r, state) => ({
      parts: state.storage.sql.exec("SELECT COUNT(*) AS n FROM objects WHERE key LIKE 'uploads/%'").one().n,
      grant: state.storage.sql.exec("SELECT state FROM grants").toArray().map(r => r.state),
    }));
    expect(left.parts).toBe(0);
    expect(left.grant).toEqual(["release"]);
  });

  it("moves a file out: the readback, then trash bound to the seen seq, idempotent by token", async () => {
    await owner();
    const id = await newFile();
    expect((await call(`/v1/files/${id}/sync`, { body: { type: "actions", epoch: 1, actions: [action(0, [board("b1")])] }, headers: { "x-canvas-files-protocol": "3" } })).status).toBe(200);
    const social = await (await call(`/v1/files/${id}/move`)).json<any>();
    const m = await manifest(id);
    const token = crypto.randomUUID();
    const stale = await call(`/v1/files/${id}/move`, { method: "DELETE", body: { seq: m.seq - 1, epoch: m.epoch, commentsSeq: social.seq, token } });
    expect(stale.status).toBe(409);
    const moved = await call(`/v1/files/${id}/move`, { method: "DELETE", body: { seq: m.seq, epoch: m.epoch, commentsSeq: social.seq, token } });
    expect(moved.status).toBe(200);
    expect((await call(`/v1/files/${id}/move`, { method: "DELETE", body: { seq: m.seq, epoch: m.epoch, commentsSeq: social.seq, token } })).status).toBe(200);
    expect((await call(`/v1/files/${id}/manifest`)).status).toBe(404);
    const list = await (await call("/v1/files")).json<any>();
    expect(list.files.map((f: any) => f.id)).not.toContain(id);
  });

  it("discards an unfinished import: rows, objects and grants go", async () => {
    await owner();
    const id = await newFile({ importing: true });
    const a = png(2000, 5);
    await call(`/v1/files/${id}/import/blobs`, { method: "PUT", raw: blobBatch([{ path: "media/a.png", bytes: a, sha256: await sha(a) }]), headers: { "content-type": "application/octet-stream" } });
    const before = await bindings.TEAM.getByName("team").storageHeld();
    expect((await call(`/v1/files/${id}/import`, { method: "DELETE", body: {} })).status).toBe(200);
    expect(await bindings.TEAM.getByName("team").storageHeld()).toBe(before - 2000);
    expect(await bindings.TEAM.getByName("team").fileRow(id)).toBeNull();
    expect((await call(`/v1/files/${id}`)).status).toBe(404);
  });

  it("lets only owners and editors write, and a viewer read", async () => {
    await owner();
    const id = await newFile();
    const viewer = await member("viewer");
    expect((await call(`/v1/files/${id}/manifest`, { token: viewer.token, headers: { "x-canvas-files-protocol": "3" } })).status).toBe(200);
    expect((await call(`/v1/files/${id}`, { token: viewer.token, method: "PATCH", body: { name: "Mine" } })).status).toBe(403);
    expect((await call(`/v1/files/${id}`, { method: "PATCH", body: { name: "Renamed" } })).status).toBe(200);
  });

  it("duplicates a file with its assets", async () => {
    await owner();
    const id = await newFile({ name: "Source" });
    const a = png(4000, 6);
    const hash = await sha(a);
    const up = await (await call(`/v1/files/${id}/uploads`, { body: { sha256: hash, bytes: a.length, type: "image/png" } })).json<any>();
    expect((await call(`/v1/files/${id}/uploads/${up.id}`, { method: "PUT", raw: a })).status).toBe(200);
    expect((await call(`/v1/files/${id}/sync`, { body: { type: "actions", epoch: 1, actions: [action(0, [{ k: "blob", path: "media/a.png", sha256: hash, bytes: a.length, type: "image/png" }, board("b1")])] }, headers: { "x-canvas-files-protocol": "3" } })).status).toBe(200);
    const copy = await call(`/v1/files/${id}/duplicate`, { body: {} });
    expect(copy.status).toBe(201);
    const { id: copyId, name } = await copy.json<any>();
    expect(name).toBe("Source copy");
    const m = await manifest(copyId);
    expect(m.boards.map((b: any) => b.id)).toEqual(["b1"]);
    expect((await call(`/v1/files/${copyId}/blobs/${hash}`)).status).toBe(200);
  });
});
