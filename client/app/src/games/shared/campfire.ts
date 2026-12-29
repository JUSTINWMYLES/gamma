/**
 * campfire.ts — Camp Fire's client logic shared by the phone and the TV:
 * message shapes, stage metadata, the fire's look per stage, timers, the
 * blow detector, the striker swipe counter and instant local progress.
 *
 * The server's rules live in server/src/games/registry-17-fire-match-blow-shake/
 * fireLogic.ts — GAINS below mirrors its gains (for instant feedback only;
 * the server's numbers always win).
 */
import { countdownElapsedMs } from "../../lib/countdown";
import type { IconName } from "../../lib/icons";

export type FireStage = "strike" | "blow" | "shake" | "extinguish";
export const FIRE_STAGES: readonly FireStage[] = ["strike", "blow", "shake", "extinguish"];

// ── Messages ─────────────────────────────────────────────────────────────────

export interface FirePlayerSnapshot {
  playerId: string;
  playerName: string;
  stageIndex: number;
  /** Never null: a finished player reports the last stage. */
  stage: FireStage;
  current: number;
  target: number;
  finished: boolean;
  /** Finish place (1 = first), 0 while racing. */
  place?: number;
  /** Finish time from the round start, ms (0 while racing). */
  timeMs?: number;
  /** Tapping through a sensor stage (mic / motion fallback). */
  tapping?: boolean;
  /** On a sensor stage whose sensor is off or dead. */
  sensorOff?: boolean;
}

export interface FireRoundStartMsg {
  round?: number;
  totalStages: number;
  stageTargets?: number[];
  totalDurationMs: number;
  serverTimestamp: number;
  timeLeftMs?: number;
  lastCall?: boolean;
  players: FirePlayerSnapshot[];
}

export interface FireUpdateMsg {
  timeLeftMs: number;
  lastCall?: boolean;
  players: FirePlayerSnapshot[];
}

export interface FireResultEntry {
  playerId: string;
  playerName: string;
  finished: boolean;
  stagesCompleted: number;
  stageProgress?: number;
  finishedAt?: number;
  timeMs?: number;
  rank?: number;
}

export type FireEndReason = "all_finished" | "last_call" | "time_up";

export interface FireRoundEndMsg {
  allFinished: boolean;
  reason?: FireEndReason;
  playerResults: FireResultEntry[];
}

export interface FireStageCompleteMsg {
  stage: FireStage;
  stageIndex: number;
  stageMs?: number;
}

export interface FireFinishedMsg {
  place?: number;
  timeMs?: number;
  racers?: number;
}

// ── Stage metadata ───────────────────────────────────────────────────────────

export interface StageMeta {
  icon: IconName;
  /** Short label (stage chips, TV tiles). */
  short: string;
  /** Phone heading. */
  title: string;
  /** Phone hint under the heading. */
  hint: string;
  /** The word that pops when the stage is done. */
  done: string;
}

export const STAGE_META: Record<FireStage, StageMeta> = {
  strike: { icon: "match", short: "Strike", title: "Strike the match!", hint: "Swipe across the striker — or tap it fast", done: "Lit!" },
  blow: { icon: "wind", short: "Blow", title: "Blow on the fire!", hint: "Blow steadily at the bottom of your phone", done: "Blazing!" },
  shake: { icon: "motion", short: "Shake", title: "Fan the flames!", hint: "Shake your phone hard to fan the fire", done: "Max fire!" },
  extinguish: { icon: "drop", short: "Douse", title: "Put it out!", hint: "Tap fast to douse the fire", done: "Out!" },
};

export function isFireStage(value: unknown): value is FireStage {
  return value === "strike" || value === "blow" || value === "shake" || value === "extinguish";
}

/** Mirror of the server's gains (fireLogic.ts GAINS). */
export const GAINS = {
  strikeTap: 1,
  strikeSwipe: 2,
  blowTap: 0.75,
  shakePerG: 3,
  shakeMinMag: 0.5,
  shakeMaxMag: 2.5,
  extinguishTap: 1,
  shakeTap: 2,
} as const;

/** Blow amplitude sent to the server for a 0–1 strength above threshold. */
export function blowAmplitude(strength: number): number {
  return 0.5 + 1.5 * clamp01(strength);
}

/** The server's gain for one accepted shake. */
export function shakeGain(magnitude: number): number {
  return GAINS.shakePerG * Math.max(GAINS.shakeMinMag, Math.min(GAINS.shakeMaxMag, magnitude));
}

// ── The fire's look ──────────────────────────────────────────────────────────

export interface FireVisual {
  /** Flame size, 0 (no flame) – 1 (roaring). */
  intensity: number;
  /** Glowing embers and sparks before the flame catches (strike). */
  kindling: number;
  /** Steam while the fire is doused. */
  steam: number;
}

/**
 * Strike builds sparks and glowing kindling (no flame until it's lit), blow
 * grows the flame to 0.6, shake fans it to full, and dousing shrinks it to
 * nothing in a growing cloud of steam.
 */
