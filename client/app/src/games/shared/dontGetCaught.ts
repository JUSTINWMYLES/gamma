/**
 * dontGetCaught.ts — shared, framework-free helpers for Don't Get Caught's
 * phone (`games/player/DontGetCaught.svelte`) and TV
 * (`games/viewer/DontGetCaughtTV.svelte`): the player palette, message
 * payload parsing, wall-clipped torch beams, and snapshot interpolation.
 *
 * Geometry is in tile units, as on the server (`registry-14-dont-get-caught`):
 * entity positions are tile centres plus sub-tile offsets, x right, y down,
 * angles in radians with 0 = east.
 */
import type { DontGetCaughtPlayerState } from "../../../../shared/types";
import { TILE } from "../../../../shared/types";

// ── Rules mirrored from the server (display only) ────────────────────────────

/** Half-width of a guard's torch beam (server FOV_HALF_ANGLE). */
export const FOV_HALF_ANGLE = Math.PI / 4;
/** The bright "direct gaze" wedge where detection runs 4× (server DIRECT_LOS_HALF_ANGLE). */
export const DIRECT_HALF_ANGLE = Math.PI / 12;
/** Beam reach in tiles (server GUARD_RANGE). */
export const GUARD_RANGE = 6;
/** Catches before you're out for the round (server CATCH_LIMIT). */
export const CATCH_LIMIT = 3;
/** Server tick interval — the cadence of position patches. */
export const PATCH_INTERVAL_MS = 50;

// ── Player state ─────────────────────────────────────────────────────────────

/** Fields the server replicates beyond the original five (P4/P7). Optional
 * here so the components compile against the shared mirror before and after
 * it gains them. */
export interface DgcExtraFields {
  colorIndex: number;
  coins: number;
}
export type DgcPlayerView = DontGetCaughtPlayerState & Partial<DgcExtraFields>;

export function dgcPlayer(
  map: Map<string, DontGetCaughtPlayerState> | undefined,
  id: string,
): DgcPlayerView | undefined {
  return map?.get(id) as DgcPlayerView | undefined;
}

// ── Palette (P4/P6) ──────────────────────────────────────────────────────────
// Twelve player colours that stay clear of the guards' threat hues (torch
// yellow, alert orange, chase red) and the gold coins, ordered so the first
// six are the most distinct. All are light enough for near-black text.

export const PLAYER_COLORS: ReadonlyArray<{ name: string; hex: string }> = [
  { name: "Teal", hex: "#2dd4bf" },
  { name: "Pink", hex: "#f472b6" },
  { name: "Lime", hex: "#a3e635" },
  { name: "Violet", hex: "#a78bfa" },
  { name: "Sky", hex: "#38bdf8" },
  { name: "White", hex: "#f1f5f9" },
  { name: "Green", hex: "#22c55e" },
  { name: "Magenta", hex: "#d946ef" },
  { name: "Blue", hex: "#4f8cff" },
  { name: "Brown", hex: "#c08457" },
  { name: "Mint", hex: "#99f6e4" },
  { name: "Ice", hex: "#c7d2fe" },
];

export function playerColor(colorIndex: number | undefined): { name: string; hex: string } {
  const n = PLAYER_COLORS.length;
  const i = Number.isFinite(colorIndex) ? (((colorIndex as number) % n) + n) % n : 0;
  return PLAYER_COLORS[i];
}

/** Guard colours: a dark body with a rim (and beam) that tells its mood. */
export const GUARD_BODY = "#161a33";
export const GUARD_HEAD = "#2b3263";
export const GUARD_RIM: Record<string, string> = {
  patrol: "#e2e8f0",
  alert: "#ff8a3d",
  chase: "#ff3b3b",
};
export const BEAM_RGB: Record<string, [number, number, number]> = {
  patrol: [255, 216, 77],
  alert: [255, 170, 60],
  chase: [255, 70, 70],
};
export const COIN_GOLD = "#ffc94a";
export const COIN_DARK = "#a86b00";

/** Detection colour: game accent while low, alert orange, then red. */
export function meterColor(meter: number): string {
  if (meter >= 70) return "#ff4d4d";
  if (meter >= 30) return "#ff8a3d";
  return "var(--game-accent)";
}

