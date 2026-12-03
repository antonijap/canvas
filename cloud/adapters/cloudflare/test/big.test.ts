import { runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { bindings, call, owner } from "./helpers.ts";
import { action, gunzip, manifest, MB, newFile } from "./files-helpers.ts";

/** One synthetic board of about `bytes` of JSON: rectangles with long notes. */
function bigBoard(n: number, bytes: number) {
  const note = "Synthetic layer note for a large file fixture. ".repeat(18);
  const children = [];
  for (let i = 0, size = 0; size < bytes; i++) {
    const node = { id: `b${n}r${i}`, type: "rectangle", name: `Layer ${i}`, x: i % 40 * 20, y: Math.floor(i / 40) * 20, width: 18, height: 18, fill: "#e5e5e5", note };
    size += JSON.stringify(node).length;
    children.push(node);
  }
  return { k: "insert", parent: null, after: null, node: { id: `board${n}`, type: "frame", name: `Board ${n}`, x: n * 1000, y: 0, width: 800, height: 600, children } };
}

it("imports 200 boards of about 60 MB and snapshots them one board at a time", { timeout: 300_000 }, async () => {
  await owner();
  const id = await newFile({ importing: true, name: "Many boards" });
  const BOARDS = 200, BOARD_BYTES = 300 * 1024;
  let total = 0, seq = 0;
  let batch: unknown[] = [];
  const flush = async () => {
    if (!batch.length) return;
    const r = await call(`/v1/files/${id}/import/actions`, { body: { actions: [action(seq, batch)] } });
    expect(r.status).toBe(200);
    seq += batch.length;
    batch = [];
  };
  for (let n = 0; n < BOARDS; n++) {
    const op = bigBoard(n, BOARD_BYTES);
    total += JSON.stringify(op).length;
    batch.push(op);
    if (batch.length === 3) await flush();
  }
  await flush();
  expect(total).toBeGreaterThan(58 * MB);

  const done = await call(`/v1/files/${id}/import/complete`, { body: { seq, epoch: 1, commentsSeq: 0 } });
  expect(done.status).toBe(200);
  const m = await manifest(id);
  expect(m.seq).toBe(seq);
  expect(m.boards).toHaveLength(BOARDS);
  // Every board object is there and whole; nothing waits in the staging table.
  const room = bindings.ROOM.getByName(id);
  const state = await runInDurableObject(room, (_r, s) => ({
    staged: s.storage.sql.exec("SELECT COUNT(*) AS n FROM snapshot_stage").one().n,
    boards: s.storage.sql.exec("SELECT COUNT(*) AS n FROM objects_meta WHERE key >= ? AND key < ?", `files/${id}/boards/`, `files/${id}/boards0`).one().n,
  }));
  expect(state).toEqual({ staged: 0, boards: BOARDS });
  const last = m.boards[BOARDS - 1];
  const r = await call(`/v1/files/${id}/boards/${last.sha256}`);
  expect(r.status).toBe(200);
  const text = await gunzip(await r.arrayBuffer());
  expect(text.length).toBeGreaterThan(BOARD_BYTES);
  expect(JSON.parse(text).id).toBe(last.id);
});
