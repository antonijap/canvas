export type SoundClip = {
  id: string; src: string; name?: string; hash?: string; duration?: number; start: number;
  trimStart?: number; trimEnd?: number; volume?: number; fadeIn?: number; fadeOut?: number; nodeId?: string; animationId?: string;
};
export type ResolvedSound = {
  id: string; src: string; name: string; at: number; from: number; length: number; end: number; volume: number;
  fadeIn: number; fadeOut: number; nodeId?: string; animationId?: string; unanchored?: boolean;
};
export const SOUND_TYPES: Record<string, string>;
export const MAX_SOUNDS: number;
export const MAX_SOUND_MS: number;
export function animationStart(root: unknown, nodeId: string, animationId?: string): number | null;
export function resolveSounds(root: unknown): ResolvedSound[];
export function soundsEnd(clips: ResolvedSound[]): number;
export function clipGain(clip: ResolvedSound, t: number): number;
export function clipsAt(clips: ResolvedSound[], t: number): ResolvedSound[];
export function editClip<T extends object>(clip: T, changes: Record<string, unknown>): T;
export function clipAnchor(root: unknown, clip: Partial<SoundClip>): number;
export function placeClip<T extends Partial<SoundClip>>(root: unknown, clip: T, at: number): T & { start: number };
export function tieClip<T extends Partial<SoundClip>>(root: unknown, clip: T, nodeId?: string | null, animationId?: string | null): T & { start: number };
