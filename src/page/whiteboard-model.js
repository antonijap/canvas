// Shared by the canvas, scene renderer and export. The document keeps the colour and sticker names.
export const STICKY_COLORS = Object.freeze({
  yellow: "#F8DC7B", peach: "#F7BE95", pink: "#F2B2C3", purple: "#CBBBF0",
  blue: "#A9D2F2", green: "#B0E2C5", gray: "#D9D9DE",
});

// Each sticker is drawn in an 84 unit square: `shape` is its closed outline, `line` adds inner lines and `solid` dark fills.
export const STICKERS = Object.freeze({
  agree: { label: "Agree", key: "a", color: "#20864E", fill: "#2DBE58", tilt: -6,
    shape: "M11.5 46.5 21 36.5Q23 34.5 25 36.3L34.5 45.5 58.5 16.5Q60.5 14.2 62.8 16.2L72.5 24.5Q74.5 26.3 72.8 28.5L37.5 69.5Q35.3 72 32.8 69.7L11.7 50Q9.8 48.3 11.5 46.5Z" },
  disagree: { label: "Disagree", key: "d", color: "#C2362B", fill: "#F5264F", tilt: 7,
    shape: "M25.7 13.3 42 29.6 58.3 13.3Q60.5 11.2 62.7 13.3L70.7 21.3Q72.8 23.5 70.7 25.7L54.4 42 70.7 58.3Q72.8 60.5 70.7 62.7L62.7 70.7Q60.5 72.8 58.3 70.7L42 54.4 25.7 70.7Q23.5 72.8 21.3 70.7L13.3 62.7Q11.2 60.5 13.3 58.3L29.6 42 13.3 25.7Q11.2 23.5 13.3 21.3L21.3 13.3Q23.5 11.2 25.7 13.3Z" },
  love: { label: "Love it", key: "l", color: "#C83A62", fill: "#FF6FA5", tilt: -8,
    shape: "M42 72C30 64 10.5 50 10.5 31.5C10.5 20.5 18.5 13 27.5 13C34 13 39 16.5 42 22C45 16.5 50 13 56.5 13C65.5 13 73.5 20.5 73.5 31.5C73.5 50 54 64 42 72Z", line: "M19 31Q19.5 22.5 27 21.5" },
  star: { label: "Star", key: "s", color: "#9A6200", fill: "#FFD91F", tilt: 8,
    shape: "M44.7 11.5 51.8 27.5 69 29.4Q73.5 30 70.2 33.2L57.5 44.8 61 61.8Q61.8 66.2 57.8 64L42 55.3 26.2 64Q22.2 66.2 23 61.8L26.5 44.8 13.8 33.2Q10.5 30 15 29.4L32.2 27.5 39.3 11.5Q42 7.5 44.7 11.5Z", line: "M39 33 36.5 38M45 33 47.5 38" },
  question: { label: "Explain this", key: "e", color: "#4C75C6", fill: "#2E9BFF", tilt: -7,
    shape: "M20 29A22 22 0 1 1 55.5 46.2Q49.5 50.5 49.5 54.5Q49.5 57.5 46.5 57.5H37.5Q34.5 57.5 34.5 54.5C34.5 43 48.5 40 48.5 29A6.5 6.5 0 0 0 35.5 29Q35.5 32.5 32 32.5H23.5Q20 32.5 20 29ZM50 69A8 8 0 1 1 34 69A8 8 0 1 1 50 69Z" },
  idea: { label: "Idea", key: "i", color: "#7954CB", fill: "#FFE14A", tilt: 6,
    shape: "M31 54C31 46 18.5 43 18.5 29.5A23.5 23.5 0 0 1 65.5 29.5C65.5 43 53 46 53 54V65Q53 74 42 74Q31 74 31 65Z", line: "M31 55H53M31 64H53M36 54V38L42 43 48 38V54" },
  flag: { label: "Flag", key: "f", color: "#BA5422", fill: "#FF8A2B", tilt: 5,
    shape: "M16 15.5A5 5 0 0 1 26 14.5C40 7 50 23 67.5 14.5Q70.5 13.2 70.5 16.5V45.5Q70.5 48 68 49.3C50 57.5 40 42 26 49.5V71A5 5 0 0 1 16 71Z", line: "M26 14.5V49.5" },
  "plus-one": { label: "Plus one", key: "8", color: "#197D91", fill: "#1CC8C8", tilt: -6,
    shape: "M19.5 27.5H29.5V37.5H39.5V47.5H29.5V57.5H19.5V47.5H9.5V37.5H19.5ZM48 24.5 60 15.5Q62 14 64.5 14H68Q71 14 71 17V67Q71 70 68 70H60Q57 70 57 67V34L52.5 37Q50 38.5 48.5 36L46.5 28.5Q45.8 26 48 24.5Z" },
  rocket: { label: "Rocket", key: "r", color: "#626D84", fill: "#C99BFF", tilt: 32,
    shape: "M42 7C54 16 58.5 28 57 42L67 52.5Q69 54.5 69 57V63.5Q69 66.5 66 65L54 59.5H50L42 76 34 59.5H30L18 65Q15 66.5 15 63.5V57Q15 54.5 17 52.5L27 42C25.5 28 30 16 42 7Z", line: "M27 42Q27.5 52 30 59.5H54Q56.5 52 57 42M49 32A7 7 0 1 1 35 32A7 7 0 1 1 49 32Z", solid: "M37 59.5H47L42 69Z" },
});

