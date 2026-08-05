export interface TapSpeedMultiCountsPlayer {
  playerId: string;
  taps: number;
}

/** Live-count payload. 1v1 matches use `player1Id/player2Id`; multi (3-player)
 * heats use the `players[]` array. Both are broadcast on the `tap_counts`
 * channel, so the client must accept either shape. */
export interface TapSpeedCountsPayload {
  matchId: string;
  player1Id?: string;
  player1Taps?: number;
  player2Id?: string;
  player2Taps?: number;
  players?: TapSpeedMultiCountsPlayer[];
}

export function resolveTapSpeedEndsAt(
  durationMs: number,
  endsAt?: number,
  now: number = Date.now(),
): number {
  return typeof endsAt === "number" ? endsAt : now + durationMs;
}

export function getTapSpeedTimeRemainingSecs(
  endsAt: number,
  now: number = Date.now(),
): number {
  return Math.max(0, (endsAt - now) / 1000);
}

export function getTapSpeedPerspectiveCounts(
  meId: string | undefined,
  payload: TapSpeedCountsPayload,
): { myTaps: number; opponentTaps: number } | null {
  if (payload.players) {
    // Multi (3-player) heat: my count plus the current leader of the others.
    const me = payload.players.find((p) => p.playerId === meId);
    if (!me) return null;
    const rivals = payload.players
      .filter((p) => p.playerId !== meId)
      .sort((a, b) => b.taps - a.taps);
    return {
      myTaps: Math.max(0, me.taps),
      opponentTaps: rivals.length > 0 ? Math.max(0, rivals[0].taps) : 0,
    };
  }

  if (meId === payload.player1Id) {
    return {
      myTaps: Math.max(0, payload.player1Taps ?? 0),
      opponentTaps: Math.max(0, payload.player2Taps ?? 0),
    };
  }

  if (meId === payload.player2Id) {
    return {
      myTaps: Math.max(0, payload.player2Taps ?? 0),
      opponentTaps: Math.max(0, payload.player1Taps ?? 0),
    };
  }

  return null;
}

export interface TapSpeedPlayerCount {
  playerId: string;
  taps: number;
}

/** Extract a `{ playerId, taps }[]` roster from either the 1v1 or the multi
 * `tap_counts` / `tap_match_end` shapes, for the TV's multi-heat rendering. */
export function getTapSpeedPlayerCounts(payload: TapSpeedCountsPayload): TapSpeedPlayerCount[] {
  if (payload.players) {
    return payload.players.map((p) => ({ playerId: p.playerId, taps: p.taps }));
  }
  const out: TapSpeedPlayerCount[] = [];
  if (payload.player1Id) out.push({ playerId: payload.player1Id, taps: payload.player1Taps ?? 0 });
  if (payload.player2Id) out.push({ playerId: payload.player2Id, taps: payload.player2Taps ?? 0 });
  return out;
}
