/**
 * server/src/games/registry-41-hot-dog-shop/hotDogShopLogic.ts
 *
 * Pure rules for Hot Dog Shop: the seeded dog queue, heat lengths, dog
 * scoring (count + neatness) and the plausibility checks a phone's dog report
 * must pass. No room access here so it is easy to test.
 *
 * Mirrored on the client in `client/app/src/games/shared/hotDogShop.ts`
 * (scoring + heat length; parity-tested in `server/tests/hot-dog-shop.test.ts`).
 */

import { seededRng } from "../../utils/rng";

// ── Dogs ──────────────────────────────────────────────────────────────────────

export type DogSize = "mini" | "classic" | "footlong";
export type DogOrder = "ketchup" | "mustard" | "both";

/** One hot dog in a heat's queue. `target` is the fill line in ml. */
export interface DogSpec {
  size: DogSize;
  target: number;
  /** Which condiment(s) this customer ordered. */
  order: DogOrder;
}

/** Fixed physical meter capacity (ml) so each customer's fill line visibly shifts. */
export const METER_SCALE_ML = 90;
/** Minimum and maximum fill-line targets (ml) across all dog sizes. */
export const MIN_TARGET_ML = 24;
export const MAX_TARGET_ML = 68;
/** For a "both" order, each condiment must supply at least this share of the line. */
export const BOTH_MIN_SHARE = 0.25;

/** Fill-line target range (ml) per size; each customer asks for a different amount. */
export const DOG_SIZES: Record<DogSize, { target: number; min: number; max: number }> = {
  mini: { target: 32, min: 24, max: 42 },
  classic: { target: 44, min: 28, max: 58 },
  footlong: { target: 56, min: 42, max: 68 },
};

export const TARGET_JITTER_ML = 14;

/** Dogs queued per heat: far more than anyone serves in 45 s. */
export const DOGS_PER_HEAT = 60;

/**
 * A heat's dog queue. Every entrant of the heat gets the SAME queue (it is
 * seeded per heat), so a duel or heat is a fair race: same sizes, same
 * customer orders (ketchup / mustard / both), same fill lines, same sequence.
 * The first dog is always a classic.
 */
export function buildDogQueue(seed: number, count: number = DOGS_PER_HEAT): DogSpec[] {
  const rng = seededRng(seed);
  const out: DogSpec[] = [];
  let prevTarget = -1;
  for (let i = 0; i < count; i++) {
    const sizeRoll = rng();
    const size: DogSize = i === 0 ? "classic" : sizeRoll < 0.3 ? "mini" : sizeRoll < 0.78 ? "classic" : "footlong";
    const range = DOG_SIZES[size];
    let target = range.min + Math.floor(rng() * (range.max - range.min + 1));
    // Ensure consecutive customers visibly ask for different amounts.
    if (prevTarget >= 0 && Math.abs(target - prevTarget) < 6) {
      const shifted = target + 10 <= range.max ? target + 10 : target - 10 >= range.min ? target - 10 : target;
      target = Math.min(MAX_TARGET_ML, Math.max(MIN_TARGET_ML, shifted));
    }
    prevTarget = target;
    const orderRoll = rng();
    const order: DogOrder = orderRoll < 1 / 3 ? "ketchup" : orderRoll < 2 / 3 ? "mustard" : "both";
    out.push({ size, target, order });
  }
  return out;
}

/** Split poured condiments into ordered (wanted) and unrequested (wrong) amounts. */
export function wantedAndWrong(ketchup: number, mustard: number, order: DogOrder): { wanted: number; wrong: number } {
  if (order === "ketchup") return { wanted: ketchup, wrong: mustard };
  if (order === "mustard") return { wanted: mustard, wrong: ketchup };
  return { wanted: ketchup + mustard, wrong: 0 };
}

/** Whether a dog's poured amounts satisfy both the fill line and condiment order. */
export function orderSatisfied(
  ketchup: number,
  mustard: number,
  spec: Pick<DogSpec, "target" | "order">,
  ratio: number = MIN_FILL_RATIO,
): boolean {
  const { wanted } = wantedAndWrong(ketchup, mustard, spec.order);
  if (wanted < spec.target * ratio) return false;
  if (spec.order === "both") {
    const minEach = spec.target * BOTH_MIN_SHARE * ratio;
    if (ketchup < minEach || mustard < minEach) return false;
  }
  return true;
}

// ── Heat length ───────────────────────────────────────────────────────────────

export const MIN_HEAT_SECS = 30;
export const MAX_HEAT_SECS = 45;
export const DEFAULT_HEAT_SECS = 40;
/** The unscored warm-up heat is shorter. */
export const PRACTICE_HEAT_SECS = 20;

/** The lobby's time limit is the heat length, clamped to 30–45 s. */
export function heatLengthSecs(timeLimitSecs: unknown): number {
  const n = typeof timeLimitSecs === "number" && Number.isFinite(timeLimitSecs) ? Math.round(timeLimitSecs) : DEFAULT_HEAT_SECS;
  return Math.min(MAX_HEAT_SECS, Math.max(MIN_HEAT_SECS, n));
}

// ── Scoring: count + neatness ────────────────────────────────────────────────

export type DogGrade = "perfect" | "neat" | "messy" | "sloppy";

/** Points for a perfect dog (stopped within 5% of the line). */
export const PERFECT_DOG_POINTS = 150;
/** Every served dog is worth at least this. */
export const MIN_DOG_POINTS = 10;

