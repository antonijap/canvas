// What a share link publishes: each chosen board as a PNG, plus a map of its layers that says where to click and nothing
// else. The pictures are drawn by the same headless renderer as Export (src/export-run.ts, `share` request), offline: no
// web image, no Google font, only files inside the package. A layer box is a drawn layer's rectangle as fractions of its
// board, in paint order (z rises), clipped to the board; hidden layers are not drawn, so they are not listed. The ids on
// the public side (l1..lN) are drawn at random for every version, and the private map from id to {page, board, node} goes
// only to the owner's route of the Worker (never served).

import { createHash, randomInt } from "node:crypto";
import { CF_LIMITS, type BoardManifest, type LayerBox, type PrivateLayer, type VersionLayers } from "../cloud/protocol-share.ts";
import { ExportError, runExport, type ExportRequest, type ExportedFile } from "./export.ts";

export const SHARE_MAX_SIDE = CF_LIMITS.free.pngSide;
export const SHARE_SCALE_MAX = 2;

/** As sharp as 2x allows, never more than 4096 px a side. */
export const shareScale = (r: { width: number; height: number }): number => Math.min(SHARE_SCALE_MAX, SHARE_MAX_SIDE / Math.max(r.width, r.height, 1));

/** One rendered board, before it becomes a manifest entry. `layers` are in canvas units, relative to the board. */
export interface RenderedFile {
  /** The board's node id. */
  id: string;
  name: string;
  /** The page's id, and its label (defaults to the id). */
  page: string;
  pageLabel?: string;
  /** PNG pixels. */
  width: number;
  height: number;
  /** The board's size in canvas units. */
  logicalW: number;
  logicalH: number;
  bytes: number;
  /** The PNG, base64. */
  data: string;
  layers: { id: string; x: number; y: number; width: number; height: number }[];
}

const round = (v: number) => Math.round(v * 1e5) / 1e5;

/** Opaque boxes per board and the private map. Ids are a fresh random assignment of l1..lN across the whole version. */
export function boxesFor(files: RenderedFile[], cap = CF_LIMITS.free.layerBoxesPerBoard): { boards: { n: number; boxes: LayerBox[] }[]; map: PrivateLayer[] } {
  const kept = files.map((f) => {
    let layers = f.layers.filter((l) => l.width > 0 && l.height > 0);
    if (layers.length > cap) {
      // Too many to hit-test: keep the largest, in their paint order.
      const keep = new Set(layers.map((l, i) => ({ i, a: l.width * l.height })).sort((a, b) => b.a - a.a || b.i - a.i).slice(0, cap).map((x) => x.i));
      layers = layers.filter((_, i) => keep.has(i));
    }
    return layers;
  });
  const total = kept.reduce((n, l) => n + l.length, 0);
  const ids = Array.from({ length: total }, (_, i) => i + 1);
  for (let i = ids.length - 1; i > 0; i--) { const j = randomInt(i + 1); [ids[i], ids[j]] = [ids[j], ids[i]]; }
  let next = 0;
  const map: PrivateLayer[] = [];
  const boards = files.map((f, n) => ({
    n,
    boxes: kept[n].map((l, z) => {
      const id = `l${ids[next++]}`;
      map.push({ l: id, page: f.page, board: f.id, node: l.id });
      return { l: id, x: round(l.x / f.logicalW), y: round(l.y / f.logicalH), w: round(l.width / f.logicalW), h: round(l.height / f.logicalH), z: z + 1 };
    }),
  }));
  return { boards, map };
}

export interface RenderedShare {
  manifest: BoardManifest[];
  pngs: Buffer[];
  layers: VersionLayers;
  warnings: string[];
}

/**
 * Draws `boards` (in the order given) of a document into a version's pictures. A PNG over the byte cap is drawn again
 * a little smaller, up to three times; past that it is refused rather than cut. `run` is the export runner.
 */
export async function renderShare(
  o: { port: number; docFile: string; boards: { id: string; page: string; pageLabel?: string }[] },
  run: (port: number, docFile: string, req: ExportRequest, timeoutMs?: number) => Promise<{ files: ExportedFile[]; warnings: string[] }> = runExport,
): Promise<RenderedShare> {
  const caps = CF_LIMITS.free;
  if (!o.boards.length) throw new ExportError(422, "invalid", "There is nothing to share: this page has no boards.");
  if (o.boards.length > caps.boardsPerShare) throw new ExportError(422, "quota", `A link shows at most ${caps.boardsPerShare} boards. This page has ${o.boards.length}.`);
  const shrink: Record<string, number> = {};
  const done = new Map<string, ExportedFile>();
  const warnings = new Set<string>();
  let todo = o.boards.map((b) => b.id);
  for (let pass = 0; todo.length; pass++) {
    const r = await run(o.port, o.docFile, { file: o.docFile, ids: [], format: "png", items: [], share: { boards: todo, maxSide: SHARE_MAX_SIDE, scaleMax: SHARE_SCALE_MAX, shrink: { ...shrink } } }, 180_000);
    for (const w of r.warnings) warnings.add(w);
    const over: string[] = [];
    for (const f of r.files) {
      if (f.bytes > caps.pngBytes) {
        if (pass >= 3) throw new ExportError(422, "quota", `"${f.name}" is too detailed to share as a picture (over ${Math.round(caps.pngBytes / 1048576)} MB).`);
        shrink[f.id] = (shrink[f.id] ?? 1) * 0.7;
        over.push(f.id);
      } else done.set(f.id, f);
    }
    todo = over;
  }
  const files: RenderedFile[] = o.boards.map((b) => {
    const f = done.get(b.id)!;
    return { id: b.id, name: f.name, page: b.page, pageLabel: b.pageLabel, width: f.width, height: f.height, logicalW: f.logical?.width ?? f.width, logicalH: f.logical?.height ?? f.height, bytes: f.bytes, data: f.data ?? "", layers: f.layers ?? [] };
  });
  const pngs = files.map((f) => Buffer.from(f.data, "base64"));
  const { boards, map } = boxesFor(files, caps.layerBoxesPerBoard);
  return {
    manifest: files.map((f, n) => ({ n, pageLabel: (f.pageLabel ?? f.page).slice(0, 80), w: f.width, h: f.height, logicalW: f.logicalW, logicalH: f.logicalH, bytes: pngs[n].length, sha256: createHash("sha256").update(pngs[n]).digest("hex") })),
    pngs,
    layers: { boards, map },
    warnings: [...warnings].slice(0, 20),
  };
}