export function stageVisual(stage: FireStage, progress: number, finished: boolean): FireVisual {
  if (finished) return { intensity: 0, kindling: 0, steam: 0 };
  const p = clamp01(progress);
  switch (stage) {
    case "strike":
      return { intensity: 0, kindling: p, steam: 0 };
    case "blow":
      return { intensity: 0.25 + 0.35 * p, kindling: 1, steam: 0 };
    case "shake":
      return { intensity: 0.6 + 0.4 * p, kindling: 1, steam: 0 };
    case "extinguish":
      return { intensity: 1 - p, kindling: 1 - p, steam: p };
  }
}

// ── Text ─────────────────────────────────────────────────────────────────────

/** 1 → "1st", 2 → "2nd", 11 → "11th", 22 → "22nd". */
export function ordinal(n: number): string {
  const v = Math.max(0, Math.floor(n));
  const tens = v % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : v % 10 === 1 ? "st" : v % 10 === 2 ? "nd" : v % 10 === 3 ? "rd" : "th";
  return `${v}${suffix}`;
}

/** 8400 → "8.4 s". */
export function formatSecs(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

// ── Timers (clock-skew safe) ─────────────────────────────────────────────────

/**
 * Time left when a round-start message arrives. The server sends
 * `timeLeftMs`; without it, the server timestamp is trusted only while it
 * agrees with this device's clock (`countdownElapsedMs`).
 */
export function initialRemainingMs(
  d: Pick<FireRoundStartMsg, "timeLeftMs" | "serverTimestamp" | "totalDurationMs">,
  nowMs: number,
): number {
  if (typeof d.timeLeftMs === "number" && Number.isFinite(d.timeLeftMs)) return Math.max(0, d.timeLeftMs);
  return Math.max(0, d.totalDurationMs - countdownElapsedMs(nowMs, d.serverTimestamp, nowMs, d.totalDurationMs));
}

/**
 * The local end time after a server update saying `timeLeftMs`. Small
 * differences (network jitter) keep the current anchor so the display
 * doesn't flicker; real jumps (the last call) move it.
 */
export function reanchorEnd(currentEndAt: number, nowMs: number, timeLeftMs: number, toleranceMs = 350): number {
  const next = nowMs + Math.max(0, timeLeftMs);
  return currentEndAt > 0 && Math.abs(next - currentEndAt) <= toleranceMs ? currentEndAt : next;
}

// ── Blow detection ───────────────────────────────────────────────────────────

/** RMS of a block of samples, in dBFS (−Infinity for digital silence). */
export function rmsDb(samples: ArrayLike<number>): number {
  if (samples.length === 0) return -Infinity;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  const rms = Math.sqrt(sum / samples.length);
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

export const BLOW = {
  /** The stage's first half second measures the room. */
  CAL_MS: 500,
  /** A blow must be this far above the room's noise floor… */
  MARGIN_DB: 15,
  /** …and at least this loud (so a silent room isn't hair-trigger). */
  MIN_THRESHOLD_DB: -38,
  /** Cap on the measured floor (a player already blowing while it measured). */
  MAX_FLOOR_DB: -35,
  /** dB above the threshold that counts as a full-strength blow. */
  RANGE_DB: 20,
  /** Frames in a row above the threshold before it counts (no clicks/bumps). */
  CONSEC: 2,
  /** Digital silence this long means the mic pipeline is dead. */
  DEAD_MS: 4000,
  /** Ambient frames kept from before the stage (to calibrate against). */
  AMBIENT_FRAMES: 60,
} as const;

export interface BlowFrame {
  calibrating: boolean;
  /** 0–1 meter level. */
  level: number;
  /** 0–1 meter position of the "counts" threshold (null while calibrating). */
  thresholdLevel: number | null;
  /** This frame counts as blowing. */
  blowing: boolean;
  /** 0–1 how far above the threshold. */
  strength: number;
  /** The mic has delivered digital silence for BLOW.DEAD_MS. */
  dead: boolean;
}

function percentile(values: number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(q * (sorted.length - 1))];
}

/**
 * Feed it the low-band level of each mic frame (dBFS, ~20 per second). It
 * measures the room's noise floor (frames before the stage plus the stage's
 * first BLOW.CAL_MS), then counts frames sitting BLOW.MARGIN_DB above it.
 * The floor is a low percentile, so taps on the screen and a player who
 * starts blowing straight away don't inflate it.
 */
export class BlowDetector {
  private ambient: number[] = [];
  private cal: number[] = [];
  private stageStart = -1;
  private above = 0;
  private silentSince = -1;
  floorDb = Number.NaN;
  thresholdDb = Number.NaN;

  /** A frame from before the blow stage (the mic opens during Strike). */
  observeAmbient(db: number): void {
    if (!Number.isFinite(db)) return;
    this.ambient.push(db);
    if (this.ambient.length > BLOW.AMBIENT_FRAMES) this.ambient.shift();
  }

  /** The blow stage began (re-measures the floor). */
  startStage(nowMs: number): void {
    this.stageStart = nowMs;
    this.cal = [];
    this.floorDb = Number.NaN;
    this.thresholdDb = Number.NaN;
    this.above = 0;
    this.silentSince = -1;
  }

  get calibrated(): boolean {
    return Number.isFinite(this.thresholdDb);
  }

  feed(db: number, nowMs: number): BlowFrame {
    if (this.stageStart < 0) this.startStage(nowMs);

    let dead = false;
    if (db === -Infinity) {
      if (this.silentSince < 0) this.silentSince = nowMs;
      dead = nowMs - this.silentSince >= BLOW.DEAD_MS;
    } else {
      this.silentSince = -1;
    }

    if (!this.calibrated) {
      if (Number.isFinite(db)) this.cal.push(db);
      if (nowMs - this.stageStart < BLOW.CAL_MS) {
        // Rough meter while measuring: −70 dBFS → 0, −10 dBFS → 1.
        const level = Number.isFinite(db) ? clamp01((db + 70) / 60) : 0;
        return { calibrating: true, level, thresholdLevel: null, blowing: false, strength: 0, dead };
      }
      this.calibrate();
    }

    const floor = this.floorDb;
    const threshold = this.thresholdDb;
    const top = threshold + BLOW.RANGE_DB;
    const bottom = floor - 3;
    const level = Number.isFinite(db) ? clamp01((db - bottom) / (top - bottom)) : 0;
    const thresholdLevel = clamp01((threshold - bottom) / (top - bottom));

    if (Number.isFinite(db) && db >= threshold) this.above++;
    else this.above = 0;
    const blowing = this.above >= BLOW.CONSEC;
    const strength = blowing ? clamp01((db - threshold) / BLOW.RANGE_DB) : 0;
    return { calibrating: false, level, thresholdLevel, blowing, strength, dead };
  }

  private calibrate(): void {
    const samples = [...this.ambient, ...this.cal];
    const measured = samples.length > 0 ? percentile(samples, 0.25) : BLOW.MIN_THRESHOLD_DB - BLOW.MARGIN_DB;
    this.floorDb = Math.min(measured, BLOW.MAX_FLOOR_DB);
    this.thresholdDb = Math.max(this.floorDb + BLOW.MARGIN_DB, BLOW.MIN_THRESHOLD_DB);
  }
}

// ── Striker swipes ───────────────────────────────────────────────────────────

/**
 * Counts strokes across the striker strip: each leg of a back-and-forth
 * swipe that travels at least `minDist` px counts once. Small wobbles
 * (under `hysteresis` px) don't count as turning round.
 */
export class StrokeCounter {
  private anchor = 0;
  private extreme = 0;
  private dir = 0;
  private counted = false;

  constructor(public minDist = 70, private hysteresis = 12) {}

  start(x: number): void {
    this.anchor = x;
    this.extreme = x;
    this.dir = 0;
    this.counted = false;
  }

  /** True when this move completes a stroke. */
  move(x: number): boolean {
    if (this.dir === 0) {
      if (Math.abs(x - this.anchor) <= this.hysteresis) return false;
      this.dir = Math.sign(x - this.anchor);
      this.extreme = x;
    } else if ((x - this.extreme) * this.dir > 0) {
      this.extreme = x;
    } else if ((this.extreme - x) * this.dir > this.hysteresis) {
      this.anchor = this.extreme;
      this.extreme = x;
      this.dir = -this.dir;
      this.counted = false;
    }
    if (!this.counted && Math.abs(this.extreme - this.anchor) >= this.minDist) {
      this.counted = true;
      return true;
    }
    return false;
  }

  /** The finger moved (it wasn't a tap). */
  get dragged(): boolean {
    return this.dir !== 0;
  }
}

// ── Instant local progress ───────────────────────────────────────────────────

/**
 * The bar and fire move on every local input; the server's value takes over
 * when an update arrives. Inputs sent within `lagMs` of an update are assumed
 * still in flight and stay on top of it.
 */
export class LocalProgress {
  private pending: { at: number; gain: number }[] = [];
  private server = 0;

  constructor(private lagMs = 200) {}

  add(gain: number, nowMs: number): void {
    if (gain > 0) this.pending.push({ at: nowMs, gain });
  }

  sync(serverCurrent: number, nowMs: number): void {
    this.server = serverCurrent;
    this.pending = this.pending.filter((p) => nowMs - p.at < this.lagMs);
  }

  reset(serverCurrent = 0): void {
    this.server = serverCurrent;
    this.pending = [];
  }

  value(target: number): number {
    let v = this.server;
    for (const p of this.pending) v += p.gain;
    return target > 0 ? Math.min(target, v) : v;
  }
}

export function clamp01(v: number): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0;
}
