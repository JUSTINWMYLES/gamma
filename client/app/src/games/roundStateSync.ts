/**
 * client/app/src/games/roundStateSync.ts
 *
 * Shared reconnect convention (audit theme #1): a game component that derives
 * its phone/TV UI from one-shot broadcasts (e.g. `fire_round_start`,
 * `window_start`, `duel_start`, `round_start`) can call `requestRoundState`
 * on mount. If the player (re)joined mid-round, the server's
 * `sendRoundStateSync` re-sends the current round state to that client so it
 * doesn't sit in a "waiting" state for the rest of the round.
 *
 * The message is routed through the existing `game_input` channel and is
 * exempted from the server's input rate limiter (see GammaRoom).
 */
import type { Room } from "colyseus.js";

/**
 * Ask the server for the current round's state. Safe to call on every mount —
 * games that don't implement `sendRoundStateSync` simply ignore it, and the
 * server ignores it outside an active round.
 */
export function requestRoundState(room: Room): void {
  room.send("game_input", { action: "request_round_state" });
}
