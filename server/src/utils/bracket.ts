/**
 * server/src/utils/bracket.ts
 *
 * Multi-format bracket builder and advancement helpers.
 * Supports 1v1 single-elimination and multi-player heats (2-4 per heat).
 * All randomness uses the seeded RNG for reproducible results.
 */

import { BracketState, BracketRound, Heat } from "../schema/BracketState";
import { seededShuffle, stringSeed } from "./rng";
import { pickTopN } from "./ranking";

// ── Types ─────────────────────────────────────────────────────────────────────

export interface BracketConfig {
  /** Maximum players per heat. Default 2 (classic 1v1). */
  heatSize?: number;
  /** How many players advance from each heat. Default 1. */
  advanceCount?: number;
}

// ── Builder ───────────────────────────────────────────────────────────────────

/**
 * Build the first round of a bracket.
 *
 * @param playerIds  Array of session IDs participating.
 * @param seed       Seed for the random draw (derive from the room code via
 *                   stringSeed(`${roomCode}:bracket`) — see registry-44).
 * @param config     Optional bracket configuration for heat sizes.
 */
export function buildBracket(
  playerIds: string[],
  seed: number,
  config?: BracketConfig,
): BracketState {
  const heatSize = config?.heatSize ?? 2;
  const advanceCount = config?.advanceCount ?? 1;

  const state = new BracketState();
  state.heatSize = heatSize;
  state.advanceCount = advanceCount;

  const shuffled = seededShuffle([...playerIds], seed);
  const round = buildRoundFromPlayers(shuffled, heatSize, 1);

  state.rounds.push(round);
  return state;
}

/**
 * Build a BracketRound from a list of player IDs.
 * Distributes players into heats of up to `heatSize` players.
 * If there are leftover players that can't fill a full heat, they form a
 * smaller heat (or get a bye if only 1 player).
 */
function buildRoundFromPlayers(
  playerIds: string[],
  heatSize: number,
  roundNumber: number,
): BracketRound {
  const round = new BracketRound();
  let heatIndex = 0;

  for (let i = 0; i < playerIds.length; i += heatSize) {
    const slice = playerIds.slice(i, i + heatSize);
    const heat = new Heat();
    heat.id = `r${roundNumber}-h${heatIndex}`;

    for (const pid of slice) {
      heat.playerIds.push(pid);
    }

    // Bye: a heat with only 1 player auto-advances
    if (slice.length === 1) {
      heat.advancingIds.push(slice[0]);
      heat.status = "complete";
    } else {
      heat.status = "pending";
    }

    round.heats.push(heat);
    heatIndex++;
  }

  return round;
}

// ── Advancement ───────────────────────────────────────────────────────────────

/**
 * Collect advancers from the current bracket round and build the next round.
 * Mutates `state` in place (Colyseus Schema mutation is intentional).
 *
 * @param state  The bracket state to advance.
 * @param seed   Seed for re-shuffling advancers into the next round.
 */
export function advanceBracket(state: BracketState, seed: number): void {
  const currentRound = state.rounds[state.currentRound];
  if (!currentRound) return;

  // Collect all advancing player IDs from every heat
  const advancers: string[] = [];
  for (const heat of currentRound.heats) {
    for (const aid of heat.advancingIds) {
      if (aid) advancers.push(aid);
    }
  }

  if (advancers.length <= 1) return; // tournament finished

  const shuffled = seededShuffle(advancers, seed + state.currentRound);
  const next = buildRoundFromPlayers(
    shuffled,
    state.heatSize,
    state.currentRound + 2,
  );

  state.rounds.push(next);
  state.currentRound++;
}

// ── Convenience for 1v1 (backward compat) ─────────────────────────────────────

/**
 * Helper to get a heat's first two player IDs (for 1v1 games like TapSpeed).
 * Returns ["", ""] if the heat doesn't have 2 players.
 */
export function getMatchPlayers(heat: Heat): [string, string] {
  return [heat.playerIds[0] ?? "", heat.playerIds[1] ?? ""];
}

/**
 * Helper to set the winner of a 1v1 heat (convenience for games using 2-player heats).
 * Sets advancingIds to [winnerId] and marks heat complete.
 */
export function resolveHeat1v1(heat: Heat, winnerId: string): void {
  heat.advancingIds.push(winnerId);
  heat.status = "complete";
}

