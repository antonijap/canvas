// What the app does with a board's hover motion, for the agent tools and the timeline: which layers play, how,
// and which stay still and why. The app plans the same way with its own engine's boxes (src/page/motion.js).
import { planMotion, type MotionSkip } from "../page/motion-lift.js";

type Box = { pageX: number; pageY: number; width: number; height: number };

export type MotionReport = {
  /** lift: each layer moves in a sprite. redraw: the board is drawn again each frame. null: nothing plays. */
  playback: "lift" | "redraw" | null;
  /** Layers whose motion does not play in the app, with the reason. */
  skipped: MotionSkip[];
  /** Why the board is drawn again each frame instead of lifting layers (it still plays). */
  redrawBecause: MotionSkip[];
};

export function motionReport(root: { id?: unknown }, boxes: Record<string, Box | undefined>): MotionReport {
  const plan = planMotion(root as { id: string }, n => {
    const r = Object.hasOwn(boxes, String(n.id)) ? boxes[String(n.id)] : undefined;
    if (!r) return undefined;
    const box = { x: r.pageX, y: r.pageY, w: r.width, h: r.height };
    return { box, ink: box };
  });
  return { playback: plan.mode, skipped: plan.skipped, redrawBecause: plan.fallback };
}

/** The tool answer's fields: empty lists are left out, a skip always shows. */
export function motionFields(r: MotionReport): Record<string, unknown> {
  return {
    playback: r.playback ?? "none",
    skipped: r.skipped,
    ...(r.redrawBecause.length ? { redrawBecause: r.redrawBecause } : {}),
  };
}
