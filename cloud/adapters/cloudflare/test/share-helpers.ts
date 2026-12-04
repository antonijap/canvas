// Shared setup for the share tests: the Worker env with the Share DO and the Team and Room fakes, an owner, PNG
// fixtures and a publish helper that runs the owner flow (create, stage, boards, layers, commit).
import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { routePublic, routeShareOwner } from "../src/share/index.ts";
import type { Me, RateLimit, WorkerEnv } from "../src/ports.ts";
import type { BoardManifest, LayerBox, PrivateLayer, ShareInfo, ShareMode } from "../../../protocol-share.ts";
import type { FakeRoom, FakeTeam } from "./share-worker.ts";
import type { Share } from "../src/share/index.ts";

export const ORIGIN = "https://canvas-cloud-abc123.studio.workers.dev";
export const E = env as unknown as WorkerEnv;
export const team = () => (env as unknown as { TEAM: DurableObjectNamespace<FakeTeam> }).TEAM.getByName("team");
export const room = (file: string) => (env as unknown as { ROOM: DurableObjectNamespace<FakeRoom> }).ROOM.getByName(file);
export const shareStub = (id: string) => (env as unknown as { SHARE: DurableObjectNamespace<Share> }).SHARE.getByName(id);

export const anna: Me = { id: "p-anna", device: "d-anna", name: "Anna", email: "anna@studio.test", role: "owner", gen: 1 };
export const ben: Me = { id: "p-ben", device: "d-ben", name: "Ben", email: "ben@studio.test", role: "editor", gen: 1 };

/** The owner route's answer; null (not a share route) is typed away, tests that expect it check toBeNull. */
export async function ownerCall(method: string, path: string, body?: unknown, me: Me = anna, over: Partial<WorkerEnv> = {}): Promise<Response> {
  const raw = body instanceof Uint8Array;
  return (await routeShareOwner(new Request(ORIGIN + path, {
    method, headers: { "content-type": raw ? "image/png" : "application/json" },
    ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  }), { ...E, ...over }, me))!;
}

export async function ok<T>(response: Response | null, status = 200): Promise<T> {
  expect(response).not.toBeNull();
  const text = await response!.text();
  expect(response!.status, text).toBe(status);
  return JSON.parse(text) as T;
}

export async function newFile(owner = anna.id) {
  const file = crypto.randomUUID();
  await team().setFile(file, owner);
  return file;
}

export async function createShare(file: string, body: { title?: string; mode?: ShareMode; comments?: boolean; expiresDays?: 7 | 30 | null } = {}) {
  return ok<ShareInfo>(await ownerCall("POST", `/v1/files/${file}/shares`, { title: "Studio review", mode: "link", comments: true, ...body }));
}

function crc32(bytes: Uint8Array) {
  let c = ~0;
  for (const b of bytes) { c ^= b; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
  return ~c >>> 0;
}

/** A PNG-shaped file: the signature, an IHDR chunk for w x h, then `fill` bytes standing in for the image data. */
export function png(w: number, h: number, fill = 64): Uint8Array {
  const out = new Uint8Array(8 + 25 + fill);
  out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const v = new DataView(out.buffer);
  v.setUint32(8, 13);
  out.set([0x49, 0x48, 0x44, 0x52], 12);
  v.setUint32(16, w);
  v.setUint32(20, h);
  out.set([8, 6, 0, 0, 0], 24);
  v.setUint32(29, crc32(out.subarray(12, 29)));
  for (let i = 33; i < out.length; i++) out[i] = (i * 7) & 0xff;
  return out;
}

export async function sha(bytes: Uint8Array) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
}

export interface Fixture { bytes: Uint8Array; manifest: BoardManifest }
export async function board(n: number, pageLabel = "Page 1", w = 400, h = 300, fill = 64): Promise<Fixture> {
  const bytes = png(w, h, fill);
  return { bytes, manifest: { n, pageLabel, w, h, logicalW: w / 2, logicalH: h / 2, bytes: bytes.byteLength, sha256: await sha(bytes) } };
}

export const box = (l: string, z = 1, x = 0.1, y = 0.1, w = 0.5, h = 0.5): LayerBox => ({ l, x, y, w, h, z });
export const mapped = (l: string, n = 0): PrivateLayer => ({ l, page: "page-1", board: `board-${n}`, node: `node-${l}` });

/** Stages, uploads and commits one version; answers the committed ShareInfo. */
export async function publish(id: string, boards?: Fixture[], expect_: number | null = null,
  layers?: { boards: { n: number; boxes: LayerBox[] }[]; map: PrivateLayer[] }) {
  const list = boards ?? [await board(0), await board(1, "Page 2")];
  const { v } = await ok<{ v: number }>(await ownerCall("POST", `/v1/shares/${id}/versions`, { boards: list.map(b => b.manifest) }));
  for (const b of list) await ok(await ownerCall("PUT", `/v1/shares/${id}/versions/${v}/boards/${b.manifest.n}`, b.bytes));
  const l = layers ?? {
    boards: list.map((b, i) => ({ n: b.manifest.n, boxes: [box(`l${2 * i + 1}`, 1), box(`l${2 * i + 2}`, 2, 0.2, 0.2, 0.2, 0.2)] })),
    map: list.flatMap((b, i) => [mapped(`l${2 * i + 1}`, b.manifest.n), mapped(`l${2 * i + 2}`, b.manifest.n)]),
  };
  await ok(await ownerCall("PUT", `/v1/shares/${id}/versions/${v}/layers`, l));
  return ok<ShareInfo>(await ownerCall("POST", `/v1/shares/${id}/versions/${v}/commit`, { expect: expect_ }));
}

/** A rate-limit binding that always says yes or always says no, and counts its calls. */
export function limiter(success: boolean): RateLimit & { calls: number } {
  const rl = { calls: 0, async limit() { rl.calls++; return { success }; } };
  return rl;
}

export async function publicCall(path: string, init: RequestInit & { cookie?: string; ip?: string } = {}, over: Partial<WorkerEnv> = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.cookie) headers.set("cookie", init.cookie);
  headers.set("cf-connecting-ip", init.ip ?? "203.0.113.7");
  return (await routePublic(new Request(ORIGIN + path, { ...init, headers }), { ...E, ...over }))!;
}
