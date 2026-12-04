import { compileMotion, poseAffine } from "./motion-logic.js";

export const MAX_SPRITES = 256;
const kids = n => n.children ?? [];
const parts = a => [].concat(a || []);
const right = r => r.x + r.w, bottom = r => r.y + r.h;
const points = r => [[r.x, r.y], [right(r), r.y], [r.x, bottom(r)], [right(r), bottom(r)]];
const positive = r => r && r.w > 0 && r.h > 0;
const contains = (a, b) => b.x >= a.x && b.y >= a.y && right(b) <= right(a) && bottom(b) <= bottom(a);
function union(a, b) {
  if (!a) return b;
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(right(a), right(b)) - x, h: Math.max(bottom(a), bottom(b)) - y };
}
function intersect(a, b) {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, w: Math.max(0, Math.min(right(a), right(b)) - x), h: Math.max(0, Math.min(bottom(a), bottom(b)) - y) };
}

function dependent(n) {
  return n.mask || (n.blendMode && n.blendMode !== "normal")
    || parts(n.effect).some(e => e?.type === "background_blur" && e.enabled !== false)
    || [n.fill, n.stroke].some(p => parts(p).some(f => f?.enabled !== false && (f?.type === "shader" || (f?.blendMode && f.blendMode !== "normal"))))
    || n.type === "browser" || n.type === "script";
}

function insideRounded(bounds, clip, radius) {
  const caps = parts(radius);
  if (!caps.some(r => r > 0)) return true;
  if (!contains(clip, bounds)) return false;
  const [tl, tr, br, bl] = Array.from({ length: 4 }, (_, i) => Math.max(0, caps[i] ?? caps[0]));
  const ratio = Math.min(1, clip.w / (tl + tr), clip.w / (bl + br), clip.h / (tl + bl), clip.h / (tr + br));
  const corners = [[tl, clip.x, clip.y, 1, 1], [tr, right(clip), clip.y, -1, 1],
    [br, right(clip), bottom(clip), -1, -1], [bl, clip.x, bottom(clip), 1, -1]];
  return points(bounds).every(([x, y]) => corners.every(([radius, cx, cy, sx, sy]) => {
    const r = radius * ratio;
    const dx = Math.max(0, r - (x - cx) * sx), dy = Math.max(0, r - (y - cy) * sy);
    return dx * dx + dy * dy <= r * r;
  }));
}

// Sample each track independently. Combining the ranges also covers tracks with different delays or periods.
export function motionEnvelope(compiled, pivot, ink) {
  const ranges = {}, low = {}, high = {};
  for (const { prop, from, to, rest, ease, segments } of compiled.tracks) {
    if (prop === "opacity") continue;
    let lo = Math.min(from, to, rest), hi = Math.max(from, to, rest);
    const spans = segments ?? [{ from, to, ease }];
    for (const [index, span] of spans.entries()) {
      lo = Math.min(lo, span.to); hi = Math.max(hi, span.to);
      for (let i = 1; i < 64; i++) {
        const p = span.ease(i / 64);
        const n = span.from + (span.to - span.from) * p;
        const resumed = index === 0 ? rest + (span.to - rest) * p : n;
        lo = Math.min(lo, n, resumed); hi = Math.max(hi, n, resumed);
      }
    }
    ranges[prop] = [lo, hi]; low[prop] = lo; high[prop] = hi;
  }
  const tx = low.translateX ?? 0, ty = low.translateY ?? 0;
  const dx = (high.translateX ?? 0) - tx, dy = (high.translateY ?? 0) - ty;
  const scales = ["scale", "scaleX", "scaleY"].filter(k => ranges[k]);
  if (!ranges.rotate && !scales.length) return { x: ink.x + tx, y: ink.y + ty, w: ink.w + dx, h: ink.h + dy };
  let bounds;
  const add = p => {
    const [a, b, c, d, e, f] = poseAffine(p, pivot, compiled.origins);
    const xy = points(ink).map(([x, y]) => [a * x + c * y + e, b * x + d * y + f]);
    const xs = xy.map(p => p[0]), ys = xy.map(p => p[1]);
    const x = Math.min(...xs), y = Math.min(...ys);
    bounds = union(bounds, { x, y, w: Math.max(...xs) - x, h: Math.max(...ys) - y });
  };
  const angles = ranges.rotate ?? [0, 0];
  const steps = Math.min(72, Math.ceil((angles[1] - angles[0]) / 5));
  for (let mask = 0; mask < 2 ** scales.length; mask++) {
    const p = Object.fromEntries(scales.map((k, i) => [k, ranges[k][(mask >> i) & 1]]));
    for (let n = 0; n <= steps; n++) add({ ...p, rotate: angles[0] + Math.min(360, angles[1] - angles[0]) * n / (steps || 1) });
  }
  return { x: bounds.x + tx, y: bounds.y + ty, w: bounds.w + dx, h: bounds.h + dy };
}

