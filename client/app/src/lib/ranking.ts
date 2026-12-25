/**
 * client/app/src/lib/ranking.ts
 *
 * Standard-competition ranking ("1224") for client display, mirroring the
 * server's `rankWithTies`. Tied players share a rank and the next rank skips
 * by the tie count (e.g. scores 10,10,5 → ranks 1,1,3).
 *
 * `sortedPlayers` MUST be sorted by score descending.
 */
import type { PlayerState } from "../../../shared/types";

/** Standard-competition rank of the player at `index` (1-based). */
export function displayRank(sortedPlayers: PlayerState[], index: number): number {
  const score = sortedPlayers[index]?.score ?? 0;
  let rank = 1;
  for (const p of sortedPlayers) {
    if (p.score > score) rank++;
  }
  return rank;
}

/** Standard-competition rank of a specific player, or 0 if not found. */
export function rankOf(sortedPlayers: PlayerState[], playerId: string | undefined): number {
  const index = sortedPlayers.findIndex((p) => p.id === playerId);
  return index >= 0 ? displayRank(sortedPlayers, index) : 0;
}
/**
 * The winning team's name when everyone sharing the top score is on one team
 * (team games put the team's points on every member, so teammates always tie).
 * Null for a solo win or a tie between players on different teams.
 */
export function teamWinName(sortedPlayers: PlayerState[]): string | null {
  if (sortedPlayers.length < 2) return null;
  const top = sortedPlayers[0].score;
  const winners = sortedPlayers.filter((p) => p.score === top);
  const team = winners[0].teamName ?? "";
  if (winners.length < 2 || !team || winners.some((p) => (p.teamName ?? "") !== team)) return null;
  return team;
}
