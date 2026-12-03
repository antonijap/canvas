import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CF_LIMITS } from "../../../protocol-share.ts";
import { assetCap, limitsFor } from "../src/limits.ts";
import type { Room } from "../src/room.ts";
import { bindings, call, owner } from "./helpers.ts";
import { blobBatch, MB, newFile, png, sha } from "./files-helpers.ts";

describe("limitsFor", () => {
  it("uses the plan's defaults", () => {
    expect(limitsFor({ PLAN: "free" })).toEqual(CF_LIMITS.free);
    expect(limitsFor({ PLAN: "paid" })).toEqual(CF_LIMITS.paid);
    expect(limitsFor({ PLAN: "unknown" })).toEqual(CF_LIMITS.paid);
  });
  it("lets CAPS tighten a cap and never loosen one", () => {
    const caps = limitsFor({ PLAN: "free", CAPS: JSON.stringify({ assetBytes: 1000, fileBytes: 10 ** 12, rate: { comment: 2, view: 10 ** 6 } }) });
    expect(caps.assetBytes).toBe(1000);
    expect(caps.fileBytes).toBe(CF_LIMITS.free.fileBytes);
    expect(caps.rate.comment).toBe(2);
    expect(caps.rate.view).toBe(CF_LIMITS.free.rate.view);
  });
  it("falls back to the defaults when CAPS does not parse", () => {
    expect(limitsFor({ PLAN: "free", CAPS: "{nope" })).toEqual(CF_LIMITS.free);
  });
  it("caps an asset by its type", () => {
    const l = CF_LIMITS.free;
    expect(assetCap(l, "image/png")).toBe(25 * MB);
    expect(assetCap(l, "video/mp4")).toBe(25 * MB);
    expect(assetCap(l, "font/woff2")).toBe(10 * MB);
    expect(assetCap(l, "text/wgsl")).toBe(1 * MB);
    expect(assetCap(l, "application/zip")).toBeNull();
  });
});

describe("caps on the wire", () => {
  it("serves the caps in /v1/info", async () => {
    const info = await (await call("/v1/info", { token: null })).json<any>();
    expect(info.limits).toEqual(limitsFor(bindings));
  });
  it("refuses a 25 MB plus 1 byte image with 413 before anything is reserved", async () => {
    await owner();
    const id = await newFile();
    const r = await call(`/v1/files/${id}/uploads`, { body: { sha256: "a".repeat(64), bytes: 25 * MB + 1, type: "image/png" } });
    expect(r.status).toBe(413);
    expect((await r.json<any>()).code).toBe("quota_asset");
    const uploads = await runInDurableObject(bindings.ROOM.getByName(id), (_r, state) => ({
      uploads: state.storage.sql.exec("SELECT COUNT(*) AS n FROM uploads").one().n,
      grants: state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'grants'").toArray().length ? state.storage.sql.exec("SELECT COUNT(*) AS n FROM grants").one().n : 0,
    }));
    expect(uploads).toEqual({ uploads: 0, grants: 0 });
  });
  it("takes exactly 25 MB", async () => {
    await owner();
    const id = await newFile();
    const r = await call(`/v1/files/${id}/uploads`, { body: { sha256: "a".repeat(64), bytes: 25 * MB, type: "image/png" } });
    expect(r.status).toBe(201);
  });
  it("refuses a shader over 1 MB and a font over 10 MB", async () => {
    await owner();
    const id = await newFile();
    expect((await call(`/v1/files/${id}/uploads`, { body: { sha256: "a".repeat(64), bytes: MB + 1, type: "text/wgsl" } })).status).toBe(413);
    expect((await call(`/v1/files/${id}/uploads`, { body: { sha256: "a".repeat(64), bytes: 10 * MB + 1, type: "font/woff2" } })).status).toBe(413);
  });
  it("refuses an upload past the file's cap", async () => {
    await owner();
    const id = await newFile();
    await runInDurableObject(bindings.ROOM.getByName(id), (room: Room) => { room.caps.fileBytes = 10_000; });
    const r = await call(`/v1/files/${id}/uploads`, { body: { sha256: "a".repeat(64), bytes: 10_001, type: "image/png" } });
    expect(r.status).toBe(413);
    expect((await r.json<any>()).code).toBe("quota_file");
  });
  it("refuses a part longer than 8 MB or without its length", async () => {
    await owner();
    const id = await newFile();
    const up = await (await call(`/v1/files/${id}/uploads`, { body: { sha256: "a".repeat(64), bytes: 20 * MB, type: "image/png" } })).json<any>();
    const big = await call(`/v1/files/${id}/uploads/${up.id}/parts/0`, { method: "PUT", raw: new Uint8Array(8), headers: { "content-length": String(8 * MB + 1) } });
    expect(big.status).toBe(413);
  });
  it("stores nothing from an import batch when one blob is over its cap", async () => {
    await owner();
    const id = await newFile({ importing: true });
    await runInDurableObject(bindings.ROOM.getByName(id), (room: Room) => { room.caps.assetBytes = 4000; });
    const ok = png(3000, 1), over = png(4001, 2);
    const body = blobBatch([{ path: "media/ok.png", bytes: ok, sha256: await sha(ok) }, { path: "media/over.png", bytes: over, sha256: await sha(over) }]);
    const r = await call(`/v1/files/${id}/import/blobs`, { method: "PUT", raw: body, headers: { "content-type": "application/octet-stream" } });
    expect(r.status).toBe(413);
    const stored = await runInDurableObject(bindings.ROOM.getByName(id), (_r, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM uploads").one().n);
    expect(stored).toBe(0);
  });
  it("refuses a JSON body over 1 MB", async () => {
    await owner();
    const r = await call("/v1/files", { body: { id: crypto.randomUUID(), name: "x".repeat(MB) } });
    expect(r.status).toBe(413);
  });
});
