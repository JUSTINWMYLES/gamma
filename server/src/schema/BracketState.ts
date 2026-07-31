/**
 * server/src/schema/BracketState.ts
 *
 * Bracket state for single-elimination tournaments with variable heat sizes.
 *
 * Supports:
 *   - Classic 1v1 matches (heatSize=2, advanceCount=1)
 *   - Multi-player heats (heatSize=3 or 4, advanceCount=1 or 2)
 *   - Byes for uneven player counts (legacy round-by-round builder)
 *   - Fixed-tree March Madness brackets (buildFixedBracket) for 2-20 players,
 *     with left/right sides converging into a centered grand final.
 *
 * Server builds and advances this; all clients see it via Schema replication.
 */

import { Schema, type, ArraySchema } from "@colyseus/schema";

/**
 * A single heat (match) within a bracket round.
 *
 * For 1v1: playerIds has 2 entries, advancingIds has 1 (the winner).
 * For multi-player: playerIds has 2-4 entries, advancingIds has 1-2 top finishers.
 * For byes (legacy builder): playerIds has 1 entry, advancingIds is set
 * immediately, status is "complete".
 *
 * Fixed-tree fields (`side`, `level`, `slot`, `nextHeatId`, `nextHeatSlot`,
 * `advancerCount`) are populated by `buildFixedBracket` and are additive —
 * the legacy round-by-round builder simply leaves them at their defaults.
 */
export class Heat extends Schema {
  @type("string") id: string = "";

  /** All player session IDs competing in this heat. */
  @type(["string"]) playerIds = new ArraySchema<string>();

  /**
   * Session IDs of players who advanced from this heat.
   * Empty until heat is resolved. Populated by the game plugin after scoring.
   */
  @type(["string"]) advancingIds = new ArraySchema<string>();

  @type("string") status: "pending" | "in_progress" | "complete" = "pending";

  // ── Fixed-tree placement (populated by buildFixedBracket) ───────────────────
  /** Which side of the TV bracket this heat belongs to. */
  @type("string") side: "left" | "right" | "center" = "left";
  /** Bracket level / synchronous wave index (0 = opening wave). */
  @type("number") level: number = 0;
  /** Position within the side at this level (TV ordering). */
  @type("number") slot: number = 0;
  /** Id of the downstream heat this heat's winner(s) flow into. "" for the grand final's winner. */
  @type("string") nextHeatId: string = "";
  /** Starting entrant index of `nextHeatId` to fill (advancers fill consecutive slots). */
  @type("number") nextHeatSlot: number = 0;
  /** How many players advance from this heat: 1 for 1v1 / 3p→1, 2 for 3p→2. */
  @type("number") advancerCount: number = 1;
}

export class BracketRound extends Schema {
  @type([Heat]) heats = new ArraySchema<Heat>();

  /** Synchronous wave index this round represents (0 = opening wave). */
  @type("number") waveIndex: number = 0;
  /** Round status — mirrors wave lifecycle (pending → in_progress → complete). */
  @type("string") status: "pending" | "in_progress" | "complete" = "pending";
}

export class BracketState extends Schema {
  @type([BracketRound]) rounds = new ArraySchema<BracketRound>();
  @type("number") currentRound: number = 0;

  /** Max players per heat for this bracket (2, 3, or 4). Legacy round-by-round field. */
  @type("number") heatSize: number = 2;

  /** How many players advance from each heat (1 or 2). Legacy round-by-round field. */
  @type("number") advanceCount: number = 1;

  // ── Fixed-tree metadata ─────────────────────────────────────────────────────
  /** Total number of synchronous waves in the bracket (band target). */
  @type("number") totalWaves: number = 0;
  /** Session id of the bracket champion; set when the grand final completes. */
  @type("string") championId: string = "";

  /**
   * Seed used to build the fixed tree. NOT a @type field — server-only, used by
   * `resolveHeatFixed` for the deterministic advancement tiebreak so the same
   * heat+seed always picks the same advancer. Lives in memory only; not
   * replicated to clients.
   */
  seed: number = 0;
}

// ── Backward-compatible aliases ───────────────────────────────────────────────
// TapSpeed and other 1v1 games reference "Match" — alias it to Heat so existing
// code continues to work without changes.

/** @deprecated Use `Heat` instead. Alias kept for backward compatibility. */
export const Match = Heat;
export type Match = Heat;