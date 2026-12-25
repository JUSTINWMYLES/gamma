/**
 * Wanted Ad client helpers (phone + TV): skew-safe phase timers, the TV's
 * fit-to-screen poster layouts, and result credits.
 */
import { countdownElapsedMs } from "../../lib/countdown";
import type { PlayerState } from "../../../../shared/types";
import { DEFAULT_PLAYER_STATE } from "../../../../shared/types";

/** The poster fields the helpers read (WantedPosterViewData is a superset). */
export interface WantedPosterLike {
  authorId: string;
  characterCreatorId: string;
  number?: number;
  voteCount?: number;
  isWinner?: boolean;
}

/**
 * Local wall-clock end of a server-timed phase, measured when its message
 * arrives. The server timestamp is trusted only while it agrees with this
 * device's clock (`countdownElapsedMs`); a phone or TV whose clock is off
 * gets "the full duration from now", accurate to network latency (CLI-17).
 */
export function phaseEndsAtLocal(nowMs: number, serverTimestamp: number, durationMs: number): number {
  const total = Math.max(0, Number.isFinite(durationMs) ? durationMs : 0);
  const stamp = Number.isFinite(serverTimestamp) ? serverTimestamp : nowMs;
  return nowMs + Math.max(0, total - countdownElapsedMs(nowMs, stamp, nowMs, total));
}

/** Seconds shown on a phase timer ("07"). */
export function timerLabel(secondsLeft: number): string {
  return String(Math.max(0, Math.ceil(secondsLeft))).padStart(2, "0");
}

/** 0–1 share of a phase that is left (for a shrinking bar). */
export function shareLeft(secondsLeft: number, totalSecs: number): number {
  if (!(totalSecs > 0)) return 0;
  return Math.min(1, Math.max(0, secondsLeft / totalSecs));
}

/**
 * How long the TV's vote highlight rests on each poster so it reaches every
 * one inside the vote window (at most 4 s each, at least 1.2 s).
 */
export function carouselStepMs(count: number, durationMs: number): number {
  if (count <= 1) return 0;
  const usable = Math.max(0, durationMs - 500);
  return Math.max(1200, Math.min(4000, Math.floor(usable / count)));
}

export interface GridFit {
  cols: number;
  rows: number;
  tileW: number;
  tileH: number;
}

/**
 * The biggest tiles of a fixed aspect (`aspect` = height / width) that fit
 * `count` tiles in a box, trying 1…`maxRows` rows. Nothing scrolls.
 */
export function fitGrid(count: number, boxW: number, boxH: number, gap: number, aspect: number, maxRows = 3): GridFit {
  const n = Math.max(1, Math.floor(count));
  let best: GridFit = { cols: n, rows: 1, tileW: 0, tileH: 0 };
  for (let rows = 1; rows <= Math.min(n, Math.max(1, maxRows)); rows++) {
    const cols = Math.ceil(n / rows);
    const byWidth = (boxW - gap * (cols - 1)) / cols;
    const byHeight = (boxH - gap * (rows - 1)) / rows / aspect;
    const tileW = Math.max(0, Math.floor(Math.min(byWidth, byHeight)));
    if (tileW > best.tileW) best = { cols, rows, tileW, tileH: Math.floor(tileW * aspect) };
  }
  return best;
}

/**
 * Rows of a fixed height in a box, split into `cols` columns: how many show,
 * and how many fold into a trailing "+N more" row (which takes a slot).
 */
export function planRows(count: number, boxH: number, rowH: number, gap: number, cols = 1): { shown: number; more: number } {
  const total = Math.max(0, Math.floor(count));
  if (total === 0) return { shown: 0, more: 0 };
  const rowsFit = rowH > 0 ? Math.max(0, Math.floor((boxH + gap) / (rowH + gap))) : 0;
  const slots = rowsFit * Math.max(1, cols);
  if (total <= slots) return { shown: total, more: 0 };
  const shown = Math.max(0, slots - 1);
  return { shown, more: total - shown };
}

/** Poster number for labels: the wall order, else the list position. */
export function posterNumber(poster: WantedPosterLike, index: number): number {
  return typeof poster.number === "number" && poster.number > 0 ? poster.number : index + 1;
}

/** Natural-language list: "A", "A & B", "A, B & C". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
}

export interface MyRoundPoints {
  total: number;
  /** Points from the poster this player wrote. */
  poster: number;
  /** Points from votes on posters about the outlaw this player invented. */
  outlaw: number;
}

export function myRoundPoints(
  myId: string | undefined,
  scores: Record<string, number>,
  outlawPoints: Record<string, number>,
): MyRoundPoints {
  if (!myId) return { total: 0, poster: 0, outlaw: 0 };
  const total = scores[myId] ?? 0;
  const outlaw = Math.min(total, outlawPoints[myId] ?? 0);
  return { total, poster: total - outlaw, outlaw };
}

/** True when this player's outlaw is on a winning poster or they wrote one. */
export function sharedTheWin(myId: string | undefined, posters: WantedPosterLike[]): boolean {
  if (!myId) return false;
  return posters.some((poster) => poster.isWinner && (poster.voteCount ?? 0) > 0 && (poster.authorId === myId || poster.characterCreatorId === myId));
}

/** A PlayerIcon stand-in that draws an outlaw's portrait. */
export function outlawPortrait(name: string, creatorId: string, portraitDesign: string): PlayerState {
  return {
    ...DEFAULT_PLAYER_STATE,
    id: `wanted-${creatorId || "mystery"}`,
    name: name.trim() || "Unknown Outlaw",
    isConnected: true,
    iconDesign: portraitDesign ?? "",
  };
}

/** Respect the OS "reduce motion" setting in JS-driven transitions. */
export function prefersReducedMotion(): boolean {
  try {
    return typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}