const live = n => n.type === "browser" || n.type === "script" || kids(n).some(live);

/**
 * How a board's hover motion plays in the app.
 * - "lift": every animated layer moves in a sprite of its own (cheap: the board is not drawn again).
 * - "redraw": some layer can't be lifted (a later layer paints over its path, a blend mode, a clip...), so the
 *   board is drawn again every frame with each layer posed in place (`layers`). `fallback` says why.
 * `skipped` lists the layers that don't move in either mode, with the reason. Nothing is left out silently.
 */
export function planMotion(root, geometry, { scale = 1, budget = Infinity } = {}) {
  const sprites = [], skipped = [], animated = [];
  const hasMotion = n => parts(n.motion).some(a => a?.on === "boardHover");
  const inTree = n => hasMotion(n) || kids(n).some(inTree);
  if (!inTree(root)) return { mode: null, sprites, layers: [], skipped, fallback: [] };
  let bytes = 0;
  const boxes = new Map();
  const rect = n => {
    if (!boxes.has(n)) boxes.set(n, geometry(n));
    return boxes.get(n);
  };
  const samples = new Map();
  const backdropSamples = n => {
    if (samples.has(n)) return samples.get(n);
    const bounds = [];
    if (n.enabled !== false) {
      const blur = parts(n.effect).find(e => e?.type === "background_blur" && e.enabled !== false);
      const reach = blur?.radius * 1.5; // The engine uses three sigma, with sigma = radius / 2.
      if (reach > 0) {
        const geometry = rect(n);
        const box = geometry?.bounds ?? geometry?.box;
        if (positive(box)) bounds.push({ x: box.x - reach, y: box.y - reach, w: box.w + 2 * reach, h: box.h + 2 * reach });
      }
      for (const child of kids(n)) bounds.push(...backdropSamples(child));
    }
    samples.set(n, bounds);
    return bounds;
  };
  const hasComplexPaint = n => dependent(n) || kids(n).some(hasComplexPaint);
  const walk = (n, ancestors, later, parentMask, lifted) => {
    const compiled = hasMotion(n) ? compileMotion(n.motion, n.opacity) : null;
    let promoted = null;
    if (compiled?.tracks.length) {
      const { box, ink, placement = box } = rect(n) ?? {};
      animated.push({ node: n, compiled, box, placement, ink });
      let reason = null, clip = null;
      const scaled = r => Math.ceil(r * scale) + 8;
      const size = positive(ink ?? box) ? scaled((ink ?? box).w) * scaled((ink ?? box).h) * 4 : 0;
      if (!positive(box) || !positive(placement)) reason = "no layout box";
      else if (sprites.length >= MAX_SPRITES || bytes + size > budget) reason = "sprite budget";
      else if (parentMask || hasComplexPaint(n) || ancestors.some(dependent)) reason = "depends on surrounding paint";
      else if (ancestors.some(a => a.rotation || a.flipX || a.flipY || (a.opacity ?? 1) !== 1
        || parts(a.effect).some(e => e?.type === "blur" || e?.type === "layer_blur"))) reason = "ancestor transform, opacity or blur";
      else if (lifted?.animateOpacity) reason = "ancestor animates opacity as a group";
      else if (lifted && ancestors.slice(lifted.depth).some(a => a.clip)) reason = "clip inside an animated subtree";
      else {
        const paint = positive(ink) ? ink : box;
        const envelope = motionEnvelope(compiled, box, paint);
        if (lifted && !contains(lifted.ink, envelope)) reason = "extends past animated ancestor paint";
        else if (![envelope.x, envelope.y, envelope.w, envelope.h].every(Number.isFinite)) reason = "motion bounds exceed the renderer range";
        else if (later.some(sibling => {
          const r = rect(sibling)?.ink;
          return (positive(r) && positive(intersect(r, envelope)))
            || backdropSamples(sibling).some(sample => positive(intersect(sample, envelope)));
        })) reason = "overlaps later paint";
        else for (const a of ancestors) {
          if (!a.clip) continue;
          const r = rect(a)?.box;
          if (!r || !insideRounded(envelope, r, a.cornerRadius)) { reason = "crosses a rounded clip"; break; }
          clip = clip ? intersect(clip, r) : r;
        }
      }
      if (reason) skipped.push({ id: n.id, reason });
      else {
        promoted = {
          node: n, compiled, pivot: box, placement, clip, ink: positive(ink) ? ink : box,
          animateOpacity: compiled.tracks.some(t => t.prop === "opacity"), parent: lifted, depth: ancestors.length,
        };
        sprites.push(promoted);
        bytes += size;
      }
    }
    let children = kids(n);
    if (n.canvasLayout?.stacking === "first" && n.type === "frame" && n.layout !== "none") {
      const absolute = k => k.layoutPosition === "absolute";
      children = children.filter(k => !absolute(k)).reverse().concat(children.filter(absolute));
    }
    let masked = parentMask;
    children.forEach((k, i) => {
      walk(k, [...ancestors, n], [...children.slice(i + 1), ...later], masked, lifted || promoted);
      masked ||= !!k.mask;
    });
  };
  walk(root, [], [], false, null);
  const stuck = new Map();
  for (const { node, compiled, box, placement, ink } of animated) {
    let reason = null;
    if (!positive(box) || !positive(placement)) reason = "no layout box";
    else if (live(node)) reason = "live web content stays in place";
    else {
      const e = motionEnvelope(compiled, box, positive(ink) ? ink : box);
      if (![e.x, e.y, e.w, e.h].every(Number.isFinite)) reason = "motion bounds exceed the renderer range";
    }
    if (reason) stuck.set(node.id, reason);
  }
  const out = [...stuck].map(([id, reason]) => ({ id, reason }));
  const fallback = skipped.filter(s => !stuck.has(s.id));
  if (!fallback.length) return { mode: sprites.length ? "lift" : null, sprites, layers: [], skipped: out, fallback };
  const layers = animated.filter(a => !stuck.has(a.node.id)).map(({ node, compiled, box, placement }) => ({
    node, compiled, placement,
    // The pose is applied in the layer's own space, whose origin is where layout puts it (a group's box can start elsewhere).
    pivot: { x: box.x - placement.x, y: box.y - placement.y, w: box.w, h: box.h },
  }));
  return { mode: layers.length ? "redraw" : null, sprites: [], layers, skipped: out, fallback };
}

/** The board's scene with each layer posed: `poses` maps an id to { matrix: [a..f], opacity? }. */
export function poseScene(n, poses, through) {
  if (!through.has(n.id)) return n;
  const pose = poses.get(n.id);
  const out = { ...n };
  if (pose) {
    out.motionMatrix = pose.matrix;
    if (pose.opacity !== undefined) out.opacity = pose.opacity;
  }
  if (n.children?.length) out.children = n.children.map(k => poseScene(k, poses, through));
  return out;
}

/** Ids of the posed layers and every layer above them, for poseScene. */
export function posePaths(root, ids) {
  const through = new Set();
  const visit = n => {
    let hit = ids.has(n.id);
    for (const k of kids(n)) hit = visit(k) || hit;
    if (hit) through.add(n.id);
    return hit;
  };
  visit(root);
  return through;
}

export function hideMotionRoots(n, ids) {
  if (ids.has(n.id)) return { ...n, opacity: 0 };
  return n.children?.length ? { ...n, children: n.children.map(k => hideMotionRoots(k, ids)) } : n;
}