/**
 * Resolve a multi-player heat by providing the ordered list of advancing player IDs.
 * Marks the heat as complete.
 */
export function resolveHeat(heat: Heat, advancingIds: string[]): void {
  for (const id of advancingIds) {
    heat.advancingIds.push(id);
  }
  heat.status = "complete";
}

// ── Planning helper ───────────────────────────────────────────────────────────

/**
 * Estimate the total number of bracket rounds needed for N players
 * with a given heat size and advance count.
 */
export function estimateBracketRounds(
  playerCount: number,
  heatSize: number = 2,
  advanceCount: number = 1,
): number {
  if (playerCount <= 1) return 0;
  let remaining = playerCount;
  let rounds = 0;
  while (remaining > 1) {
    const numHeats = Math.ceil(remaining / heatSize);
    remaining = numHeats * advanceCount;
    // Handle edge: if all heats only advance 1 and there's 1 heat, we're done next round
    if (remaining >= playerCount) break; // safety: prevent infinite loop
    rounds++;
  }
  return rounds;
}

// ═══════════════════════════════════════════════════════════════════════════════
// FIXED-TREE BRACKET (March Madness) — design §Governing Algorithm
// ═══════════════════════════════════════════════════════════════════════════════
//
// Precomputes the entire left/right → centered grand final tree for N = 2..20.
// Winners flow into fixed downstream slots (no reshuffle). All randomness uses
// the seeded RNG. This API lives ALONGSIDE the legacy round-by-round builder
// above; the live games still use the old model and will migrate in a follow-on
// slice.
//
// The new resolver is exported as `resolveHeatFixed` (not `resolveHeat`) to avoid
// a signature collision with the legacy `resolveHeat(heat, advancingIds)` still
// imported by registry-04 / registry-14.

interface Band {
  /** Total synchronous waves the bracket must run. */
  targetWaves: number;
  /** Main-draw silhouette (2, 4, or 8). */
  M: number;
  /** Per-side survivor target after the opening wave (M/2). */
  s: number;
}

interface OpeningMix {
  /** Number of 1v1→1 heats (eliminate 1). */
  x: number;
  /** Number of 3p→2 heats (advance 2, eliminate 1). */
  g: number;
  /** Number of 3p→1 heats (advance 1, eliminate 2). */
  h: number;
  /** Survivors this opening wave produces. Equals `s` when reachable. */
  q: number;
}

/**
 * Step 1 — choose the runtime band per the band table.
 *   N=2 → 1 wave (direct final)
 *   N=3 → 2 waves (3p→2 qualifier → final)
 *   N=4 → 2 waves (2-wave exception)
 *   5-8 → 3 waves, M=4 (s=2 per side)
 *   9-20 → 4 waves, M=8 (s=4 per side)
 */
export function chooseBand(N: number): Band {
  if (N <= 2) return { targetWaves: 1, M: 2, s: 1 };
  if (N === 3) return { targetWaves: 2, M: 2, s: 1 };
  if (N === 4) return { targetWaves: 2, M: 4, s: 2 };
  if (N <= 8) return { targetWaves: 3, M: 4, s: 2 };
  return { targetWaves: 4, M: 8, s: 4 }; // 9-20
}

/**
 * Step 3 — solve the opening-wave heat mix for one side.
 *
 *   players on side:   2x + 3g + 3h = p
 *   survivors wanted:    x + 2g +  h = s
 *   gentleness order:  prefer 1v1, then 3p→2, then 3p→1
 *
 * Solving for h and x in terms of g:  h = g + p - 2s,  x = 3s - p - 3g.
 * Increasing g only reduces x, so the gentlest reachable mix is the smallest
 * g ≥ max(0, 2s-p) with x ≥ 0. If no such g exists (heavy side of 9/10/11 where
 * p is just above what one all-play wave can pack), fall back to the
 * largest-survivor mix via {@link solveMaxOpening}.
 */
export function solveOpening(p: number, s: number): OpeningMix {
  const gMin = Math.max(0, 2 * s - p);
  for (let g = gMin; ; g++) {
    const h = g + p - 2 * s;
    const x = 3 * s - p - 3 * g;
    if (x < 0) break; // increasing g only makes x smaller
    if (h < 0) continue; // defensive: gMin already guarantees h ≥ 0
    return { x, g, h, q: x + 2 * g + h }; // q === s
  }
  return solveMaxOpening(p);
}

