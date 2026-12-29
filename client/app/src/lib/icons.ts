/**
 * icons.ts — the app's custom icon set (replaces interface emoji).
 *
 * Every icon is drawn once on a 24-unit grid as a list of SVG shapes, in the
 * same 2px rounded stroke as the app's other icons, and coloured like a
 * sticker: a dark outline (a deep shade of the first colour) around bright
 * fills from one shared palette. Render with <Icon name="…"> or
 * <IconTile name="…">; both draw real SVG elements (no {@html}).
 *
 * Shape classes (styled in components/Icon.svelte):
 *   f / g / h / i  fill with colour 1 / 2 / 3 / 4
 *   w              white fill
 *   s              solid fill in the deep outline colour (pips, pupils)
 *   s0             no stroke
 *   dk             stroke always in the deep outline colour (marks drawn on
 *                  top of a fill, which must stay dark in both themes)
 *   x              white stroke (highlights on a fill)
 *   k / k2         stroke in colour 1 / 2 (stroke-only figures, waves)
 *   fat            thicker stroke
 *   thin           thinner stroke (fine rings inside a small shape)
 *   t              text (letters and medal numbers)
 *
 * Game marks are named `mark-<game slug>` and map to games in gameMarks.ts.
 */

/** The shared sticker palette. */
export const ICON_PALETTE = {
  sun: "#ffc94a",
  tangerine: "#ff9f43",
  coral: "#ff6b6b",
  bubblegum: "#ff7ad9",
  lilac: "#a78bfa",
  blue: "#5b8cff",
  sky: "#5ad1ff",
  teal: "#2dd4bf",
  lime: "#5ee07e",
  peach: "#ffcf9f",
  cream: "#fff1d6",
  white: "#ffffff",
} as const;

const K = ICON_PALETTE;
/** Outline for icons whose main fill is white or near white. */
const INK = "#2a1f45";

/** One SVG shape of an icon, on the 24-unit grid. `c` holds its classes. */
export type IconPart =
  | { kind: "path"; d: string; c: string }
  | { kind: "circle"; cx: number; cy: number; r: number; c: string }
  | { kind: "rect"; x: number; y: number; w: number; h: number; rx: number; c: string }
  | { kind: "text"; x: number; y: number; text: string; c: string };

export interface IconDef {
  /** Shapes drawn in order inside a 0 0 24 24 viewBox. */
  parts: readonly IconPart[];
  /** Fill colours 1–4 (`f`, `g`, `h`, `i`); later ones default to earlier ones. */
  colors: readonly string[];
  /** Deep outline colour; defaults to a dark mix of colour 1. */
  outline?: string;
  /** Colour of the soft tile behind the icon; defaults to colour 1. */
  tile?: string;
}

// ── Drawing helpers ──────────────────────────────────────────────────────────
const P = (d: string, c = ""): IconPart => ({ kind: "path", d, c });
const C = (cx: number, cy: number, r: number, c = ""): IconPart => ({ kind: "circle", cx, cy, r, c });
const R = (x: number, y: number, w: number, h: number, rx: number, c = ""): IconPart => ({ kind: "rect", x, y, w, h, rx, c });
const T = (x: number, y: number, text: string): IconPart => ({ kind: "text", x, y, text, c: "t" });

/** A star (or burst) path: `points` tips between radius `outer` and `inner`. */
function star(cx: number, cy: number, outer: number, inner: number, points = 5): string {
  let d = "";
  for (let i = 0; i < points * 2; i++) {
    const a = ((-90 + (i * 180) / points) * Math.PI) / 180;
    const r = i % 2 ? inner : outer;
    d += `${i ? "L" : "M"}${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`;
  }
  return `${d}Z`;
}

const medal = (n: number) =>
  [P("M7 2.5h3.6l2.6 7H9.6z", "g"), P("M17 2.5h-3.6l-1.3 3.5 1.9 3.5z", "h"), C(12, 15, 6, "f"), C(12, 15, 3.7, "dk thin"), T(12, 17.6, String(n))];
const finger = [P("M10.5 21v-8.6a1.6 1.6 0 0 1 3.2 0v4.3h2.6a2.2 2.2 0 0 1 2.2 2.4l-.2 1.9z", "f")];
const ripples = [P("M7.6 9a4.4 4.4 0 0 1 8.8 0M4.8 9a7.2 7.2 0 0 1 14.4 0", "k2")];
const flameBody =
  [P("M12 21.5c-3.9 0-6.5-2.6-6.5-6.2 0-3.4 2.4-5.4 3.8-8 .4 2 1.4 3 2.6 3.6.1-3.3 1.1-5.9 3.5-8.4.2 3.6 3.1 6.1 3.1 11.6 0 4.6-2.6 7.4-6.5 7.4z", "f"), P("M12 21.5c-1.6 0-2.7-1.1-2.7-2.7 0-1.8 1.4-2.6 2.2-4 .9 1.3 3.2 2.3 3.2 4.3 0 1.4-1.1 2.4-2.7 2.4z", "g")];
