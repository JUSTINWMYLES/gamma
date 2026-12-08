/** Maximum visible length of a player name, in code points (grapheme-ish). */
export const MAX_PLAYER_NAME_LENGTH = 20;

/**
 * Invisible / formatting code points that let two names look identical while
 * comparing different ("Bob" vs "B" + U+200B + "ob"), or that break layout:
 * C0/C1 controls, soft hyphen, zero-width space/joiners, bidi controls,
 * variation selectors, BOM, Hangul fillers. Listed as numeric ranges so no
 * invisible character appears in this source file.
 */
const INVISIBLE_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x001f], [0x007f, 0x009f], [0x00ad, 0x00ad], [0x034f, 0x034f],
  [0x061c, 0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f],
  [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164],
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0],
];

function isInvisible(codePoint: number): boolean {
  for (const [lo, hi] of INVISIBLE_RANGES) {
    if (codePoint >= lo && codePoint <= hi) return true;
  }
  return false;
}

function stripInvisible(value: string): string {
  let out = "";
  for (const ch of value) {
    if (!isInvisible(ch.codePointAt(0) ?? 0)) out += ch;
  }
  return out;
}

/**
 * SRV-24: normalise a client-supplied display name.
 * - non-strings (msgpack can carry anything) fall back to "Player" instead of throwing;
 * - NFKC folds compatibility look-alikes (full-width letters, ligatures);
 * - invisible/control characters are stripped and whitespace collapsed;
 * - truncation is by code point so surrogate pairs (emoji) are never split.
 */
export function sanitizePlayerName(name?: unknown): string {
  if (typeof name !== "string") return "Player";
  let cleaned = stripInvisible(name.normalize("NFKC")).replace(/\s+/g, " ").trim();
  const codePoints = Array.from(cleaned);
  if (codePoints.length > MAX_PLAYER_NAME_LENGTH) {
    cleaned = codePoints.slice(0, MAX_PLAYER_NAME_LENGTH).join("").trim();
  }
  return cleaned.length > 0 ? cleaned : "Player";
}

export function normalizePlayerNameForComparison(name: string): string {
  return sanitizePlayerName(name).toLocaleLowerCase();
}

export function playerNamesMatch(left: string, right: string): boolean {
  return normalizePlayerNameForComparison(left) === normalizePlayerNameForComparison(right);
}