/**
 * Fallback: find the opening mix that maximizes survivors for `p` players,
 * breaking ties toward the gentlest mix (most 1v1, then most 3p→2). Used only
 * for sides that cannot reach `s` in one wave (p=5 → q=3, p=4 in 8-band → q=2).
 */
function solveMaxOpening(p: number): OpeningMix {
  let best: OpeningMix | null = null;
  for (let g = 0; 3 * g <= p; g++) {
    for (let h = 0; 3 * (g + h) <= p; h++) {
      const rem = p - 3 * g - 3 * h;
      if (rem < 0 || rem % 2 !== 0) continue;
      const x = rem / 2;
      const q = x + 2 * g + h;
      if (
        !best ||
        q > best.q ||
        (q === best.q && x > best.x) ||
        (q === best.q && x === best.x && g > best.g)
      ) {
        best = { x, g, h, q };
      }
    }
  }
  // p ≥ 2 always yields at least one mix (e.g. one 1v1 for p=2).
  return best ?? { x: 0, g: 0, h: 0, q: 0 };
}

/** Step 2 — split the seeded-shuffled players into fixed left/right sides. */
export function splitSides(shuffled: string[]): { left: string[]; right: string[] } {
  const half = Math.ceil(shuffled.length / 2);
  return { left: shuffled.slice(0, half), right: shuffled.slice(half) };
}

/** Create an empty heat with pre-sized `playerIds` slots (filled on resolve). */
function newHeat(side: "left" | "right" | "center", level: number, slot: number, size: number, advancerCount: number): Heat {
  const h = new Heat();
  h.id = `${side}-w${level}-s${slot}`;
  h.side = side;
  h.level = level;
  h.slot = slot;
  h.advancerCount = advancerCount;
  for (let i = 0; i < size; i++) h.playerIds.push("");
  return h;
}

/**
 * Build one side's full level list from `players` down to a single side champion.
 * Returns the per-level heat lists (level 0 = opening) plus the heat that
 * produces the side champion (whose advancer flows to the grand final).
 *
 * Reduction rules after the opening wave:
 *   q=1 → side champion is the opening survivor (no further heats).
 *   q=2 → one 1v1 → champion.
 *   q=3 → one wave-2 3p→2 (the no-bye way to reduce 3) → 2 → one 1v1 → champion.
 *         This is the documented 9/10/11 heavy-side exception.
 *   q=4 → two 1v1 → 2 → one 1v1 → champion.
 */
export function buildSideTree(
  players: string[],
  side: "left" | "right",
  band: Band,
): { levels: Heat[][]; championHeat: Heat } {
  const p = players.length;
  const mix = solveOpening(p, band.s);

  // ── Level 0: opening wave ──────────────────────────────────────────────────
  const opening: Heat[] = [];
  let idx = 0;
  const pushHeat = (size: number, advancerCount: number) => {
    opening.push(newHeat(side, 0, opening.length, size, advancerCount));
  };
  for (let i = 0; i < mix.x; i++) {
    pushHeat(2, 1);
    const h = opening[opening.length - 1]!;
    h.playerIds[0] = players[idx++]!;
    h.playerIds[1] = players[idx++]!;
  }
  for (let i = 0; i < mix.g; i++) {
    pushHeat(3, 2);
    const h = opening[opening.length - 1]!;
    h.playerIds[0] = players[idx++]!;
    h.playerIds[1] = players[idx++]!;
    h.playerIds[2] = players[idx++]!;
  }
  for (let i = 0; i < mix.h; i++) {
    pushHeat(3, 1);
    const h = opening[opening.length - 1]!;
    h.playerIds[0] = players[idx++]!;
    h.playerIds[1] = players[idx++]!;
    h.playerIds[2] = players[idx++]!;
  }
  const levels: Heat[][] = [opening];

  // ── Subsequent levels: reduce survivors q → 1 ───────────────────────────────
  let q = mix.q;
  let level = 1;
  while (q > 1) {
    if (q === 3) {
      // The single no-bye way to reduce 3 survivors: one 3p→2 (wave-2 exception).
      const heat = newHeat(side, level, 0, 3, 2);
      linkInto(levels[level - 1]!, [heat]);
      levels.push([heat]);
      q = 2;
      level++;
    } else {
      // q even: q/2 1v1 heats.
      const nextHeats: Heat[] = [];
      for (let i = 0; i < q / 2; i++) {
        nextHeats.push(newHeat(side, level, i, 2, 1));
      }
      linkInto(levels[level - 1]!, nextHeats);
      levels.push(nextHeats);
      q = q / 2;
      level++;
    }
  }

  const lastLevel = levels[levels.length - 1]!;
  const championHeat = lastLevel[lastLevel.length - 1]!;
  return { levels, championHeat };
}

