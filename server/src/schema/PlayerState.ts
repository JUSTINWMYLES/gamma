/**
 * server/src/schema/PlayerState.ts
 *
 * Colyseus Schema for a single connected player.
 * Replicated to all clients on every change.
 */

import { Schema, type } from "@colyseus/schema";

export class PlayerState extends Schema {
  /** Colyseus session ID — stable across reconnects via the reconnect token. */
  @type("string") id: string = "";

  /** Display name chosen on the join screen. */
  @type("string") name: string = "";

  /** Cumulative score across all rounds. */
  @type("number") score: number = 0;

  /** Whether the player has tapped the "Ready" button in the lobby. */
  @type("boolean") isReady: boolean = false;

  /** True while the WebSocket session is open. */
  @type("boolean") isConnected: boolean = true;

  /** Epoch ms when the current disconnect window started. Zero while connected. */
  @type("number") disconnectedAt: number = 0;

  /**
   * RES-02: the player dropped for longer than the reconnect grace while a
   * game was running and has since come back. Their slot (score, icon) is
   * theirs again, but the round in progress was already settled without them,
   * so they sit it out and join in from the next round. Cleared by BaseGame
   * at the start of every round and when the room returns to the lobby.
   */
  @type("boolean") sittingOut: boolean = false;

  /** True once the player has been eliminated in the current game. */
  @type("boolean") isEliminated: boolean = false;

  /** Bracket seed — set at game start when matchMode is 1v1_bracket. */
  @type("number") bracketSeed: number = -1;

  /** Opponent session ID for the current 1v1 match. Empty string when FFA. */
  @type("string") currentMatchOpponentId: string = "";

  /**
   * The player's team for this game, set by team games (Word Build's "Team A",
   * a Bird Flight bird's name). Teammates share it, so game over can announce
   * a team win instead of a tie between players. Empty when not on a team.
   */
  @type("string") teamName: string = "";

  // ── Player customization (icon / avatar) ──────────────────────────────────
  /** Selected emoji for the player's icon circle. */
  @type("string") iconEmoji: string = "";

  /** Short text label for the player's icon (1-3 chars, e.g. initials). */
  @type("string") iconText: string = "";

  /** Background color for the player's icon circle (Tailwind-compatible hex). */
  @type("string") iconBgColor: string = "";

  /** Structured custom icon designer payload (JSON string). */
  @type("string") iconDesign: string = "";

  /** Microphone permission state captured in the lobby. */
  @type("string") micPermission: "unknown" | "granted" | "denied" = "unknown";

  /** Motion/orientation permission state captured in the lobby. */
  @type("string") motionPermission: "unknown" | "granted" | "denied" = "unknown";
}
