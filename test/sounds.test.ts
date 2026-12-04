import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSounds } from "../cloud/core/sounds.ts";
import { validateNode } from "../cloud/core/schema.ts";
import { animationStart, clipGain, clipsAt, placeClip, resolveSounds, soundsEnd, tieClip } from "../src/page/sound-logic.js";
import type { SoundClip } from "../src/page/sound-logic.js";
import { mixClips, readWav, writeWav } from "../src/sound-mix.ts";

const board = (sounds: unknown[]) => ({
  id: "b", type: "frame", sounds,
  children: [
    { id: "chip", motion: [{ id: "rise", on: "boardHover", tracks: [{ prop: "translateY", to: -8, delay: 200, duration: 300 }] },
      { id: "fade", on: "boardHover", tracks: [{ prop: "opacity", keys: [{ t: 120, v: 1 }, { t: 400, v: 0 }] }] }] },
    { id: "still" },
  ],
});
const clip = { id: "c", src: "media/pop.mp3", duration: 1000, start: 0 };

test("a clip tied to a layer starts from that layer's animation, the earliest one unless it names one", () => {
  const root = board([]);
  assert.equal(animationStart(root, "chip"), 120);
  assert.equal(animationStart(root, "chip", "rise"), 200);
  assert.equal(animationStart(root, "still"), null);
  const [all, rise, gone, free] = resolveSounds(board([
    { ...clip, id: "all", nodeId: "chip", start: 30 },
    { ...clip, id: "rise", nodeId: "chip", animationId: "rise", start: -50 },
    { ...clip, id: "gone", nodeId: "missing", start: 40 },
    { ...clip, id: "free", start: 500, trimStart: 200, trimEnd: 700, volume: 2 },
  ]));
  assert.deepEqual([all.at, rise.at, gone.at, gone.unanchored], [150, 150, 40, true]);
  assert.deepEqual([free.at, free.from, free.length, free.end, free.volume], [500, 200, 500, 1000, 1]);
  assert.equal(soundsEnd([all, free]), 1150);
  assert.deepEqual(clipsAt([all, free], 600).map(c => c.id), ["all", "free"]);
});

test("a clip's gain follows its volume and fades and is silent outside it", () => {
  const [c] = resolveSounds(board([{ ...clip, start: 100, volume: 0.8, fadeIn: 100, fadeOut: 200 }]));
  assert.equal(clipGain(c, 99), 0);
  assert.equal(clipGain(c, 150), 0.4);
  assert.equal(clipGain(c, 500), 0.8);
  assert.ok(Math.abs(clipGain(c, 1000) - 0.4) < 1e-9);
  assert.equal(clipGain(c, 1100), 0);
});

test("moving and retying a clip keeps its place on the timeline", () => {
  const root = board([]);
  const tied = placeClip(root, { ...clip, nodeId: "chip" } as SoundClip, 400);
  assert.equal(tied.start, 280);
  const freed = tieClip(root, tied, null);
  assert.deepEqual([freed.start, freed.nodeId], [400, undefined]);
  const retied = tieClip(root, freed, "chip", "rise");
  assert.deepEqual([retied.start, retied.nodeId, retied.animationId], [200, "chip", "rise"]);
  assert.equal(placeClip(root, freed, -30).start, 0, "never before 0");
});

test("sounds are a board property with checked clips", () => {
  const errors: string[] = [], warnings: string[] = [];
  checkSounds([{ ...clip, future: 1 }], "board b", errors, warnings);
  assert.deepEqual(errors, []);
  assert.match(warnings[0], /unknown field "future"/);
  const bad: string[] = [];
  checkSounds([{ ...clip, src: "../x.mp3" }, { ...clip, src: "media/a.txt" }, { ...clip, id: "d", start: -5 }, { ...clip, id: "e", volume: 2, animationId: "x" },
    { ...clip, id: "f", trimStart: 300, trimEnd: 200 }], "board b", bad);
  assert.equal(bad.length, 7, bad.join("\n"));
  assert.ok(bad.some(e => /sounds\[1\]: id must be unique/.test(e)));
  assert.deepEqual(validateNode({ id: "b", type: "frame", sounds: [{ ...clip, nodeId: "chip", start: -40 }] } as never, { keys: ["sounds"] }), []);
  assert.match(validateNode({ id: "r", type: "rectangle", sounds: [] } as never, { keys: ["sounds"] })[0], /not a rectangle property/);
});

test("WAV files round-trip and clips mix at their times with gain and fades", () => {
  const rate = 1000;
  const pcm = { rate, channels: [new Float32Array(1000).fill(0.5)] };
  const back = readWav(writeWav(pcm))!;
  assert.equal(back.rate, rate);
  assert.ok(Math.abs(back.channels[0][10] - 0.5) < 1e-4);
  const mix = mixClips([
    { pcm: back, at: 100, from: 0, length: 200, volume: 1, fadeIn: 0, fadeOut: 100 },
    { pcm: back, at: 200, from: 0, length: 100, volume: 0.5, fadeIn: 0, fadeOut: 0 },
  ], 400, rate);
  const left = mix.channels[0], right = mix.channels[1];
  assert.equal(left.length, 400);
  assert.equal(left[50], 0, "silent before the first clip");
  assert.ok(Math.abs(left[150] - 0.5) < 1e-3, "full volume");
  assert.ok(Math.abs(left[250] - (0.25 + 0.25)) < 1e-3, "half faded out, plus the second clip");
  assert.equal(left[350], 0, "silent after both");
  assert.equal(right[150], left[150], "mono plays on both sides");
});
