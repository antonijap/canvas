import type { CompiledMotion } from "./motion-logic.js";
export type MotionRect = { x: number; y: number; w: number; h: number };
export const MAX_SPRITES: number;
type MotionSprite<T> = { node: T; compiled: CompiledMotion; pivot: MotionRect; placement: MotionRect; clip: MotionRect | null; animateOpacity: boolean; parent: MotionSprite<T> | null };
export type MotionSkip = { id: string; reason: string };
export type MotionLayer<T> = { node: T; compiled: CompiledMotion; pivot: MotionRect; placement: MotionRect };
export function planMotion<T>(root: T, geometry: (n: T) => { box: MotionRect; bounds?: MotionRect | null; ink?: MotionRect | null; placement?: MotionRect } | undefined, limits?: { scale?: number; budget?: number }): {
  mode: "lift" | "redraw" | null;
  sprites: MotionSprite<T>[];
  layers: MotionLayer<T>[];
  skipped: MotionSkip[];
  fallback: MotionSkip[];
};
export function poseScene<T>(root: T, poses: Map<string, { matrix: number[]; opacity?: number }>, through: Set<string>): T;
export function posePaths<T>(root: T, ids: Set<string>): Set<string>;