/** Round to one decimal place. */
function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/**
 * How messy a dog is, in % of its fill line: everything on the dog past the
 * line, plus everything that missed the dog and splatted on the counter (and
 * any wrong condiment poured on the dog).
 */
export function dogMessPct(onDogMl: number, spillMl: number, targetMl: number): number {
  if (!(targetMl > 0)) return 0;
  const over = Math.max(0, onDogMl / targetMl - 1) * 100;
  const spill = Math.max(0, spillMl) / targetMl * 100;
  return round1(over + spill);
}

/**
 * Points for a served dog: 150 within 5% of the line, sliding to 100 at 25%
 * mess, then −2 per extra % (never below 10). Count matters most (every dog
 * scores), neatness is the bonus.
 */
export function dogPoints(messPct: number): number {
  const m = Math.max(0, Number.isFinite(messPct) ? messPct : 0);
  if (m <= 5) return PERFECT_DOG_POINTS;
  if (m <= 25) return Math.round(PERFECT_DOG_POINTS - (m - 5) * 2.5);
  return Math.max(MIN_DOG_POINTS, Math.round(100 - (m - 25) * 2));
}

export function dogGrade(messPct: number): DogGrade {
  if (messPct <= 5) return "perfect";
  if (messPct <= 15) return "neat";
  if (messPct <= 40) return "messy";
  return "sloppy";
}

/** Neatness shown to players: 100% for a perfect line, down to 0%. */
export function neatnessPct(messPct: number): number {
  return Math.max(0, Math.min(100, Math.round(100 - messPct)));
}

// ── Dog report validation ─────────────────────────────────────────────────────

/** The dog has to reach the line; 2% slack for float rounding on the phone. */
export const MIN_FILL_RATIO = 0.98;
/** Nobody empties four lines' worth onto one dog in a real squeeze. */
export const MAX_ML_PER_DOG_RATIO = 4;
/** Fastest believable dog, slide in + squeeze + slide out (ms, server clock). */
export const MIN_DOG_MS = 1_000;
/** The phone's bottles pour at most 60 ml/s; allow 25% headroom. */
export const MAX_FLOW_ML_PER_S = 75;
/** Extra ml allowed on top of the flow budget (latency, in-flight stream). */
export const FLOW_SLACK_ML = 20;

export interface DogReport {
  ketchup: number;
  mustard: number;
  spill: number;
}

export type DogVerdict =
  | { ok: true; onDog: number; mess: number; points: number; grade: DogGrade }
  | { ok: false; reason: "bad_amount" | "under_line" | "wrong_order" | "too_much" | "too_fast" | "implausible_flow" };

function isAmount(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 0;
}

/** Read a report's amounts from an untrusted payload (null when malformed). */
export function readDogReport(data: Record<string, unknown>): DogReport | null {
  const { ketchup, mustard } = data;
  const spill = data.spill === undefined ? 0 : data.spill;
  if (!isAmount(ketchup) || !isAmount(mustard) || !isAmount(spill)) return null;
  return { ketchup, mustard, spill };
}

/**
 * Check a finished dog. `elapsedMs` is measured on the SERVER since this
 * player's previous accepted dog (or the heat's start), never trusted from
 * the phone.
 */
export function judgeDog(report: DogReport, spec: DogSpec, elapsedMs: number): DogVerdict {
  const { ketchup, mustard, spill } = report;
  if (![ketchup, mustard, spill].every(isAmount)) return { ok: false, reason: "bad_amount" };
  const onDog = ketchup + mustard;
  const cap = spec.target * MAX_ML_PER_DOG_RATIO;
  if (ketchup > cap || mustard > cap || spill > cap || onDog > cap) return { ok: false, reason: "too_much" };
  const { wanted, wrong } = wantedAndWrong(ketchup, mustard, spec.order);
  if (wanted < spec.target * MIN_FILL_RATIO) return { ok: false, reason: "under_line" };
  if (spec.order === "both") {
    const minEach = spec.target * BOTH_MIN_SHARE * MIN_FILL_RATIO;
    if (ketchup < minEach || mustard < minEach) return { ok: false, reason: "wrong_order" };
  }
  if (!(elapsedMs >= MIN_DOG_MS)) return { ok: false, reason: "too_fast" };
  const budget = MAX_FLOW_ML_PER_S * (elapsedMs / 1000) + FLOW_SLACK_ML;
  if (onDog + spill > budget) return { ok: false, reason: "implausible_flow" };
  const mess = dogMessPct(wanted, spill + wrong, spec.target);
  return { ok: true, onDog: round1(onDog), mess, points: dogPoints(mess), grade: dogGrade(mess) };
}

// ── Heat ranking ─────────────────────────────────────────────────────────────

export interface HeatTally {
  /** Dogs served (accepted). */
  served: number;
  /** Heat points: the sum of the served dogs' points. */
  score: number;
  /** Sum of the served dogs' mess %. */
  messSum: number;
}

/** Average neatness over the served dogs (100 with none served). */
export function averageNeatness(t: Pick<HeatTally, "served" | "messSum">): number {
  if (t.served <= 0) return 100;
  return neatnessPct(t.messSum / t.served);
}

/**
 * Best first: higher heat score, then more dogs, then the neater average.
 * Returns 0 for a dead heat (the caller settles it with a seeded coin flip).
 */
export function compareTallies(a: HeatTally, b: HeatTally): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.served !== b.served) return b.served - a.served;
  const am = a.served > 0 ? a.messSum / a.served : 0;
  const bm = b.served > 0 ? b.messSum / b.served : 0;
  return am - bm;
}