/**
 * Link every advancer from `prevHeats` into consecutive slots of `nextHeats`.
 * Each prev heat places all of its `advancerCount` advancers into a single
 * downstream heat (they never split across heats); once a downstream heat is
 * full, the next prev heat flows into the following downstream heat.
 *
 * This sets `prevHeat.nextHeatId` / `nextHeatSlot` so winners flow into fixed
 * downstream slots on resolve.
 */
function linkInto(prevHeats: Heat[], nextHeats: Heat[]): void {
  let nextIdx = 0;
  let slotInNext = 0;
  for (const ph of prevHeats) {
    // Defensive: if the current downstream heat cannot accept this heat's
    // advancers at the current offset, advance to the next downstream heat.
    while (
      nextIdx < nextHeats.length &&
      slotInNext + ph.advancerCount > nextHeats[nextIdx]!.playerIds.length
    ) {
      nextIdx++;
      slotInNext = 0;
    }
    const target = nextHeats[nextIdx];
    if (!target) break; // should not happen for well-formed trees
    ph.nextHeatId = target.id;
    ph.nextHeatSlot = slotInNext;
    slotInNext += ph.advancerCount;
    if (slotInNext >= target.playerIds.length) {
      nextIdx++;
      slotInNext = 0;
    }
  }
}

/** Find a heat by id anywhere in the bracket. */
export function findHeat(state: BracketState, heatId: string): Heat | undefined {
  for (const round of state.rounds) {
    for (const heat of round.heats) {
      if (heat.id === heatId) return heat;
    }
  }
  return undefined;
}

/**
 * Build the full fixed-tree bracket for `playerIds` (2..20 players).
 * Precomputes every heat, side, level, slot, and `nextHeatId`/`nextHeatSlot`
 * up front so the entire tree is visible from the moment it is created.
 *
 * @param playerIds  Session ids of entrants (2..20).
 * @param seed       Seed for the random draw (use a stable per-event seed).
 */
export function buildFixedBracket(playerIds: string[], seed: number): BracketState {
  const N = playerIds.length;
  const band = chooseBand(N);
  const state = new BracketState();
  state.heatSize = 3; // opening waves may use 3-player heats; later waves are 1v1
  state.advanceCount = 1;
  state.totalWaves = band.targetWaves;
  state.currentRound = 0;
  state.seed = seed; // server-only; not replicated

  const shuffled = seededShuffle([...playerIds], seed);
  const allHeats: Heat[] = [];

  if (N === 2) {
    // Direct grand final; both players pre-placed.
    const gf = newHeat("center", 0, 0, 2, 1);
    gf.playerIds[0] = shuffled[0]!;
    gf.playerIds[1] = shuffled[1]!;
    allHeats.push(gf);
  } else if (N === 3) {
    // Single 3p→2 qualifier → grand final (no left/right split).
    const qualifier = newHeat("center", 0, 0, 3, 2);
    qualifier.playerIds[0] = shuffled[0]!;
    qualifier.playerIds[1] = shuffled[1]!;
    qualifier.playerIds[2] = shuffled[2]!;
    const gf = newHeat("center", 1, 0, 2, 1);
    qualifier.nextHeatId = gf.id;
    qualifier.nextHeatSlot = 0; // fills slots 0 and 1
    allHeats.push(qualifier, gf);
  } else {
    const { left, right } = splitSides(shuffled);
    const leftTree = buildSideTree(left, "left", band);
    const rightTree = buildSideTree(right, "right", band);

    const gfLevel = band.targetWaves - 1;
    const gf = newHeat("center", gfLevel, 0, 2, 1);
    // Each side champion flows into the grand final at its slot.
    leftTree.championHeat.nextHeatId = gf.id;
    leftTree.championHeat.nextHeatSlot = 0;
    rightTree.championHeat.nextHeatId = gf.id;
    rightTree.championHeat.nextHeatSlot = 1;

    for (const level of leftTree.levels) for (const h of level) allHeats.push(h);
    for (const level of rightTree.levels) for (const h of level) allHeats.push(h);
    allHeats.push(gf);
  }

  // ── Emit one BracketRound per synchronous wave ──────────────────────────────
  // Order within a wave: left (by slot), right (by slot), then center.
  for (let w = 0; w < band.targetWaves; w++) {
    const round = new BracketRound();
    round.waveIndex = w;
    round.status = w === 0 ? "in_progress" : "pending";
    const inWave = allHeats
      .filter((h) => h.level === w)
      .sort((a, b) => sideOrder(a.side) - sideOrder(b.side) || a.slot - b.slot);
    for (const h of inWave) round.heats.push(h);
    state.rounds.push(round);
  }

  return state;
}