const gridBody = [R(3.5, 3.5, 7.5, 7.5, 2, "f"), R(13, 3.5, 7.5, 7.5, 2, "g"), R(3.5, 13, 7.5, 7.5, 2, "h"), R(13, 13, 7.5, 7.5, 2, "i")];
const posterBody = [R(4.5, 2.5, 15, 19, 1.5, "f"), C(12, 10, 3.3, "g"), P("M8.5 16.5h7M10 19h4", "dk")];
const towerBody =
  [P("M8.6 5.6a4.8 4.8 0 0 0 0 6.8M15.4 5.6a4.8 4.8 0 0 1 0 6.8M5.8 2.8a8.8 8.8 0 0 0 0 12.4M18.2 2.8a8.8 8.8 0 0 1 0 12.4", "k fat"), P("M12 11.5l-3.5 10M12 11.5l3.5 10M9.6 18.3h4.8"), C(12, 9, 2.2, "g")];

/** Keeps the literal keys of the table so `IconName` is a precise union. */
const defineIcons = <T extends Record<string, IconDef>>(icons: T) => icons;

const ICONS = defineIcons({
  // ── Room setup and lobby ──────────────────────────────────────────────────
  home: {
    parts: [P("M5 10.2V19a1.5 1.5 0 0 0 1.5 1.5h11A1.5 1.5 0 0 0 19 19v-8.8", "f"), P("M2.5 11.5 12 3.5l9.5 8z", "g"), R(10, 14.5, 4, 6, 1, "g")],
    colors: [K.sun, K.coral],
  },
  globe: {
    parts: [C(12, 12, 9, "f"), P("M6 6.6c2-.9 4.6-.6 5 1.2.3 1.5-1.4 2-1.6 3.4-.2 1.6-1.9 2.2-3.1 1.4-1-.7-1.6-1.8-2.6-1.9A9 9 0 0 1 6 6.6z", "g"), P("M14.2 12.3c1.6-1 4.3-.6 5.6.6a9 9 0 0 1-4.6 7.5c-.9-.8-.7-2.2-1.3-3.2-.7-1.2-1.1-3.9.3-4.9z", "g"), C(16.3, 6.8, 1.3, "g")],
    colors: [K.sky, K.lime],
  },
  sofa: {
    parts: [R(5, 5.5, 14, 7.5, 3, "g"), P("M3 13.5a2 2 0 0 1 4 0v1h10v-1a2 2 0 0 1 4 0V18H3z", "f"), P("M5 18v2.5M19 18v2.5")],
    colors: [K.bubblegum, K.lilac],
  },
  walk: {
    parts: [P("M12.8 8.3 11 13.5l-2.7 3.8-.8 3.7M11 13.5l3 3 .6 4M12.6 9.3 9.6 11.6M12.6 9.3l2.6 2.9", "k fat"), C(13.5, 4.5, 2.3, "g")],
    colors: [K.teal, K.tangerine],
  },
  run: {
    parts: [P("M14.2 8.2 11.6 13l3.4 2.6-1.1 5M11.6 13 9.2 16.8l-4 .8M14.2 8.4l-3.6 1.2-2 2.6M14.2 8.4l2.6 2.6 2.7-.8", "k fat"), P("M2.5 7.5H6M1.5 11.5H5", "k"), C(15.5, 4.3, 2.3, "g")],
    colors: [K.coral, K.sun],
  },
  tv: {
    parts: [R(2.5, 4, 19, 13, 2.5, "f"), P("M10.4 8.3v5.4l4.4-2.7z", "g"), P("M8 20.5h8M12 17v3.5")],
    colors: [K.sky, K.sun],
  },
  phone: {
    parts: [R(6.5, 2.5, 11, 19, 2.5, "f"), R(8.7, 5, 6.6, 11.5, 1, "g"), P("M10.5 18.9h3", "dk")],
    colors: [K.lilac, K.sky],
  },
  games: {
    parts: [R(7.5, 3, 13.5, 14, 2.5, "g"), R(3, 7, 13.5, 14, 2.5, "f"), P("M8 11.2v5.6l4.6-2.8z", "s")],
    colors: [K.sun, K.bubblegum],
  },
  crown: {
    parts: [P("M3.5 8 7.5 12 12 5l4.5 7 4-4-1.6 10H5.1z", "f"), C(12, 14.3, 1.5, "h"), C(3.5, 7.8, 1.5, "g"), C(12, 4.6, 1.5, "g"), C(20.5, 7.8, 1.5, "g"), P("M5 21h14")],
    colors: [K.sun, K.coral, K.sky],
  },
  mic: {
    parts: [R(9, 2.5, 6, 11.5, 3, "f"), P("M9.4 6.5h5.2M9.4 9.5h5.2", "x"), P("M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7")],
    colors: [K.bubblegum],
  },
  motion: {
    parts: [R(8, 3.5, 8, 17, 2, "f"), P("M10.8 17.5h2.4", "dk"), P("M4.5 9v6M19.5 9v6M1.8 10.5v3M22.2 10.5v3", "k2")],
    colors: [K.sky, K.tangerine],
  },
  dice: {
    parts: [R(3.5, 3.5, 17, 17, 4, "f"), ...[[8.5, 8.5], [15.5, 8.5], [12, 12], [8.5, 15.5], [15.5, 15.5]].map(([x, y]) => C(x, y, 1.5, "g s0"))],
    colors: [K.white, K.coral],
    outline: INK,
    tile: K.coral,
  },
  check: { parts: [C(12, 12, 9.5, "f"), P("M7.5 12.3l3 3 6-6.3", "fat dk")], colors: [K.lime] },
  close: { parts: [C(12, 12, 9.5, "f"), P("M8.8 8.8l6.4 6.4M15.2 8.8l-6.4 6.4", "fat dk")], colors: [K.coral] },
  music: {
    parts: [P("M9 5.5l11-2v3.4l-11 2z", "h"), P("M9 18V5.5M20 3.5V16"), C(6.5, 18, 2.6, "f"), C(17.5, 16, 2.6, "g")],
    colors: [K.sky, K.bubblegum, K.lilac],
  },

  // ── Results ───────────────────────────────────────────────────────────────
  trophy: {
    parts: [P("M7 5.5H4.2v1.2A3.3 3.3 0 0 0 7.4 10M17 5.5h2.8v1.2a3.3 3.3 0 0 1-3.2 3.3M12 14v3.5"), P("M7 3.5h10V9a5 5 0 0 1-10 0z", "f"), P(star(12, 8.3, 2.8, 1.2), "w"), R(7.5, 17.5, 9, 3.5, 1, "g")],
    colors: [K.sun, K.lilac],
  },
  tie: {
    parts: [P("M2.5 21v-5.5h6v-4h7v4h6V21z", "f"), P("M8.5 15.5v5.5M15.5 15.5v5.5", "dk"), P(star(9.3, 6, 3.3, 1.45), "g"), P(star(14.7, 6, 3.3, 1.45), "g")],
    colors: [K.lilac, K.sun],
  },
  party: {
    parts: [P("M3.5 20.5 8 9l7 7z", "f"), P("M5.3 15.9l2.8 2.8M6.7 12.2l5.1 5.1", "x"), P("M13 9.5c.8-2.2 2.8-3 4.8-2M14 3v2.2M19.6 4.4 18 6M21 10.5h-2.2", "k2"), C(17.6, 13.6, 1.2, "h"), C(10.6, 4.4, 1.1, "h")],
    colors: [K.bubblegum, K.tangerine, K.sky],
  },
  "medal-1": { parts: [...medal(1)], colors: ["#ffd23f", K.blue, K.coral], outline: "#9a6200", tile: K.sun },
  "medal-2": { parts: [...medal(2)], colors: ["#e5e7eb", K.blue, K.coral], outline: "#5b6472", tile: "#b8c0cc" },
  "medal-3": { parts: [...medal(3)], colors: ["#ffab6b", K.blue, K.coral], outline: "#94400f", tile: K.tangerine },
  star: { parts: [P(star(12, 12.5, 9.5, 4.2), "f")], colors: [K.sun] },
  revolver: {
    parts: [
      P("M5.6 12.6h4.3l-1.7 7.6a1.1 1.1 0 0 1-1.07.86H4.7a.9.9 0 0 1-.87-1.12z", "g"),
      P("M4.6 8.4 6.2 6.6h7.3v6.2H5.4z", "f"),
      P("M8.3 12.8v1.7a1.7 1.7 0 0 0 3.4 0v-1.7"),
      R(13.3, 7.3, 7.6, 2.6, 0.8, "f"),
      P("M19.6 7.3v-1.1", "fat"),
      R(8.8, 5.8, 5.4, 7, 1.6, "h"),
      P("M10.6 6.3v6M12.4 6.3v6", "dk thin"),
      P("M5.2 6.8 3.9 5", "fat"),
    ],
    colors: ["#cbd5e1", "#8b5a2b", "#94a3b8"],
    outline: INK,
    tile: K.tangerine,
  },

  // ── Instruction-slide actions ─────────────────────────────────────────────
  vote: {
    parts: [P("M8.5 11V3.5h7V11", "w"), P("M10.3 7.3l1.2 1.2 2.3-2.5", "dk"), R(3.5, 11, 17, 9.5, 2, "f"), P("M7 14.5h10", "dk")],
    colors: [K.blue],
  },
  speaker: {
    parts: [P("M4 9.5h3.5L12 5.5v13l-4.5-4H4z", "f"), P("M15.5 9.5a3.5 3.5 0 0 1 0 5M18 7a7 7 0 0 1 0 10", "k2")],
    colors: [K.lilac, K.bubblegum],
  },
  "speaker-off": {
    parts: [P("M4 9.5h3.5L12 5.5v13l-4.5-4H4z", "f"), P("M15.5 9.5l5 5M20.5 9.5l-5 5", "k2 fat")],
    colors: [K.lilac, K.coral],
  },
  lock: {
    // padlock: shackle, body, keyhole
    parts: [P("M7.5 10.5V7.8a4.5 4.5 0 0 1 9 0v2.7", "fat"), R(4.5, 10.5, 15, 11, 2.5, "f"), C(12, 15.2, 1.7, "s"), P("M12 16.2v2.4", "dk fat")],
    colors: [K.sun],
  },
  // ── Audio Overlay categories ─────────────────────────────────────────────
  villain: {
    parts: [P("M5.6 7.8 4.6 2.6l4.6 2.9zM18.4 7.8l1-5.2-4.6 2.9z", "g"), C(12, 13, 8.5, "f"), P("M7.2 10.4l3 1.3M16.8 10.4l-3 1.3", "dk fat"), C(9.4, 13.2, 1.1, "s"), C(14.6, 13.2, 1.1, "s"), P("M7.8 16.2q4.2 3.6 8.4 0z", "w"), P("M10.2 16.9v1.2M12 17.3v1.4M13.8 16.9v1.2", "dk")],
    colors: [K.lilac, K.coral],
  },
  paw: {
    parts: [P("M12 11.5c-3.2 0-6 3.4-6 6.2 0 1.9 1.4 2.8 3 2.8 1.2 0 2-.6 3-.6s1.8.6 3 .6c1.6 0 3-.9 3-2.8 0-2.8-2.8-6.2-6-6.2z", "f"), C(5.2, 10.4, 2, "g"), C(9, 6.2, 2.1, "g"), C(15, 6.2, 2.1, "g"), C(18.8, 10.4, 2, "g")],
    colors: [K.tangerine, K.peach],
  },
  car: {
    parts: [P("M1.5 9.5h3M1 13h2.5", "k2"), P("M5 16.5v-3.2l2.3-4.1a2 2 0 0 1 1.8-1.2h5.5a2 2 0 0 1 1.6.8l2.6 3.4 2.2.6a1.5 1.5 0 0 1 1.1 1.4v2.3z", "f"), P("M9.2 11.6l1.3-2.5h3.5l1.9 2.5z", "w"), C(8.6, 17, 2.2, "s"), C(17.4, 17, 2.2, "s"), C(8.6, 17, 0.8, "w"), C(17.4, 17, 0.8, "w")],
    colors: [K.coral, K.sky],
  },
  megaphone: {
    parts: [P("M3.5 10h3l8.5-4.5v13L6.5 14h-3z", "f"), R(5.4, 14, 2.6, 4.5, 1, "g"), P("M18 9a4 4 0 0 1 0 6M20.5 6.8a7.2 7.2 0 0 1 0 10.4", "k2")],
    colors: [K.sun, K.coral],
  },
  "ear-off": {
    parts: [P("M7 9.5a5 5 0 0 1 10 0c0 3-2.6 3.8-3.2 6.2-.4 1.8-1.5 3.3-3.4 3.3-1.6 0-2.7-1-3-2.3", "f"), P("M10 10a2 2 0 0 1 4 .2c0 1.3-1.3 1.6-1.6 2.6", "dk"), P("M4 4l16 16", "k2 fat")],
    colors: [K.peach, K.coral],
  },
  swap: {
    parts: [P("M4 8.5h14M14.5 5 18 8.5 14.5 12", "k fat"), P("M20 15.5H6M9.5 12 6 15.5 9.5 19", "k2 fat")],
    colors: [K.tangerine, K.blue],
  },
  refresh: {
    parts: [P("M20 11a8 8 0 0 0-14.3-4.9L3.5 8.5M3.5 4v4.5H8", "k fat"), P("M4 13a8 8 0 0 0 14.3 4.9l2.2-2.4M20.5 20v-4.5H16", "k2 fat")],
    colors: [K.teal, K.lilac],
  },
  target: { parts: [C(12, 12, 9, "f"), C(12, 12, 5.6, "w"), C(12, 12, 2.3, "f")], colors: [K.coral] },
  dpad: { parts: [P("M9.5 3.5h5v6h6v5h-6v6h-5v-6h-6v-5h6z", "f"), C(12, 12, 1.6, "w s0")], colors: [K.lilac] },
  tap: { parts: [...finger, ...ripples], colors: [K.peach, K.tangerine], tile: K.tangerine },
  swipe: { parts: [...finger, P("M4 6.5h13M14 3.5l3 3-3 3", "k2 fat")], colors: [K.peach, K.blue], tile: K.blue },
  pass: {
    parts: [R(3, 5, 8, 14, 2, "f"), R(4.7, 7.3, 4.6, 8, 0.8, "w"), P("M14 12h7M18 9l3 3-3 3", "k2 fat")],
    colors: [K.lilac, K.tangerine],
  },
  timer: {
    parts: [C(12, 13.5, 7.5, "f"), P("M12 13.5V6a7.5 7.5 0 0 1 7.1 5.1z", "g"), P("M12 13.5 9.5 11", "dk fat"), P("M10 2.5h4M12 2.5V6M18.4 6.4l1.4-1.4")],
    colors: [K.white, K.coral],
    outline: INK,
    tile: K.coral,
  },
  flag: {
    parts: [P("M5 4h12.5l-2.2 4.2 2.2 4.3H5z", "f"), R(5, 4, 3.6, 4.2, 0, "s"), R(8.6, 8.2, 3.6, 4.3, 0, "s"), R(12.2, 4, 3.1, 4.2, 0, "s"), P("M5 4h12.5l-2.2 4.2 2.2 4.3H5z"), P("M5 21.5V3.5")],
    colors: [K.white],
    outline: INK,
    tile: K.teal,
  },
  strike: { parts: [C(12, 12, 9, "f"), P("M8.8 8.8l6.4 6.4M15.2 8.8l-6.4 6.4", "fat dk")], colors: [K.coral] },
  boom: { parts: [P(star(12, 12, 10, 5.6, 8), "f"), P(star(12, 12, 5.4, 2.9, 8), "g")], colors: [K.sun, K.coral] },
  pencil: {
    parts: [P("M15 4.5 19.5 9 9 19.5H4.5V15z", "f"), P("M4.5 15 9 19.5H4.5z", "g"), P("M15 4.5l1.3-1.3a1.5 1.5 0 0 1 2.1 0l2.4 2.4a1.5 1.5 0 0 1 0 2.1L19.5 9z", "h")],
    colors: [K.sun, K.peach, K.bubblegum],
  },
  chat: {
    parts: [P("M4 5h16a1 1 0 0 1 1 1v9.5a1 1 0 0 1-1 1h-9.5L6 20.5v-4H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z", "f"), P("M7.5 9.5h9M7.5 12.5h6", "dk")],
    colors: [K.sky],
  },
  search: {
    parts: [P("M15.3 15.3l5.2 5.2", "fat"), C(10.5, 10.5, 6.5, "f"), P("M7.4 9.6a3.3 3.3 0 0 1 2.4-2.4", "x")],
    colors: ["#d9f4ff"],
    tile: K.sky,
  },
  eye: {
    parts: [P("M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z", "w"), C(12, 12, 3.4, "f"), C(12, 12, 1.4, "s")],
    colors: [K.blue],
  },
  torch: {
    parts: [P("M18 9.5l3.5-2M18.5 12.5h3.5M18 15.5l3.5 2", "k2 fat"), R(2.5, 10, 9, 5, 1.5, "f"), P("M11.5 9 15.5 7v11l-4-2z", "h")],
    colors: [K.lilac, K.sun, "#ddd3ff"],
  },
  coin: {
    parts: [C(12, 12, 9, "f"), C(12, 12, 6.6, "dk"), P("M14.4 9.6c-.4-.8-1.3-1.3-2.4-1.3-1.4 0-2.4.7-2.4 1.8s1 1.5 2.4 1.8 2.4.8 2.4 1.9-1 1.8-2.4 1.8c-1.1 0-2-.5-2.4-1.3M12 7v1.3M12 15.7V17", "dk")],
    colors: [K.sun],
  },
  "price-down": { parts: [P("M3.5 6.5l6 6 4-4 7 7M20.5 11v4.5H16", "k fat")], colors: [K.coral] },
  chart: { parts: [R(3.5, 12, 4.5, 8.5, 1, "f"), R(9.75, 4, 4.5, 16.5, 1, "g"), R(16, 8.5, 4.5, 12, 1, "h")], colors: [K.sky, K.lilac, K.bubblegum] },
  film: {
    parts: [R(3, 4, 18, 16, 2, "f"), R(7.5, 4, 9, 16, 0, "w"), P("M7.5 4v16M16.5 4v16M5.25 7v.01M5.25 10.5v.01M5.25 14v.01M5.25 17.5v.01M18.75 7v.01M18.75 10.5v.01M18.75 14v.01M18.75 17.5v.01", "dk"), P("M10.5 9.5v5l4-2.5z", "g")],
    colors: [K.lilac, K.sun],
  },
  match: {
    parts: [P("M4.5 19.5l10-10", "fat"), C(16.3, 7.7, 3, "f"), P("M20 2.3c.5.9-.2 1.6.3 2.5", "k2 fat")],
    colors: [K.coral, K.tangerine],
  },
  wind: {
    parts: [P("M3 8.5h10.5A2.5 2.5 0 1 0 11 6M3 16.5h7.5", "k fat"), P("M3 12.5h15a2.5 2.5 0 1 1-2.5 2.5", "k2 fat")],
    colors: [K.sky, K.lilac],
  },
  drop: {
    parts: [P("M12 3s6.2 6.2 6.2 11.2a6.2 6.2 0 0 1-12.4 0C5.8 9.2 12 3 12 3z", "f"), P("M9 14.5a3 3 0 0 0 3 3", "x")],
    colors: [K.sky],
  },
  bolt: { parts: [P("M13.5 2.5 4.5 13.5H11l-1 8 9-11.5h-6.5z", "f")], colors: [K.sun] },
  bandage: {
    // an adhesive plaster at 45° with a dotted pad (Medical Story: complaint)
    parts: [
      P("M2.88 16.88 16.88 2.88a3 3 0 0 1 4.24 4.24L7.12 21.12a3 3 0 0 1-4.24-4.24z", "f"),
      P("M11.72 8.04 15.96 12.28 12.28 15.96 8.04 11.72z", "g"),
      C(10.9, 12, 0.6, "s"), C(12, 10.9, 0.6, "s"), C(13.1, 12, 0.6, "s"), C(12, 13.1, 0.6, "s"),
    ],
    colors: [K.peach, K.cream],
    tile: K.coral,
  },
  thermometer: {
    // a clinical thermometer with a red bulb (Medical Story: patient)
    parts: [
      P("M9.5 13.8V4.5a2.5 2.5 0 0 1 5 0v9.3a4 4 0 1 1-5 0z", "w"),
      C(12, 16.9, 2.5, "f s0"),
      P("M12 15V7.5", "k fat"),
      P("M16.8 6.5h2M16.8 9.5h2M16.8 12.5h2"),
    ],
    colors: [K.coral],
    outline: INK,
    tile: K.coral,
  },
  "nurse-cap": {
    // a nurse's cap with a red cross (Medical Story: nurse)
    parts: [
      P("M3.5 15.5 5 7.5C8.5 5.8 15.5 5.8 19 7.5l1.5 8C15 13.8 9 13.8 3.5 15.5z", "w"),
      P("M3.5 15.5c5.5-1.7 11.5-1.7 17 0l-.6 3c-5.2-1.4-10.6-1.4-15.8 0z", "g"),
      P("M11.1 7.5h1.8v1.8h1.8v1.8h-1.8v1.8h-1.8v-1.8H9.3V9.3h1.8z", "f s0"),
    ],
    colors: [K.coral, K.bubblegum],
    outline: INK,
    tile: K.bubblegum,
  },
  scalpel: {
    // a scalpel: teal handle, steel blade (Medical Story: procedure)
    parts: [
      P("M2.87 18.87 9.87 11.87 12.13 14.13 5.13 21.13a1.6 1.6 0 0 1-2.26-2.26z", "f"),
      P("M9.9 11.9 20.6 3.4c.2 3.4-1.8 7-5.8 9.2L12.1 14.1z", "w"),
      P("M5.3 18.7l2.6-2.6", "x"),
    ],
    colors: [K.teal],
    tile: K.teal,
  },
  flask: {
    // a lab flask with bubbling liquid (Medical Story: diagnosis tests)
    parts: [
      P("M9.5 3.5v6L4.3 18.6A2 2 0 0 0 6 21.5h12a2 2 0 0 0 1.7-2.9L14.5 9.5v-6", "w"),
      P("M6.64 14.5h10.71l2.35 4.1a2 2 0 0 1-1.7 2.9H6a2 2 0 0 1-1.7-2.9z", "f"),
      P("M8.5 3.5h7"),
      C(10.5, 17.6, 0.9, "w s0"), C(13.6, 18.7, 0.6, "w s0"),
    ],
    colors: [K.lime],
    outline: INK,
    tile: K.lime,
  },
  seller: {
    // the marketplace seller: a shopkeeper bust in a cap (plain face, like team)
    parts: [
      P("M4 21.5a8 8 0 0 1 16 0z", "f"),
      C(12, 10.6, 4.4, "h"),
      P("M7.5 9.4a4.5 4.5 0 0 1 9 0z", "g"),
      P("M7.2 9.4h11.6", "dk fat"),
    ],
    colors: [K.teal, K.sun, K.peach],
  },
  team: {
    parts: [P("M12.5 20a4.5 4.5 0 0 1 9 0z", "g"), C(17, 9, 2.6, "h"), P("M3 20.5a6 6 0 0 1 12 0z", "f"), C(9, 8, 3.2, "h")],
    colors: [K.blue, K.bubblegum, K.peach],
  },
  stethoscope: {
    parts: [P("M6 3.5v5a4 4 0 0 0 8 0v-5M10 12.5v2a5 5 0 0 0 10 0v-1.8"), C(6, 3.5, 1.1, "g"), C(14, 3.5, 1.1, "g"), C(20, 10.9, 2.2, "f")],
    colors: [K.sky, K.lilac],
  },
  palette: {
    parts: [P("M12 3a9 9 0 1 0 0 18c1.2 0 1.8-.9 1.8-1.9 0-1.4-1-1.6-1-2.8 0-1 .8-1.8 1.8-1.8H17a4 4 0 0 0 4-4C21 6.6 17 3 12 3z", "f"), C(7.5, 12, 1.6, "g"), C(9, 7.5, 1.6, "h"), C(14, 6.8, 1.6, "i")],
    colors: ["#ffe2b8", K.coral, K.blue, K.lime],
    tile: K.tangerine,
  },
  compass: {
    parts: [C(12, 12, 9, "f"), P("M15.8 8.2 13.6 13.6l-3.2-3.2z", "g"), P("M8.2 15.8l2.2-5.4 3.2 3.2z", "h")],
    colors: [K.white, K.coral, K.blue],
    outline: INK,
    tile: K.teal,
  },
  flame: { parts: [...flameBody], colors: [K.tangerine, K.sun], tile: "#ffc94a" },
  grid: { parts: [...gridBody], colors: [K.sky, K.bubblegum, K.sun, K.lime] },
  poster: { parts: [...posterBody], colors: ["#f6deb0", K.tangerine], outline: "#6b3a10", tile: "#f0c27a" },
  broadcast: { parts: [...towerBody], colors: ["#f87171", K.sun] },

  // ── Game marks (one per game; see gameMarks.ts) ───────────────────────────
  "mark-tap-speed": { parts: [...finger, ...ripples], colors: [K.peach, "#ff7a3d"], tile: "#ff7a3d" },
  "mark-escape-maze": {
    parts: [P("M21 14.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v4.5", "f"), P("M3 9h6M13 3v6H9.5M7.5 15H15V9M11 15v6", "dk"), C(18, 12, 1.9, "g")],
    colors: ["#70e870", K.coral],
  },
  "mark-sound-replication": { parts: [P("M4 10v4M12 4v16M20 10.5v3", "k fat"), P("M8 7v10M16 8v8", "k2 fat")], colors: ["#c77dff", K.sky] },
  "mark-hot-potato": {
    parts: [P("M6.4 8.8C8.2 4.9 14.6 4.1 17.6 7.3c3 3.2 1.9 9.9-3.2 12-5.3 2.2-11.2-.9-10.9-5.4.1-1.9 1.4-3.1 2.9-5.1z", "f"), C(8.4, 14.2, 1.2, "g s0"), C(15.6, 13.6, 1.2, "g s0"), C(10, 11.8, 1.1, "s"), C(14.2, 11.2, 1.1, "s"), P("M10.6 15.1c1 .8 2.4.7 3.3-.3", "dk"), P("M20 1.8c-.7.9.7 1.8 0 2.7M22.3 3.6c-.5.7.5 1.3 0 2", "k2")],
    colors: ["#e8b062", "#ff6b81"],
    tile: "#ff9050",
  },
  "mark-grid-tap-colors": { parts: [...gridBody], colors: [K.sky, K.bubblegum, K.sun, K.lime] },
  "mark-tier-ranking": {
    parts: [R(3, 3.5, 5, 5, 1.5, "g"), P("M11 6h10", "fat"), R(3, 9.5, 5, 5, 1.5, "h"), P("M11 12h7", "fat"), R(3, 15.5, 5, 5, 1.5, "i"), P("M11 18h4", "fat")],
    colors: ["#ffd166", K.coral, K.tangerine, K.sun],
  },
  "mark-dont-get-caught": {
    parts: [P("M5 20.5V11a7 7 0 0 1 14 0v9.5l-2.33-1.75-2.34 1.75L12 18.75 9.67 20.5l-2.34-1.75z", "f"), C(8, 14, 1.1, "g s0"), C(16, 14, 1.1, "g s0"), C(9.5, 11, 1.4, "s"), C(14.5, 11, 1.4, "s")],
    colors: ["#eef0ff", "#ff9ecf"],
    outline: "#312e81",
    tile: "#a5b4fc",
  },
  "mark-fire-match-blow-shake": { parts: [...flameBody], colors: [K.tangerine, K.sun], tile: "#ffc94a" },
  "mark-shave-the-yak": {
    parts: [P("M7.6 9.2C5 9.2 3.2 7.5 3.5 4.5M16.4 9.2c2.6 0 4.4-1.7 4.1-4.7", "fat"), P("M7 8.5h10l.8 6.5a5.8 5.8 0 0 1-11.6 0z", "f"), P("M7.4 8.5h9.2c-.5 2.2-2.2 3-4.6 2.3-2.4.7-4.1-.1-4.6-2.3z", "g"), C(9.8, 13, 1, "s"), C(14.2, 13, 1, "s"), R(9.5, 16, 5, 3, 1.5, "h")],
    colors: ["#b07a4f", "#f5deb3", "#3d2a1e"],
    tile: "#40f0a0",
  },
  "mark-odd-one-out": {
    parts: [C(5.5, 16, 2.8, "f"), C(11.5, 17.8, 2.8, "g"), P("M19.4 12.4 22 15", "fat"), C(16, 9, 4.8, "h"), P("M16 6.6v2.6", "dk"), C(16, 11.4, 0.6, "s")],
    colors: [K.bubblegum, K.sun, "#d9f4ff"],
    tile: "#ff6bb0",
  },
  "mark-lowball-marketplace": {
    parts: [P("M3.5 12.2V4.5a1 1 0 0 1 1-1h7.7l8.4 8.4a1.5 1.5 0 0 1 0 2.1l-6.5 6.5a1.5 1.5 0 0 1-2.1 0z", "f"), C(8, 8, 1.6, "w"), P("M13.2 10.5v5M11 13.3l2.2 2.2 2.2-2.2", "dk")],
    colors: ["#7ee07e"],
  },
  "mark-audio-overlay": {
    parts: [R(2.5, 5, 13, 14, 2, "f"), P("M7 9.3v5.4l4.4-2.7z", "h"), P("M18.5 9a4 4 0 0 1 0 6M21 6.5a7.5 7.5 0 0 1 0 11", "k2")],
    colors: ["#80a8ff", K.bubblegum, K.sun],
  },
  "mark-word-build": {
    parts: [R(2.5, 6.5, 9, 11, 2, "f"), R(12.5, 6.5, 9, 11, 2, "g"), T(7, 14.7, "A"), T(17, 14.7, "B")],
    colors: [K.tangerine, K.sun],
    tile: "#ffb347",
  },
  "mark-wanted-ad": { parts: [...posterBody], colors: ["#f6deb0", K.tangerine], outline: "#6b3a10", tile: "#f0c27a" },
  "mark-paint-match": {
    parts: [P("M10.5 4.5s5.8 5.8 5.8 10.5a5.8 5.8 0 0 1-11.6 0c0-4.7 5.8-10.5 5.8-10.5z", "f"), P("M7.8 15.2a2.8 2.8 0 0 0 2.7 2.7", "x"), P("M18.5 2.8s2.6 2.6 2.6 4.7a2.6 2.6 0 0 1-5.2 0c0-2.1 2.6-4.7 2.6-4.7z", "g"), P("M18.8 13.2s1.9 1.9 1.9 3.4a1.9 1.9 0 0 1-3.8 0c0-1.5 1.9-3.4 1.9-3.4z", "h")],
    colors: [K.bubblegum, K.blue, K.lime],
  },
  "mark-medical-story": {
    parts: [P("M12 20.5S3.5 15.3 3.5 9.3A4.5 4.5 0 0 1 12 7a4.5 4.5 0 0 1 8.5 2.3c0 6-8.5 11.2-8.5 11.2z", "f"), P("M6.5 12.5h3l1.3-2.3 2 4.6 1.4-2.3h3.3", "x")],
    colors: ["#ff6b81"],
    tile: "#5eead4",
  },
  "mark-western-standoff": {
    parts: [P("M7 14.6l1.1-7a2 2 0 0 1 2.9-1.5l1 .6 1-.6a2 2 0 0 1 2.9 1.5l1.1 7z", "f"), P("M7.5 11.6h9l.4 2.6H7.1z", "g"), P("M2.5 13.8c2 2.5 5.4 3.7 9.5 3.7s7.5-1.2 9.5-3.7c-2.6 1-5.8 1.6-9.5 1.6s-6.9-.6-9.5-1.6z", "f")],
    colors: ["#d9913f", K.coral],
    tile: "#f59e0b",
  },
  "mark-news-broadcast": { parts: [...towerBody], colors: ["#f87171", K.sun] },
  "mark-hot-dog-shop": {
    // Hot dog from the side: back of the bun, the sausage with a mustard
    // zigzag, the front of the bun.
    parts: [
      P("M4 11.5V9.8a3.3 3.3 0 0 1 3.3-3.3h9.4A3.3 3.3 0 0 1 20 9.8v1.7", "g"),
      R(1.5, 9, 21, 5.2, 2.6, "h"),
      P("M5 10.9l1.75-1.2 1.75 1.2 1.75-1.2 1.75 1.2 1.75-1.2 1.75 1.2 1.75-1.2 1.75 1.2", "k fat"),
      P("M3 12.6h18v1.9a4.5 4.5 0 0 1-4.5 4.5h-9A4.5 4.5 0 0 1 3 14.5z", "g"),
    ],
    colors: ["#ffd23f", K.peach, "#e2553a"],
    outline: "#6b2a10",
    tile: "#ff6b4a",
  },
  "mark-bird-flight": {
    // A bird from above, wings spread: feathered wings, tail fan, body,
    // head with a beak pointing the way.
    parts: [
      P("M10.4 10.4C8 7.6 5 6.1 1.8 6.6c1 1.2 1.3 2 1.6 2.8-.2.9 0 1.7.7 2.3.6.6 1.5.9 2.6 1 .5.9 1.3 1.6 2.5 1.9l1.3.2z", "g"),
      P("M13.6 10.4C16 7.6 19 6.1 22.2 6.6c-1 1.2-1.3 2-1.6 2.8.2.9 0 1.7-.7 2.3-.6.6-1.5.9-2.6 1-.5.9-1.3 1.6-2.5 1.9l-1.3.2z", "g"),
      P("M5 8.3c1.8-.3 3.4.4 4.6 1.6M19 8.3c-1.8-.3-3.4.4-4.6 1.6", "dk thin"),
      P("M10.3 18.2 12 21.8l1.7-3.6z", "f"),
      P("M12 8.2c1.9 0 3.1 2.1 3.1 5.1S13.9 19 12 19s-3.1-2.7-3.1-5.7 1.2-5.1 3.1-5.1z", "f"),
      C(12, 7.2, 2.4, "f"),
      P("M11 5.1 12 3.3l1 1.8z", "h"),
      C(11.1, 6.9, 0.55, "s s0"),
      C(12.9, 6.9, 0.55, "s s0"),
    ],
    colors: [K.coral, K.sun, K.tangerine],
    tile: K.sky,
  },
  "mark-street-match": {
    // A folded map with a bold dropped location pin rising above a street road.
    parts: [
      P("M3 8.5L8.5 6.5L15.5 9L21 7v11.5l-5.5 2-7-2.5L3 20z", "g"),
      P("M8.5 6.5v11.5M15.5 9v11.5", "dk thin"),
      P("M12 3a4.6 4.6 0 0 1 4.6 4.6c0 3.3-4.6 7.9-4.6 7.9S7.4 10.9 7.4 7.6A4.6 4.6 0 0 1 12 3z", "f"),
      C(12, 7.6, 1.7, "w"),
    ],
    colors: [K.coral, "#2dd4bf"],
    tile: K.teal,
  },
  "mark-dream-pitch": {
    // A presentation pitch board with three slide badges (map, play, outfit star) on an easel.
    parts: [
      P("M6 20.5L9 15.5M18 20.5L15 15.5M12 15.5V21", "dk"),
      R(3.5, 4.5, 17, 11.5, 2.2, "f"),
      R(5.5, 6.8, 3.8, 6.6, 0.9, "g"),
      R(10.1, 6.8, 3.8, 6.6, 0.9, "h"),
      R(14.7, 6.8, 3.8, 6.6, 0.9, "w"),
      C(12, 3.2, 1.4, "h"),
    ],
    colors: [K.coral, K.teal, K.sun],
    tile: K.coral,
  },
});

export type IconName = keyof typeof ICONS;

export const ICON_NAMES = Object.keys(ICONS) as IconName[];

export function isIconName(value: string): value is IconName {
  return Object.prototype.hasOwnProperty.call(ICONS, value);
}

export function getIcon(name: IconName): IconDef {
  return ICONS[name];
}

/** CSS custom properties that colour an icon (`--c1`…`--c4`, `--dd`). */
export function iconColorVars(name: IconName): string {
  const { colors, outline } = ICONS[name] as IconDef;
  const c1 = colors[0];
  const c2 = colors[1] ?? c1;
  const c3 = colors[2] ?? c2;
  const c4 = colors[3] ?? c1;
  return `--c1:${c1};--c2:${c2};--c3:${c3};--c4:${c4}${outline ? `;--dd:${outline}` : ""}`;
}

/** The colour of the soft tile behind an icon. */
export function iconTileColor(name: IconName): string {
  const icon = ICONS[name] as IconDef;
  return icon.tile ?? icon.colors[0];
}
