import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import type { SqlStore } from "../../../core/sql.ts";
import { SqlObjects } from "../src/objects-sql.ts";
import { bindings } from "./helpers.ts";

const MiB = 1024 * 1024;
const KEY = `files/${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}/blobs/${"a".repeat(64)}`;

function stream(bytes: Uint8Array) {
  return new ReadableStream<Uint8Array>({ start(c) { for (let at = 0; at < bytes.length; at += 256 * 1024) c.enqueue(bytes.slice(at, at + 256 * 1024)); c.close(); } });
}
async function read(s: ReadableStream<Uint8Array>) {
  return new Uint8Array(await new Response(s).arrayBuffer());
}

it("serves the right bytes from a range in a multipart object with short chunks at part edges", async () => {
  const total = 11 * MiB, PART = 5 * MiB;
  const bytes = new Uint8Array(total);
  for (let i = 0; i < total; i++) bytes[i] = (i >> 20) * 16 + (i & 15);
  await runInDurableObject(bindings.ROOM.getByName("range-" + crypto.randomUUID()), async (_r, state) => {
    const objects = new SqlObjects(state.storage as unknown as SqlStore);
    for (let n = 0, at = 0; at < total; n++, at += PART) {
      const part = bytes.subarray(at, Math.min(total, at + PART));
      await objects.putPart("upload-range-1", n, stream(part), part.length, () => {});
    }
    expect(objects.commitParts("upload-range-1", KEY)).toBe(true);
    const at = 9 * MiB + 3;
    const got = await read(objects.stream(KEY, at, at + 99)!);
    expect(Array.from(got)).toEqual(Array.from(bytes.subarray(at, at + 100)));
    expect(Array.from(await read(objects.stream(KEY, total - 10)!))).toEqual(Array.from(bytes.subarray(total - 10)));
  });
});
