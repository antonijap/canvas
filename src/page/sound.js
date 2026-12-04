// Sound playback for board motion: plays a board's clips (sound-logic.js resolveSounds) in sync with the hover
// motion (motion.js) and the timeline (timeline.js). One owner plays at a time; stop() from that owner, a new
// play() or a scrub silences everything at once, and a file still loading when its playback stopped never starts.
import { resolveSounds } from "./sound-logic.js";

function installSound(host) {
  let ctx = null, owner = null, voices = [], session = 0;
  const buffers = new Map();
  const context = () => {
    if (!ctx) {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) return null;
      ctx = new Context();
    }
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    return ctx;
  };
  // Playback may start without a gesture (a hover): the first click or key in the page unlocks audio.
  const unlock = () => { context(); };
  addEventListener("pointerdown", unlock, { capture: true, once: true });
  addEventListener("keydown", unlock, { capture: true, once: true });

  const urlOf = src => host.api("/api/sounds/stream") + "&src=" + encodeURIComponent(src);
  function load(src) {
    const url = urlOf(src);
    if (!buffers.has(url)) {
      const ac = context();
      if (!ac) return Promise.resolve(null);
      buffers.set(url, fetch(url).then(r => {
        if (!r.ok) throw new Error("Could not load the sound " + src);
        return r.arrayBuffer();
      }).then(bytes => ac.decodeAudioData(bytes)).catch(err => {
        buffers.delete(url);
        console.warn("[canvas] sound:", err.message);
        return null;
      }));
    }
    return buffers.get(url);
  }

  function silence(fade = 0) {
    session++;
    const ac = ctx, list = voices;
    voices = [];
    owner = null;
    for (const v of list) {
      try {
        if (fade > 0 && ac) {
          const t = ac.currentTime;
          v.gain.gain.cancelScheduledValues(t);
          v.gain.gain.setValueAtTime(v.gain.gain.value, t);
          v.gain.gain.linearRampToValueAtTime(0, t + fade);
          v.source.stop(t + fade + 0.01);
        } else v.source.stop();
      } catch { /* already stopped */ }
    }
  }

  function schedule(ac, clip, buffer, from, base) {
    const source = ac.createBufferSource(), gain = ac.createGain();
    source.buffer = buffer;
    source.connect(gain).connect(ac.destination);
    const skip = Math.max(0, from - clip.at); // ms of the clip already passed
    const begin = base + Math.max(0, clip.at - from) / 1000;
    const end = base + (clip.end - from) / 1000;
    const g = gain.gain;
    const level = t => {
      // The clip's gain at its own time t (ms), with fades.
      let v = clip.volume;
      if (clip.fadeIn > 0 && t < clip.fadeIn) v *= t / clip.fadeIn;
      if (clip.fadeOut > 0 && clip.length - t < clip.fadeOut) v *= (clip.length - t) / clip.fadeOut;
      return Math.max(0, v);
    };
    g.setValueAtTime(level(skip), begin);
    if (clip.fadeIn > skip) g.linearRampToValueAtTime(clip.volume, begin + (clip.fadeIn - skip) / 1000);
    if (clip.fadeOut > 0) {
      const fadeAt = Math.max(skip, clip.length - clip.fadeOut);
      g.setValueAtTime(level(fadeAt), begin + (fadeAt - skip) / 1000);
      g.linearRampToValueAtTime(0, end);
    }
    source.start(begin, (clip.from + skip) / 1000, (clip.length - skip) / 1000);
    const voice = { source, gain };
    source.onended = () => { voices = voices.filter(v => v !== voice); };
    voices.push(voice);
  }

  host.sound = {
    /** Clips of a board root (a scene root or the timeline's model root), resolved on the timeline. */
    clips: root => resolveSounds(root),
    preload(clips) { for (const c of clips) load(c.src); },
    /** Play `clips` from timeline time `from` (ms). `who` owns the playback until it stops or another plays. */
    async play(who, clips, from = 0) {
      silence();
      if (!clips.length) return;
      const ac = context();
      if (!ac) return;
      owner = who;
      const mine = session, started = performance.now();
      const loaded = await Promise.all(clips.map(c => c.end > from ? load(c.src) : null));
      if (mine !== session) return;
      // Files that took a moment to load start where the playback is now, not where it was asked.
      const now = from + (performance.now() - started);
      const base = ac.currentTime + 0.01;
      clips.forEach((clip, i) => { if (loaded[i] && clip.end > now) schedule(ac, clip, loaded[i], now, base); });
    },
    /** Silence `who`'s playback (any playback without `who`), fading over `fade` seconds. */
    stop(who, fade = 0) {
      if (who !== undefined && owner !== who) return;
      silence(fade);
    },
    get owner() { return owner; },
    get playing() { return voices.length; },
  };
  document.addEventListener("visibilitychange", () => { if (document.hidden) silence(); });
  for (const event of ["page", "tab"]) host.on(event, () => silence());
  window.__sound = { get voices() { return voices.length; }, get owner() { return owner; } };
}

const host = window.canvasHost;
if (host) installSound(host);