/** Canvas detection-arc colour: amber at 0 easing to red at 100. */
export function meterArcColor(meter: number, alpha = 1): string {
  const t = Math.max(0, Math.min(1, meter / 100));
  const r = 255;
  const g = Math.round(190 - 130 * t);
  const b = Math.round(60 - 10 * t);
  return `rgba(${r},${g},${b},${alpha})`;
}

// ── Messages ─────────────────────────────────────────────────────────────────

export interface DgcCoin {
  id: number;
  x: number;
  y: number;
}
export interface DgcCoinGrab extends DgcCoin {
  playerId: string;
  points: number;
}
export interface DgcCoinsMsg {
  round: number;
  start: boolean;
  coins: DgcCoin[];
  grab: DgcCoinGrab | null;
}

export interface DgcRoundLine {
  playerId: string;
  survivedSecs: number;
  survivalPts: number;
  coins: number;
  coinPts: number;
  catches: number;
  penalty: number;
  clean: boolean;
  cleanPts: number;
  out: boolean;
  total: number;
}
export interface DgcRoundOverMsg {
  round: number;
  practice: boolean;
  lines: DgcRoundLine[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function num(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}
function coin(v: unknown): DgcCoin | null {
  if (!isRecord(v)) return null;
  const x = num(v.x, NaN);
  const y = num(v.y, NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { id: num(v.id), x, y };
}

/** Validate a `dgc_coins` payload (null when it's not one). */
export function parseCoinsMsg(raw: unknown): DgcCoinsMsg | null {
  if (!isRecord(raw) || !Array.isArray(raw.coins)) return null;
  const coins = raw.coins.map(coin).filter((c): c is DgcCoin => c !== null);
  let grab: DgcCoinGrab | null = null;
  if (isRecord(raw.grab)) {
    const c = coin(raw.grab);
    if (c && typeof raw.grab.playerId === "string") {
      grab = { ...c, playerId: raw.grab.playerId, points: num(raw.grab.points, 10) };
    }
  }
  return { round: num(raw.round), start: raw.start === true, coins, grab };
}

/** Validate a `dgc_round_over` payload (null when it's not one). */
export function parseRoundOverMsg(raw: unknown): DgcRoundOverMsg | null {
  if (!isRecord(raw) || !Array.isArray(raw.lines)) return null;
  const lines: DgcRoundLine[] = [];
  for (const l of raw.lines) {
    if (!isRecord(l) || typeof l.playerId !== "string") continue;
    lines.push({
      playerId: l.playerId,
      survivedSecs: num(l.survivedSecs),
      survivalPts: num(l.survivalPts),
      coins: num(l.coins),
      coinPts: num(l.coinPts),
      catches: num(l.catches),
      penalty: num(l.penalty),
      clean: l.clean === true,
      cleanPts: num(l.cleanPts),
      out: l.out === true,
      total: num(l.total),
    });
  }
  return { round: num(raw.round), practice: raw.practice === true, lines };
}

/** "+120 survived · +20 coins · +50 clean · −40 (2 catches)". */
export function roundLineParts(line: DgcRoundLine): Array<{ text: string; tone: "good" | "bad" | "plain" }> {
  const parts: Array<{ text: string; tone: "good" | "bad" | "plain" }> = [];
  parts.push({ text: `+${line.survivalPts} survived ${line.survivedSecs}s`, tone: "plain" });
  if (line.coins > 0) parts.push({ text: `+${line.coinPts} coins ×${line.coins}`, tone: "good" });
  if (line.clean) parts.push({ text: `+${line.cleanPts} clean escape`, tone: "good" });
  if (line.catches > 0) {
    parts.push({ text: `−${line.penalty} (${line.catches} catch${line.catches === 1 ? "" : "es"})`, tone: "bad" });
  }
  return parts;
}

// ── Map ──────────────────────────────────────────────────────────────────────

export function parseTiles(raw: string | undefined): number[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((t) => (typeof t === "number" ? t : TILE.WALL)) : [];
  } catch {
    return [];
  }
}

export function isWallAt(tiles: readonly number[], w: number, h: number, x: number, y: number): boolean {
  const c = Math.floor(x);
  const r = Math.floor(y);
  if (c < 0 || r < 0 || c >= w || r >= h) return true;
  return (tiles[r * w + c] ?? TILE.WALL) === TILE.WALL;
}

/**
 * The endpoints of `rays + 1` rays fanned across a torch beam, each stopped
 * at the first wall (refined to ~1/32 tile so the lit edge hugs the wall).
 */
export function beamPolygon(
  tiles: readonly number[],
  w: number,
  h: number,
  gx: number,
  gy: number,
  facing: number,
  halfAngle = FOV_HALF_ANGLE,
  range = GUARD_RANGE,
  rays = 40,
): Array<{ x: number; y: number }> {
  const out: Array<{ x: number; y: number }> = [];
  const step = 0.25;
  for (let i = 0; i <= rays; i++) {
    const a = facing - halfAngle + (2 * halfAngle * i) / rays;
    const cx = Math.cos(a);
    const cy = Math.sin(a);
    let len = range;
    for (let d = step; d <= range; d += step) {
      if (isWallAt(tiles, w, h, gx + cx * d, gy + cy * d)) {
        let lo = d - step;
        let hi = d;
        for (let k = 0; k < 3; k++) {
          const mid = (lo + hi) / 2;
          if (isWallAt(tiles, w, h, gx + cx * mid, gy + cy * mid)) hi = mid;
          else lo = mid;
        }
        len = lo;
        break;
      }
    }
    out.push({ x: gx + cx * len, y: gy + cy * len });
  }
  return out;
}

// ── Interpolation (V1) ───────────────────────────────────────────────────────

/** Shortest signed difference b − a between two angles. */
export function angleDelta(a: number, b: number): number {
  let d = b - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

/**
 * A smoothed track for one entity. Positions arrive at ~20 Hz; the screen
 * draws at 60 Hz by easing from where it was drawn to the newest snapshot
 * over one patch interval. A jump longer than `snapDist` (a respawn) snaps.
 */
export interface Track {
  fromX: number;
  fromY: number;
  fromA: number;
  toX: number;
  toY: number;
  toA: number;
  t0: number;
  dur: number;
  lastArrival: number;
}

export function makeTrack(x: number, y: number, a: number, now: number): Track {
  return { fromX: x, fromY: y, fromA: a, toX: x, toY: y, toA: a, t0: now, dur: PATCH_INTERVAL_MS, lastArrival: now };
}

export function sampleTrack(tr: Track, now: number): { x: number; y: number; a: number } {
  const t = Math.max(0, Math.min(1, (now - tr.t0) / tr.dur));
  return {
    x: tr.fromX + (tr.toX - tr.fromX) * t,
    y: tr.fromY + (tr.toY - tr.fromY) * t,
    a: tr.fromA + angleDelta(tr.fromA, tr.toA) * t,
  };
}

/**
 * Feed the latest replicated value. Returns true when the entity jumped
 * (snapped) rather than moved — a respawn or a new round.
 */
export function pushTrack(tr: Track, x: number, y: number, a: number, now: number, snapDist = 1.5): boolean {
  if (x === tr.toX && y === tr.toY && a === tr.toA) return false;
  if (Math.hypot(x - tr.toX, y - tr.toY) > snapDist) {
    tr.fromX = tr.toX = x;
    tr.fromY = tr.toY = y;
    tr.fromA = tr.toA = a;
    tr.t0 = now;
    tr.lastArrival = now;
    return true;
  }
  const cur = sampleTrack(tr, now);
  tr.fromX = cur.x;
  tr.fromY = cur.y;
  tr.fromA = cur.a;
  tr.toX = x;
  tr.toY = y;
  tr.toA = a;
  tr.t0 = now;
  tr.dur = Math.max(30, Math.min(150, now - tr.lastArrival));
  tr.lastArrival = now;
  return false;
}

/** Ease-out-back for pop-ins: 0 → ~1.1 → 1. */
export function popScale(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const c1 = 1.70158;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
}