function sideOrder(side: "left" | "right" | "center"): number {
  return side === "left" ? 0 : side === "right" ? 1 : 2;
}

/** A finisher submitted for resolution. */
export interface Finisher {
  playerId: string;
  score: number;
  /** When true, lower scores rank better (e.g. race time). Read per-heat. */
  lowerIsBetter?: boolean;
}

/**
 * Resolve a fixed-tree heat: rank finishers with the shared tie-aware ranking
 * helper, pick the top `advancerCount` (breaking cutoff ties deterministically
 * with a seeded RNG keyed on the bracket seed + heat id), set `status=complete`,
 * and push each advancer into its precomputed downstream slot. When the resolved
 * heat is the grand final (no `nextHeatId`), set `state.championId`.
 *
 * Same `(playerIds, seed)` → identical tree; same `(heat, seed, scores)` → same
 * advancers, eliminating the S11 "iteration order decides" bug.
 */
export function resolveHeatFixed(
  state: BracketState,
  heatId: string,
  orderedFinishers: Finisher[],
): void {
  const heat = findHeat(state, heatId);
  if (!heat) return;
  if (heat.advancerCount < 1) return;

  const ascending = orderedFinishers[0]?.lowerIsBetter ?? false;
  // Deterministic tiebreak seed: bracket seed XOR'd with a stable hash of heatId.
  const tieSeed = (state.seed ^ stringSeed(heatId)) >>> 0;
  const advancers = pickTopN(
    orderedFinishers,
    (f) => f.score,
    heat.advancerCount,
    tieSeed,
    { ascending },
  );

  heat.advancingIds.clear();
  for (const a of advancers) heat.advancingIds.push(a.playerId);
  heat.status = "complete";

  if (heat.nextHeatId) {
    const down = findHeat(state, heat.nextHeatId);
    if (down) {
      for (let i = 0; i < advancers.length; i++) {
        const slot = heat.nextHeatSlot + i;
        if (slot >= 0 && slot < down.playerIds.length) {
          down.playerIds[slot] = advancers[i]!.playerId;
        }
      }
    }
  } else {
    // Grand final: crown the champion.
    state.championId = advancers[0]?.playerId ?? "";
  }
}

/**
 * True when every heat in wave `waveIndex` is `complete`. A wave must be fully
 * complete before the next wave reveals — heats at the same level run
 * synchronously.
 */
export function isWaveComplete(state: BracketState, waveIndex: number): boolean {
  const round = state.rounds[waveIndex];
  if (!round) return false;
  if (round.heats.length === 0) return false;
  return round.heats.every((h) => h.status === "complete");
}

/**
 * Advance to the next synchronous wave once the current one is fully complete.
 * Sets `championId` when the grand final completes. No-op if the current wave
 * is not yet complete or the tournament is already finished.
 */
export function advanceWave(state: BracketState): void {
  if (state.currentRound >= state.totalWaves) return;
  if (!isWaveComplete(state, state.currentRound)) return;

  state.rounds[state.currentRound]!.status = "complete";

  if (state.currentRound === state.totalWaves - 1) {
    // Grand final wave just completed — champion already set by resolveHeatFixed.
    return;
  }

  state.currentRound++;
  if (state.rounds[state.currentRound]) {
    state.rounds[state.currentRound]!.status = "in_progress";
  }
}
