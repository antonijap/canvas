import { expect } from "vitest";
import { call } from "./helpers.ts";

export const MB = 1024 * 1024;

/** `n` bytes that sniff as PNG: the signature, then a counter pattern seeded by `seed`. */
export function png(n: number, seed = 1): Uint8Array {
  const b = new Uint8Array(n);
  for (let i = 0; i < n; i++) b[i] = (i * 31 + seed * 7 + 1) & 0xff || 1;
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].slice(0, n));
  return b;
}
export async function sha(b: Uint8Array): Promise<string> {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b)), x => x.toString(16).padStart(2, "0")).join("");
}

/** A new live or importing file of the caller. */
export async function newFile(o: { token?: string; importing?: boolean; transfer?: boolean; name?: string } = {}): Promise<string> {
  const id = crypto.randomUUID();
  const r = await call("/v1/files", { token: o.token, body: { id, name: o.name ?? "Plan", ...(o.importing ? { importing: true, transfer: o.transfer ?? true, sourceVisible: true } : {}) } });
  expect(r.status).toBe(201);
  return id;
}

/** The `<u32 header length><JSON header><bytes>` body of PUT import/blobs. */
export function blobBatch(items: { path: string; bytes: Uint8Array; sha256: string }[]): Uint8Array {
  const header = new TextEncoder().encode(JSON.stringify(items.map(i => ({ k: "blob", path: i.path, sha256: i.sha256, bytes: i.bytes.length, type: "image/png" }))));
  const total = 4 + header.length + items.reduce((n, i) => n + i.bytes.length, 0);
  const out = new Uint8Array(total);
  new DataView(out.buffer).setUint32(0, header.length);
  out.set(header, 4);
  let at = 4 + header.length;
  for (const i of items) { out.set(i.bytes, at); at += i.bytes.length; }
  return out;
}

export const action = (baseSeq: number, ops: unknown[]) => ({ id: crypto.randomUUID(), baseSeq, epoch: 1, at: new Date().toISOString(), ops });
export const board = (id: string, children: unknown[] = []) => ({ k: "insert", parent: null, after: null, node: { id, type: "frame", name: id, x: 0, y: 0, width: 100, height: 100, children } });

export async function manifest(file: string, token?: string): Promise<any> {
  const r = await call(`/v1/files/${file}/manifest`, { token, headers: { "x-canvas-files-protocol": "3", "x-canvas-files-capabilities": "whiteboard" } });
  expect(r.status).toBe(200);
  return r.json();
}

/** gunzip of a board object fetched from the Cloud. */
export async function gunzip(bytes: ArrayBuffer): Promise<string> {
  return new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))).text();
}
