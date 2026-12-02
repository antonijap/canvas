// The default card picture of a file (no thumbnail board chosen, src/thumbnail-frame.ts): the page's first boards,
// fitted and centred at the card's 1.6:1 on the page's colour, never a crop of the window. The first board is the
// top-left one; its neighbours join while the picture stays big enough to read, so a long row of boards shows its
// start large instead of the whole row tiny. Pure: the export's child
// process (src/export-run.ts) draws the frame this makes like any other layer.

import { buildIndex, type CanvasDoc, type DocNode } from "./engine.ts";
import { topBox } from "./placement.ts";

export const OVERVIEW_ID = "canvas-thumbnail-overview";
/** The light canvas colour (src/tokens.ts canvasBg), for a page without a colour of its own. */
export const CANVAS_BG = "#F6F6F6";

export type Overview = { doc: CanvasDoc; id: string; width: number; height: number };

/**
 * A copy of `doc` where the visible boards named in `boards` (all visible top-level layers when empty) sit inside one
 * frame of the card's shape, their arrangement kept, with `pad` of the longer side around them. The document itself is
 * not changed and never written: the boards are moved (not copied) in the copy, so every id stays unique. Null when
 * there is nothing to draw.
 */
export function overviewDoc(doc: CanvasDoc, boards: readonly string[], background: string = CANVAS_BG, ratio = 1.6, pad = 0.05): Overview | null {
  const want = new Set(boards);
  const index = buildIndex(doc);
  const picked: { n: DocNode; x: number; y: number; w: number; h: number }[] = [];
  const rest: DocNode[] = [];
  for (const n of doc.children) {
    const on = n && typeof n === "object" && n.enabled !== false && n.type !== "sticker" && (!want.size || want.has(String(n.id)));
    if (!on) { rest.push(n); continue; }
    const b = topBox(n, undefined, index);
    if (!(b.w > 0 && b.h > 0)) { rest.push(n); continue; }
    picked.push({ n, ...b });
  }
  if (!picked.length) return null;
  const shown = firstBoards(picked, ratio);
  rest.push(...picked.filter((p) => !shown.includes(p)).map((p) => p.n));
  picked.splice(0, picked.length, ...shown);
  const minX = Math.min(...picked.map((p) => p.x)), minY = Math.min(...picked.map((p) => p.y));
  const bw = Math.max(...picked.map((p) => p.x + p.w)) - minX, bh = Math.max(...picked.map((p) => p.y + p.h)) - minY;
  const inner = Math.max(bw, bh * ratio);
  const width = Math.ceil(inner + 2 * pad * inner);
  const height = Math.ceil(width / ratio);
  const ox = minX - (width - bw) / 2, oy = minY - (height - bh) / 2;
  const frame: DocNode = {
    type: "frame", id: OVERVIEW_ID, name: "Overview", x: 0, y: 0, width, height, fill: background, clip: true, layout: "none",
    children: picked.map(({ n, x, y }) => ({ ...n, x: x - ox, y: y - oy })),
  };
  return { doc: { ...doc, children: [...rest, frame] }, id: OVERVIEW_ID, width, height };
}

type Box = { x: number; y: number; w: number; h: number };
/** How much of the card one unit of the boards' bounds takes: bigger reads better. */
const fitScale = (boxes: readonly Box[], ratio: number) => {
  const minX = Math.min(...boxes.map((b) => b.x)), minY = Math.min(...boxes.map((b) => b.y));
  const w = Math.max(...boxes.map((b) => b.x + b.w)) - minX, h = Math.max(...boxes.map((b) => b.y + b.h)) - minY;
  return 1 / Math.max(w, h * ratio);
};

/**
 * The boards a card shows: the top-left board (the leftmost of the top row), then its nearest neighbours, at most
 * `max`, while each keeps the picture at `keep` or more of the first board's size. Whole boards only: one left out is
 * not drawn, never cut at the card's edge.
 */
export function firstBoards<T extends Box>(boxes: readonly T[], ratio = 1.6, max = 4, keep = 0.5): T[] {
  if (boxes.length <= 1) return [...boxes];
  const topmost = boxes.reduce((a, b) => (b.y < a.y ? b : a));
  // The top row: boards that start within half the topmost board's height of it.
  const lead = boxes.filter((b) => b.y < topmost.y + topmost.h / 2).reduce((a, b) => (b.x < a.x ? b : a));
  const centre = (b: Box) => [b.x + b.w / 2, b.y + b.h / 2];
  const [cx, cy] = centre(lead);
  const near = boxes.filter((b) => b !== lead).sort((a, b) => Math.hypot(centre(a)[0] - cx, centre(a)[1] - cy) - Math.hypot(centre(b)[0] - cx, centre(b)[1] - cy));
  const shown: T[] = [lead];
  const floor = fitScale([lead], ratio) * keep;
  for (const b of near) {
    if (shown.length >= max) break;
    if (fitScale([...shown, b], ratio) >= floor) shown.push(b);
  }
  return shown;
}
