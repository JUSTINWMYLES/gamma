/**
 * server/tests/helpers/gammaRoomHarness.ts
 *
 * Tests build GammaRoom instances with `Object.create(GammaRoom.prototype)`
 * to avoid booting Colyseus. That skips the class field initialisers, so this
 * helper installs every per-instance collection GammaRoom relies on. Keep it
 * in sync with the instance fields declared in `src/rooms/GammaRoom.ts`.
 */
import { GammaRoom } from "../../src/rooms/GammaRoom";

export function initGammaRoomFields<T extends object>(room: T): T {
  const r = room as Record<string, unknown>;
  const defaults: Record<string, () => unknown> = {
    game: () => null,
    viewScreenSessionIds: () => new Set<string>(),
    pendingReconnects: () => new Map(),
    messageRateMap: () => new Map(),
    controlRateMap: () => new Map(),
    roundStateRequestAt: () => new Map(),
    customizeLastAt: () => new Map(),
    _slotCleanupTimers: () => new Map(),
    _reclaimKeys: () => new Map(),
    _bannedNames: () => new Set<string>(),
    _bannedKeys: () => new Set<string>(),
    _rejectLog: () => ({ windowStart: 0, count: 0, suppressed: 0 }),
    _selectedGameRounds: () => ({ min: 1, max: 10 }),
    _matchModeBeforeGame: () => null,
    _startInProgress: () => false,
    activeGameRunId: () => 0,
    gameSessionSpan: () => null,
    _movedTo: () => null,
    _handoffInProgress: () => false,
    _handoffPhaseSeen: () => ({ phase: "", since: 0 }),
    _parkedPlayers: () => new Map(),
    _returnedIds: () => new Map(),
    _ownerKey: () => null,
    _inputSeq: () => new Map(),
    _emptyRoomHold: () => null,
    _handoffRestoreHold: () => false,
  };
  for (const [key, make] of Object.entries(defaults)) {
    if (!(key in r) || r[key] === undefined) r[key] = make();
  }
  return room;
}

/** A GammaRoom with all instance fields set, but no Colyseus runtime. */
export function createBareGammaRoom(): any {
  return initGammaRoomFields(Object.create(GammaRoom.prototype));
}