// The tray offers these three; files keep and draw every kind above.
export const TRAY_STICKERS = Object.freeze(["agree", "disagree", "question"]);

export const WHITEBOARD_PAINT = Object.freeze({
  ink: "#18181B", authorInk: "#40384A", avatar: "#6554C0", white: "#FFFFFF", shadow: "#00000033", "vote-done": STICKERS.agree.color,
});
export const STICKY_SIZE = 184;
export const STICKY_PADDING = 16;
export const STICKER_SIZE = 42;
export const STICKY_GAP = 16;
export const isStickyColor = (key) => typeof key === "string" && Object.hasOwn(STICKY_COLORS, key);
export const isStickerKind = (key) => typeof key === "string" && Object.hasOwn(STICKERS, key);
export const isTextLayer = (type) => type === "text" || type === "sticky";
export const stickyTextId = (id) => id + "/:sticky-text";
const stickyPart = /\/:sticky-(?:text|author(?:-avatar|-initial|-name)?)$/;
export const stickyOwner = (id) => typeof id === "string" ? id.replace(stickyPart, "") : id;

export function whiteboardPerson(value) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    typeof value.name === "string" && value.name.trim() && value.name.length <= 60 && !/[\x00-\x1f\x7f]/.test(value.name) &&
    typeof value.id === "string" && /^[a-z0-9_-]{1,128}$/i.test(value.id) ? { name: value.name, id: value.id } : null;
}

export function stickerAnchor(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { layer, x, y } = value;
  return typeof layer === "string" && layer.length > 0 && layer.length <= 1024 &&
     Number.isFinite(x) && x >= 0 && x <= 1 && Number.isFinite(y) && y >= 0 && y <= 1 ? { layer, x, y } : null;
}

export function stickerData(node) {
  if (node?.type !== "sticker" || node.enabled === false || !isStickerKind(node.kind) || typeof node.id !== "string") return null;
  const on = stickerAnchor(node.on);
  if (!on || on.layer === node.id) return null;
  return { id: node.id, kind: node.kind, on, by: whiteboardPerson(node.by), locked: node.locked === true,
    x: Number.isFinite(node.x) ? node.x : 0, y: Number.isFinite(node.y) ? node.y : 0 };
}

const STICKER_INK = "#35093F";
// Ink specks that thicken toward the lower right, the same on every sticker. A fixed seed keeps exports identical.
const STICKER_GRAIN = (() => {
  let seed = 7, out = "";
  const next = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let i = 0; i < 2600; i++) {
    const x = 8 + next() * 68, y = 8 + next() * 68, depth = (x * 0.55 + y * 0.45 - 40) / 32;
    if (next() < depth ** 1.6 && depth > 0) out += `M${x.toFixed(1)} ${y.toFixed(1)}h0`;
  }
  return out;
})();

/**
 * A sticker as one SVG: a die-cut edge in the sticker's colour, a dark outline and grain shading. The canvas, shares and
 * exports all draw this. `uid` names this copy's clip path: each copy on a page needs its own, as one in a hidden copy may not paint.
 */
