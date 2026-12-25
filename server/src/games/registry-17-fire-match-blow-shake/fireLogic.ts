/**
 * Camp Fire — pure rules (stage targets, input gains, ranking, scoring, the
 * "last call"). Kept apart from the room plumbing in index.ts so it can be
 * unit-tested directly.
 *
 * The phone mirrors GAINS for instant feedback
 * (client/app/src/games/shared/campfire.ts) — keep the two in step.
 */
import { rankSorted } from "../../utils/ranking";

export type FireStage = "strike" | "blow" | "shake" | "extinguish";
export type FireSensor = "mic" | "motion";

export const STAGE_ORDER: readonly FireStage[] = ["strike", "blow", "shake", "extinguish"];

/**
 * Per-stage targets: `baseTarget` in round 1, `perRound` more each round.
 * Sized so each stage lasts roughly 2–5 s for a decent player — long enough
 * for the TV (250 ms updates) to show it — with blow and shake the longest.
 */
export const STAGE_CONFIGS: Record<FireStage, { baseTarget: number; perRound: number }> = {
  strike: { baseTarget: 16, perRound: 4 },
  blow: { baseTarget: 30, perRound: 5 },
  shake: { baseTarget: 80, perRound: 12 },
  extinguish: { baseTarget: 30, perRound: 8 },
};

/** Progress each accepted input adds. */
export const GAINS = {
  strikeTap: 1,
  /** A stroke across the striker strip (the real "strike"). */
  strikeSwipe: 2,
  blowMinAmp: 0.3,
  blowMaxAmp: 2,
  /** Tap fallback when the mic is missing or dead — slower than blowing. */
  blowTap: 0.75,
  shakePerG: 3,
  shakeMinMag: 0.5,
  shakeMaxMag: 2.5,
  /** Tap fallback when motion is missing or dead — slower than shaking. */
  shakeTap: 2,
  extinguishTap: 1,
} as const;

/** Sensor messages closer together than this are dropped (the phone sends
 * blow frames every 150 ms and debounces shakes to 220 ms). */
export const MIN_SENSOR_GAP_MS = { fire_blow: 100, fire_shake: 150 } as const;

/** The input actions each stage accepts. */
export const STAGE_ACTIONS: Record<FireStage, readonly string[]> = {
  strike: ["fire_strike"],
  blow: ["fire_blow", "fire_blow_tap"],
  shake: ["fire_shake", "fire_shake_tap"],
  extinguish: ["fire_tap"],
};

/** The sensor a stage needs, if any. */
export function stageSensor(stage: FireStage | null | undefined): FireSensor | null {
  return stage === "blow" ? "mic" : stage === "shake" ? "motion" : null;
}

export function stageTargetsForRound(round: number): number[] {
  const r = Math.max(1, Math.floor(round));
  return STAGE_ORDER.map((stage) => {
    const cfg = STAGE_CONFIGS[stage];
    return Math.round(cfg.baseTarget + (r - 1) * cfg.perRound);
  });
}

/** How long the stragglers get once the rest of the field has finished. */
export const LAST_CALL_MS = 10_000;

/**
 * Start the "last call" once somebody has finished and only the stragglers
 * are left: at most a quarter of the racers (at least one) still going.
 * 2 racers → when the first finishes; 8 → when 6 have; 16 → when 12 have.
 */
export function shouldStartLastCall(finished: number, racers: number): boolean {
  const unfinished = racers - finished;
  return finished >= 1 && unfinished >= 1 && unfinished <= Math.max(1, Math.floor(racers / 4));
}

export interface FireResult {
  playerId: string;
  finished: boolean;
  /** Server time the player finished (0 when they didn't). */
  finishedAt: number;
  stagesCompleted: number;
  /** 0–1 progress through the stage they were on (0 once finished). */
  stageProgress: number;
}

/** Race order: finishers by finish time, then the rest by stages done and
 * how far into their current stage they got. */
export function compareResults(a: FireResult, b: FireResult): number {
  if (a.finished !== b.finished) return a.finished ? -1 : 1;
  if (a.finished) return a.finishedAt - b.finishedAt;
  if (a.stagesCompleted !== b.stagesCompleted) return b.stagesCompleted - a.stagesCompleted;
  return (b.stageProgress ?? 0) - (a.stageProgress ?? 0);
}

/** Sorted best-first, with standard-competition ranks (exact ties share). */
export function rankResults<T extends FireResult>(results: readonly T[]): { sorted: T[]; ranks: number[] } {
  const sorted = [...results].sort(compareResults);
  const ranks = rankSorted(sorted, (a, b) => compareResults(a, b) === 0);
  return { sorted, ranks };
}

/**
 * Round points: a finisher gets 100 plus 15 per player they beat or tied
 * (15 × (n − rank + 1)); a non-finisher gets 20 per stage done and no rank
 * bonus — idling never earns points.
 */
export function roundPoints(finished: boolean, stagesCompleted: number, rank: number, n: number): number {
  if (!finished) return Math.max(0, Math.min(stagesCompleted, STAGE_ORDER.length)) * 20;
  return 100 + Math.max(0, (n - rank + 1) * 15);
}
