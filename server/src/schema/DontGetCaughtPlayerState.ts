/**
 * server/src/schema/DontGetCaughtPlayerState.ts
 *
 * Colyseus Schema for registry-14 (Don't Get Caught) per-player game state.
 * Replicated via `RoomState.dgcPlayers` (keyed by player sessionId) — these
 * fields are only meaningful while registry-14 is active, so they live here
 * instead of leaking onto the global PlayerState shared by every game (Q9).
 */

import { Schema, type } from "@colyseus/schema";

export class DontGetCaughtPlayerState extends Schema {
  /** World-space X position (tile units). */
  @type("number") x: number = 0;
  /** World-space Y position (tile units). */
  @type("number") y: number = 0;
  /** True when any guard has LOS on this player. */
  @type("boolean") isDetected: boolean = false;
  /** Detection meter 0–100. Reaches 100 → caught. */
  @type("number") detectionMeter: number = 0;
  /** Number of times caught this round. */
  @type("number") timesCaught: number = 0;
  /**
   * Stable map colour (index into the client's 12-colour player palette).
   * Assigned once per game in `onLoad` and carried with this object across a
   * reconnect, so a refresh never recolours anyone on the TV (P4/P5).
   */
  @type("number") colorIndex: number = 0;
  /** Coins picked up this round (+10 each at round end, P7). */
  @type("number") coins: number = 0;
}