export function stickerArt(kind, size = STICKER_SIZE, uid = "art") {
  const key = isStickerKind(kind) ? kind : "agree", { fill, tilt, shape, line, solid } = STICKERS[key];
  const id = "st-" + String(uid).replace(/[^\w-]/g, "_") + "-" + key;
  const edge = `d="${shape}" stroke-width="13"`;
  return `<svg xmlns="http://www.w3.org/2000/svg" aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 84 84" overflow="visible" data-kind="${key}" fill="none" stroke-linecap="round" stroke-linejoin="round">`
    + `<defs><clipPath id="${id}"><path d="${shape}"/></clipPath></defs>`
    + `<g transform="translate(0 2.4)" opacity="0.2"><path transform="rotate(${tilt} 42 42)" ${edge} fill="#000000" stroke="#000000"/></g>`
    + `<g transform="rotate(${tilt} 42 42)"><path ${edge} fill="${fill}" stroke="${fill}"/>`
    + `<path d="${STICKER_GRAIN}" clip-path="url(#${id})" stroke="${STICKER_INK}" stroke-width="0.9"/>`
    + (solid ? `<path d="${solid}" fill="${STICKER_INK}"/>` : "")
    + `<path d="${shape}${line ?? ""}" stroke="${STICKER_INK}" stroke-width="3"/></g></svg>`;
}

export function stickyText(node) {
  const text = { type: "text", id: stickyTextId(node.id), content: node.content ?? "", width: "fill_container",
    textGrowth: "fixed-width", fontFamily: node.fontFamily ?? "system-ui", fontSize: node.fontSize ?? 15,
    fontWeight: node.fontWeight ?? "500", fill: node.fill ?? WHITEBOARD_PAINT.ink };
  for (const key of ["contentVar", "spans", "lineHeight", "fontStyle", "letterSpacing", "underline", "strikethrough",
    "textAlign", "lists", "paragraphSpacing", "paragraphIndent", "listSpacing", "hangingList", "hangingPunctuation", "letterCase", "href"]) {
    if (node[key] !== undefined) text[key] = node[key];
  }
  return text;
}

function stickyAuthor(node) {
  const person = node.showAuthor !== false && whiteboardPerson(node.author);
  if (!person) return null;
  const id = node.id + "/:sticky-author";
  const label = { type: "text", fontFamily: "system-ui", fontSize: 11, fontWeight: "500", fill: WHITEBOARD_PAINT.authorInk };
  return { type: "frame", id, layout: "horizontal", alignItems: "center", gap: 6, width: "fill_container", height: 16, clip: true,
    children: [
      { type: "frame", id: id + "-avatar", width: 16, height: 16, cornerRadius: 8, fill: WHITEBOARD_PAINT.avatar,
        layout: "none", children: [{ ...label, id: id + "-initial", content: Array.from(person.name.trim())[0].toUpperCase(),
          width: 16, height: 16, textAlign: "center", textAlignVertical: "middle", textGrowth: "fixed-width-height", fill: WHITEBOARD_PAINT.white }] },
      { ...label, id: id + "-name", content: person.name },
    ] };
}

/** The stored layer is a text-editable leaf. Only the renderer sees the frame and its children. */
export function stickyFrame(node) {
  const { content, spans, author, showAuthor, autoHeight, ...frame } = node;
  const width = node.width ?? STICKY_SIZE;
  const height = node.height ?? (typeof width === "number" ? width : STICKY_SIZE);
  const by = stickyAuthor(node);
  const paddingX = typeof width === "number" ? Math.max(2, Math.min(STICKY_PADDING, (width - 1) / 2)) : STICKY_PADDING;
  return { ...frame, type: "frame", width, height: autoHeight === false ? height : "fit_content",
    ...(autoHeight === false ? {} : { canvasLayout: { minHeight: typeof height === "number" ? height : STICKY_SIZE } }),
    layout: "vertical", padding: [STICKY_PADDING, paddingX], gap: 10, justifyContent: "space_between",
    cornerRadius: 6, fill: STICKY_COLORS[isStickyColor(node.color) ? node.color : "yellow"],
    effect: { type: "shadow", offset: { x: 0, y: 4 }, blur: 12, color: WHITEBOARD_PAINT.shadow },
    clip: autoHeight === false, children: [stickyText(node), ...(by ? [by] : [])] };
}

/** Leaves without whiteboard content keep their identity, so ordinary scenes do not need to be re-encoded. */
export function whiteboardScene(node) {
  if (node.type === "sticky") return stickyFrame(node);
  if (node.type === "sticker") return { type: "rectangle", id: node.id, width: 0, height: 0, layoutPosition: "absolute", locked: true, opacity: 0 };
  if (!node.children?.length) return node;
  const children = node.children.map(whiteboardScene);
  return children.some((child, i) => child !== node.children[i]) ? { ...node, children } : node;
}
