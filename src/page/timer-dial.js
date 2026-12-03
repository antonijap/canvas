import { button, el } from "./whiteboard.js";

const STEP = 30_000;
const MAX = 600_000;
const DEFAULT = 300_000;
const PRESETS = [1, 3, 5, 10];
const snap = (ms) => Math.max(STEP, Math.min(MAX, Math.round(ms / STEP) * STEP));
const clock = (ms) => `${Math.floor(ms / 60_000)}:${String(ms / 1000 % 60).padStart(2, "0")}`;

// The timer popover's duration: a large readout that arrow keys step by half a minute, and preset segments that pick
// a duration without starting it. Start (or Return on the readout) hands the duration to `start`.
export function timerDial(start) {
  const face = el("div", "timer-face");
  face.dataset.timerDial = "";
  face.tabIndex = 0;
  face.setAttribute("role", "slider");
  face.setAttribute("aria-label", "Timer duration in seconds");
  face.setAttribute("aria-valuemin", String(STEP / 1000));
  face.setAttribute("aria-valuemax", String(MAX / 1000));

  let ms = DEFAULT, disabled = false;
  const presets = PRESETS.map((minutes) => {
    const value = minutes * 60_000;
    const b = button(`${minutes} minute${minutes === 1 ? "" : "s"}`, "timer-preset", () => {
      if (disabled) return;
      select(value);
      face.focus({ preventScroll: true });
    });
    b.textContent = `${minutes} min`;
    b.dataset.standaloneDuration = value;
    return b;
  });

  function select(value) {
    ms = snap(value);
    face.textContent = clock(ms);
    face.setAttribute("aria-valuenow", String(ms / 1000));
    face.setAttribute("aria-valuetext", face.textContent);
    for (const b of presets) b.setAttribute("aria-pressed", String(Number(b.dataset.standaloneDuration) === ms));
  }

  face.addEventListener("keydown", (e) => {
    if (disabled || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowLeft" || e.key === "ArrowDown") select(ms - STEP);
    else if (e.key === "ArrowRight" || e.key === "ArrowUp") select(ms + STEP);
    else if (e.key === "Home") select(STEP);
    else if (e.key === "End") select(MAX);
    else if (e.key === "Enter" && !e.repeat) start(ms);
    else return;
    e.preventDefault();
    e.stopPropagation();
  });

  return {
    face, presets,
    value: () => ms,
    cancel() {},
    reset(value) { select(Number(value) || DEFAULT); face.focus({ preventScroll: true }); },
    setDisabled(value) {
      disabled = value;
      face.setAttribute("aria-disabled", String(value));
      for (const b of presets) b.disabled = value;
    },
  };
}
