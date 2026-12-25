/**
 * client/app/src/games/shared/paintMix.ts
 *
 * Paint Match colour maths for the phone and TV.
 *
 * `mixToRGB` is a copy of the server's authoritative mixer
 * (server/src/games/registry-40-paint-match/colorUtils.ts): the client build
 * cannot import server code, and the server cannot import the client package.
 * KEEP THE TWO IN SYNC — server/tests/paint-match.test.ts imports both and
 * fails if they disagree on any of thousands of sample mixes. (C8: the old
 * hand-inlined copy drifted from the server once already.)
 *
 * Pure TypeScript, no DOM: the server's test build type-checks this file.
 */

export type BucketKey = "red" | "yellow" | "blue" | "white" | "black";

/** A paint mix: fractional amounts [0, 1] for each bucket. */
export type PaintMix = Record<BucketKey, number>;

/** An RGB triplet, each channel in [0, 255]. */
export type RGB = [number, number, number];

export const EMPTY_MIX: PaintMix = { red: 0, yellow: 0, blue: 0, white: 0, black: 0 };

/**
 * RYB cube corner values for each RGB output channel.
 * Index order: [R0Y0B0, R1Y0B0, R0Y1B0, R1Y1B0, R0Y0B1, R1Y0B1, R0Y1B1, R1Y1B1]
 *              [white,  red,    yellow, orange, blue,   purple, green,  black]
 */
const RYB_CUBE_R = [255, 230, 255, 255, 30, 120, 20, 40];
const RYB_CUBE_G = [255, 30, 220, 130, 90, 30, 160, 30];
const RYB_CUBE_B = [255, 40, 20, 0, 215, 140, 70, 40];

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}

function clamp255(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(255, Math.round(v)));
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * clamp01(t);
}

/** Trilinear interpolation inside a unit cube. */
function cubicInterp(r: number, y: number, b: number, corners: number[]): number {
  const c00 = corners[0] * (1 - r) + corners[1] * r;
  const c01 = corners[4] * (1 - r) + corners[5] * r;
  const c10 = corners[2] * (1 - r) + corners[3] * r;
  const c11 = corners[6] * (1 - r) + corners[7] * r;
  const c0 = c00 * (1 - y) + c10 * y;
  const c1 = c01 * (1 - y) + c11 * y;
  return c0 * (1 - b) + c1 * b;
}

/**
 * Mix paint like paint: yellow + blue reads green, red + yellow orange, all
 * three near-black. Hue is normalised by the largest primary amount, which is
 * also the pigment strength over the white canvas (a little paint on its own
 * stays pastel); white tints, black shades. See the server copy for details.
 */
export function mixToRGB(mix: PaintMix): RGB {
  const r = clamp01(mix.red);
  const y = clamp01(mix.yellow);
  const b = clamp01(mix.blue);
  const w = clamp01(mix.white);
  const k = clamp01(mix.black);

  const pigment = Math.max(r, y, b);
  if (pigment + w + k === 0) return [255, 255, 255];

  let baseR = 255;
  let baseG = 255;
  let baseB = 255;
  if (pigment > 0) {
    const rn = r / pigment;
    const yn = y / pigment;
    const bn = b / pigment;
    baseR = lerp(255, cubicInterp(rn, yn, bn, RYB_CUBE_R), pigment);
    baseG = lerp(255, cubicInterp(rn, yn, bn, RYB_CUBE_G), pigment);
    baseB = lerp(255, cubicInterp(rn, yn, bn, RYB_CUBE_B), pigment);
  }

  const whiteWeight = pigment + w > 0 ? w / (pigment + w) : 0;
  const blackWeight = k / (pigment + w + k);

  return [
    clamp255(lerp(lerp(baseR, 255, whiteWeight), 0, blackWeight)),
    clamp255(lerp(lerp(baseG, 255, whiteWeight), 0, blackWeight)),
    clamp255(lerp(lerp(baseB, 255, whiteWeight), 0, blackWeight)),
  ];
}

/** True when a mix has no paint in it (it renders as the plain white canvas). */
export function isEmptyMix(mix: PaintMix): boolean {
  return mix.red + mix.yellow + mix.blue + mix.white + mix.black <= 0;
}

export function rgbCss(rgb: readonly number[] | null | undefined): string {
  if (!rgb || rgb.length < 3) return "rgb(255,255,255)";
  return `rgb(${clamp255(rgb[0])},${clamp255(rgb[1])},${clamp255(rgb[2])})`;
}

/** The five paint buckets, each shown in the colour it mixes to on its own. */
export const BUCKETS: ReadonlyArray<{ key: BucketKey; label: string; rgb: RGB }> = (
  [
    ["red", "Red"],
    ["yellow", "Yellow"],
    ["blue", "Blue"],
    ["white", "White"],
    ["black", "Black"],
  ] as const
).map(([key, label]) => ({ key, label, rgb: mixToRGB({ ...EMPTY_MIX, [key]: 1 }) }));

/** A round score (0–1000) as the "% match" players see. */
export function matchPercent(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.max(0, Math.min(100, Math.round(score / 10)));
}

/**
 * A playful name for a colour ("a deep blue", "a pale pink", "an olive"),
 * shown under the TV's target swatch. Derived from HSL, so it is a hint
 * rather than a precise description.
 */
export function colourName(rgb: RGB): string {
  const r = clamp255(rgb[0]) / 255;
  const g = clamp255(rgb[1]) / 255;
  const b = clamp255(rgb[2]) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));

  let name: string;
  if (s < 0.14 || d < 0.07) {
    name = l > 0.88 ? "off-white" : l < 0.14 ? "near-black" : l > 0.62 ? "light grey" : l < 0.36 ? "dark grey" : "grey";
    return withArticle(name);
  }

  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = (h * 60 + 360) % 360;

  if (h < 12 || h >= 340) name = "red";
  else if (h < 40) name = "orange";
  else if (h < 52) name = "golden yellow";
  else if (h < 68) name = "yellow";
  else if (h < 95) name = "lime";
  else if (h < 150) name = "green";
  else if (h < 185) name = "teal";
  else if (h < 205) name = "sky blue";
  else if (h < 250) name = "blue";
  else if (h < 275) name = "violet";
  else if (h < 310) name = "purple";
  else name = "magenta";

  // Dark warm hues read as browns and olives, light reds as pink.
  if (l < 0.4 && h >= 12 && h < 52) return withArticle(l < 0.22 ? "dark brown" : "brown");
  if (l < 0.42 && h >= 52 && h < 95) return withArticle("olive");
  if (l > 0.66 && (h >= 310 || h < 12)) name = "pink";

  const tone = l > 0.8 ? "pale " : l > 0.64 ? "light " : l < 0.22 ? "dark " : l < 0.34 ? "deep " : "";
  const mood = s < 0.38 && tone === "" ? "dusty " : "";
  return withArticle(`${tone}${mood}${name}`);
}

function withArticle(phrase: string): string {
  return `${/^[aeiou]/.test(phrase) ? "an" : "a"} ${phrase}`;
}
