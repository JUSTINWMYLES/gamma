import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import {
  buildBracket,
  advanceBracket,
  estimateBracketRounds,
  getMatchPlayers,
  resolveHeat1v1,
} from "../../utils/bracket";
import { BracketState, Heat } from "../../schema/BracketState";
import { seededShuffle, stringSeed } from "../../utils/rng";
import {
  OrientationSnapshot,
  isCalibrationPose,
  isFalseStartPose,
  normalizeOrientation,
  pickDeterministicWinner,
  pickSteadyHoldMs,
  validateShotPose,
} from "./westernStandoffLogic";

const MATCH_PREVIEW_MS = 10_000;
const CALIBRATION_TIMEOUT_MS = 20_000;
const PACE_COUNTDOWN_SECONDS = 3;
/**
 * After the three paces a seeded "Steady…" hold of 1–3.5 s keeps the draw
 * from landing on a beat players can pre-empt. Clients are never told how
 * long it is.
 */
export const STEADY_MIN_MS = 1_000;
export const STEADY_MAX_MS = 3_500;
const LIVE_DUEL_TIMEOUT_MS = 12_000;
const LIVE_TICK_MS = 200;
const INTER_MATCH_DELAY_MS = 3_000;
const BRACKET_ROUND_DELAY_MS = 4_000;
const MATCH_RESULT_DELAY_MS = 4_000;
/** Points on the same scale as Tap Speed's bracket so the game counts in a playlist. */
export const MATCH_WIN_POINTS = 100;
export const BYE_POINTS = 50;
export const CHAMPION_BONUS = 200;
export const RUNNER_UP_BONUS = 100;
/** The champion screen stays up this long before the scoreboard. */
export const CHAMPION_REVEAL_MS = 6_000;
const SKIP_NOTICE_MS = 4_000;
const ROUND_COUNTDOWN_MS = 3_000;
const INITIAL_CLIENT_MOUNT_BUFFER_MS = 1_200;
const BRACKET_INIT_DELAY_MS = 1_000;
/**
 * G44-1: a duelist without a usable motion sensor locks in "blind" and may
 * fire without the turn/aim pose check — but only once this handicap has
 * elapsed after the draw, so it is a disadvantage rather than a shortcut.
 */
export const NO_MOTION_HANDICAP_MS = 2_000;
const NO_MOTION_BASELINE: OrientationSnapshot = { alpha: 0, beta: 0, gamma: 90 };
/**
 * G44-3: inside a 12 s duel the 30 s reconnect grace is meaningless — a
 * duelist disconnected for longer than this forfeits to a present opponent.
 */
export const DUEL_DISCONNECT_GRACE_MS = 6_000;
/**
 * "Who wins?": a spectator (anyone not in the duel, eliminated players
 * included) who calls the winner before "Steady…" scores this. It is a tenth
 * of a duel win, so picks keep the crowd busy without outweighing the bracket:
 * even a perfect caller who sits out all 14 other duels of a 16-player
 * bracket banks 140, less than a player who wins two duels.
 */
export const PICK_BONUS = 10;
/** Flood guard: pick changes accepted per spectator per duel. */
export const MAX_PICK_CHANGES = 20;
/**
 * False start (turning before the draw). After the first report the server
 * waits this long for the other duelist's report: both inside it is a double
 * false start (no strike, just a restart).
 */
export const FALSE_START_WINDOW_MS = 400;
/** The "False start!" beat before the "Steady…" hold restarts. */
export const FALSE_START_PAUSE_MS = 3_000;
/** False starts by one duelist in one duel that lose it. */
export const FALSE_STARTS_TO_LOSE = 2;
/**
 * Double false starts don't add strikes, so they could repeat forever; this
 * many in one duel settle it with the seeded tiebreak instead.
 */
export const MAX_DOUBLE_FALSE_STARTS = 3;

type MatchStage = "preview" | "calibrating" | "countdown" | "steady" | "foul" | "live" | "resolved";
type MatchResolutionReason = "shot" | "disconnect" | "timeout" | "foul";
type PickSide = 1 | 2;
/** How a pre-draw hold (paces or "Steady…") ended. */
type PreDrawResult = "elapsed" | "foul" | "ended";

interface FalseStartPayload {
  matchId: string;
  /** Who turned early (both ids for a double false start). */
  offenderIds: string[];
  double: boolean;
  /** False starts so far this duel, per duelist id. */
  strikes: Record<string, number>;
  /** Time until "Steady…" restarts. */
  restartInMs: number;
  strikesToLose: number;
  isPractice: boolean;
}

interface MatchState {
  matchId: string;
  player1Id: string;
  player2Id: string;
  bracketRound: number;
  isPractice: boolean;
  stage: MatchStage;
  calibrations: Map<string, OrientationSnapshot>;
  readyPlayerIds: Set<string>;
  drawAt: number;
  ended: boolean;
  winnerId: string;
  loserId: string;
  shooterId: string;
  reactionMs: number;
  resolutionReason: MatchResolutionReason | "";
  timeoutSeed: number;
  /** Epoch ms when the current stage's timer runs out (resync sends the remainder). */
  stageEndsAt: number;
  /** Duelists who locked in without a motion sensor (G44-1). */
  noMotionPlayerIds: Set<string>;
  /** Spectator "Who wins?" picks: spectator id → side (1 = player1, 2 = player2). */
  picks: Map<string, PickSide>;
  pickChanges: Map<string, number>;
  /** Picks lock when the duel first leaves the paces ("Steady…" or a false start). */
  picksLocked: boolean;
  /** False starts per duelist this duel. */
  fouls: Map<string, number>;
  doubleFouls: number;
  /** "Steady…" restarts after false starts (seeds each new hold). */
  steadyRestarts: number;
  /** Open while the server waits for the other duelist's false-start report. */
  foulWindow: { reporterIds: Set<string> } | null;
  /** The last false-start verdict (replayed to a phone/TV that resyncs during the pause). */
  lastFalseStart: FalseStartPayload | null;
  /** Who false-started when the duel was decided on false starts. */
  foulIds: string[];
}

interface MatchOutcome {
  winnerId: string;
  loserId: string;
  shooterId: string;
  reactionMs: number;
  reason: MatchResolutionReason;
  isPractice: boolean;
  foulIds?: string[];
}

/** Raw `game_input` payload — every field is untrusted. */
interface WesternStandoffInput {
  action?: unknown;
  alpha?: unknown;
  beta?: unknown;
  gamma?: unknown;
  noMotion?: unknown;
  side?: unknown;
}

interface DuelOptions {
  matchId: string;
  player1Id: string;
  player2Id: string;
  player1Name: string;
  player2Name: string;
  bracketRound: number;
  isPractice: boolean;
}

/** Re-key a sessionId-keyed map entry after a reconnect. */
function moveKey<V>(map: Map<string, V>, oldId: string, newId: string): void {
  if (!map.has(oldId)) return;
  const value = map.get(oldId) as V;
  map.delete(oldId);
  map.set(newId, value);
}

/** Deep-copy JSON-like data, rewriting every string value equal to `oldId`. */
function replaceIdDeep<T>(value: T, oldId: string, newId: string): T {
  if (typeof value === "string") return (value === oldId ? newId : value) as T;
  if (Array.isArray(value)) return value.map((item) => replaceIdDeep(item, oldId, newId)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = replaceIdDeep(item, oldId, newId);
    }
    return out as T;
  }
  return value;
}

export default class WesternStandoffGame extends BaseGame {
  static override requiresTV = true;
  static override supportsBracket = true;
  static override defaultRoundCount = 1;
  static override minRounds = 1;
  static override maxRounds = 1;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "some";
  static override requiresSameRoom = true;
  // GX-07: matches the client catalog (2–16 duelists).
  static override minPlayers = 2;
  static override maxPlayers = 16;

  private currentMatch: MatchState | null = null;
  private bracketSeed = 0;
  /** G44-2: heats whose advancers have already been awarded their point. */
  private scoredHeatIds = new Set<string>();

  /** GX-02 snapshot pieces replayed to a (re)joining phone or TV. */
  private bracketInitPayload: { totalPlayers: number; totalRounds: number } | null = null;
  private lastAdvancePayload: { newRound: number; remainingPlayers: number } | null = null;
  /** Latest non-duel broadcast (match result, tournament complete, skip). */
  private tailSnapshot: { type: string; payload: unknown } | null = null;

  private liveMonitorInterval: ReturnType<typeof setInterval> | null = null;
  private liveResolutionTimeout: ReturnType<typeof setTimeout> | null = null;
  private matchResolve: (() => void) | null = null;
  private calibrationResolve: (() => void) | null = null;
  /** Ends the current paces / "Steady…" hold early (false start, teardown). */
  private preDrawAbort: ((result: PreDrawResult) => void) | null = null;
  private extraTimeouts: ReturnType<typeof setTimeout>[] = [];
  private extraIntervals: ReturnType<typeof setInterval>[] = [];
  /**
   * RES-02: players who dropped out and came back, sitting out until the
   * next duel starts. They then take part again: in their own duel if the
   * bracket still holds one for them, otherwise as a spectator who picks.
   */
  private returningIds = new Set<string>();

  protected override async onLoad(): Promise<void> {
    // GX-06: never reset `score` here — the room owns cumulative scores.
    for (const player of this.room.state.players.values()) {
      player.isReady = false;
      player.isEliminated = false;
      player.currentMatchOpponentId = "";
    }

    this.room.state.gameConfig.matchMode = "1v1_bracket";
    this.scoredHeatIds.clear();
    this.bracketInitPayload = null;
    this.lastAdvancePayload = null;
    this.tailSnapshot = null;

    const playerIds = this._activePlayers().map((player) => player.id);
    // G44-4: seeded from the room, not Date.now(), so a draw is reproducible.
    this.bracketSeed = stringSeed(`${this.seedPrefix}:standoff:${playerIds.join(",")}`);
    this.room.state.bracket = buildBracket(playerIds, this.bracketSeed);
  }

  protected override async runRounds(): Promise<void> {
    this.room.state.currentRound = 0;
    this.room.state.roundDurationSecs = Math.ceil(MATCH_PREVIEW_MS / 1000);

    this.setPhase("countdown");
    await this.delay(ROUND_COUNTDOWN_MS);
    if (this.isCancelled()) return;

    this.setPhase("in_round");
    await this.delay(INITIAL_CLIENT_MOUNT_BUFFER_MS);
    if (this.isCancelled()) return;

    const activePlayers = this._activePlayers();

    if (activePlayers.length < 2) {
      this._broadcastTail("round_skipped", { reason: "Not enough connected players (need 2+)" });
      this.room.state.isPracticeRound = false;
      // Let the "Round Skipped" notice be read before the scoreboard
      // replaces the game screen (it used to vanish in the same tick).
      await this.delay(SKIP_NOTICE_MS);
      if (this.isCancelled()) return;
      this.setPhase("scoreboard");
      await this.delay(6000);
      return;
    }

    this.bracketInitPayload = {
      totalPlayers: activePlayers.length,
      totalRounds: estimateBracketRounds(activePlayers.length, 2, 1),
    };
    this.broadcast("standoff_bracket_init", this.bracketInitPayload);

    await this.delay(BRACKET_INIT_DELAY_MS);
    if (this.isCancelled()) return;

    if (this.hasPracticeRound()) {
      await this._runPracticeDuel();
      if (this.isCancelled()) return;
      this.room.state.isPracticeRound = false;
    }

    const bracket = this.room.state.bracket;

    let bracketRunning = true;
    while (bracketRunning) {
      // G44-2: every advancement is worth a point — byes and forfeits too —
      // so the champion always finishes strictly ahead of the runner-up.
      this._scoreCompletedHeats();

      const currentBracketRound = bracket.rounds[bracket.currentRound];
      if (!currentBracketRound) {
        bracketRunning = false;
        break;
      }

      const pendingHeats = currentBracketRound.heats.filter((heat: Heat) => heat.status !== "complete");

      if (pendingHeats.length === 0) {
        const advancers: string[] = [];
        for (const heat of currentBracketRound.heats) {
          for (const playerId of heat.advancingIds) {
            if (playerId) advancers.push(playerId);
          }
        }

        if (advancers.length <= 1) {
          bracketRunning = false;
          break;
        }

        advanceBracket(bracket, this.bracketSeed);
        this._rebalanceByes(bracket);
        this.lastAdvancePayload = {
          newRound: bracket.currentRound + 1,
          remainingPlayers: advancers.length,
        };
        this.tailSnapshot = null;
        this.broadcast("standoff_bracket_round_advance", this.lastAdvancePayload);
        await this.delay(BRACKET_ROUND_DELAY_MS);
        continue;
      }

      for (const heat of pendingHeats) {
        // RES-03: if everyone dropped at once (venue Wi-Fi), wait for someone
        // to come back instead of settling duels by coin flip in an empty
        // room; a heat a drop forfeited meanwhile is already settled.
        await this.waitWhileNobodyConnected();
        if (this.isCancelled()) return;
        if (heat.status === "complete") continue;
        const [player1Id, player2Id] = getMatchPlayers(heat);

        const player1 = player1Id ? this.room.state.players.get(player1Id) : undefined;
        const player2 = player2Id ? this.room.state.players.get(player2Id) : undefined;

        // A player in this heat is permanently gone (reconnect grace expired).
        // Resolve the heat by forfeit instead of skipping it — skipping left the
        // heat pending, so pendingHeats never shrank and the while(true) loop
        // re-entered the same stale heat with no await between iterations,
        // pinning a CPU core in a synchronous infinite loop (S34).
        if (!player1 || !player2) {
          this._forfeitHeat(heat, !player1 ? player1Id : player2Id);
          continue;
        }

        this.room.state.currentRound = bracket.currentRound + 1;
        player1.currentMatchOpponentId = player2Id;
        player2.currentMatchOpponentId = player1Id;
        heat.status = "in_progress";

        const outcome = await this._runDuel({
          matchId: heat.id,
          player1Id,
          player2Id,
          player1Name: player1.name,
          player2Name: player2.name,
          bracketRound: bracket.currentRound + 1,
          isPractice: false,
        });

        if (this.isCancelled()) return;

        resolveHeat1v1(heat, outcome.winnerId);
        this._scoreCompletedHeats();

        const loser = this.room.state.players.get(outcome.loserId);
        if (loser) loser.isEliminated = true;

        player1.currentMatchOpponentId = "";
        player2.currentMatchOpponentId = "";
        this.currentMatch = null;

        await this.delay(MATCH_RESULT_DELAY_MS);

        const remaining = currentBracketRound.heats.filter((candidate: Heat) => candidate.status !== "complete");
        if (remaining.length > 0) {
          await this.delay(INTER_MATCH_DELAY_MS);
        }
      }
    }

    this._scoreCompletedHeats();

    const { championId, runnerUpId } = this._findChampion();
    if (championId) {
      this._addScore(championId, CHAMPION_BONUS);
      if (runnerUpId) this._addScore(runnerUpId, RUNNER_UP_BONUS);
      this._broadcastTail("standoff_tournament_complete", {
        championId,
        championName: this.room.state.players.get(championId)?.name ?? "Unknown",
        runnerUpId,
        runnerUpName: runnerUpId ? this.room.state.players.get(runnerUpId)?.name ?? "" : "",
        championBonus: CHAMPION_BONUS,
        runnerUpBonus: runnerUpId ? RUNNER_UP_BONUS : 0,
      });
      // The broadcast lands at once but the phase patch ~50 ms later, which
      // unmounted the champion screens before anyone saw them. Hold the reveal.
      this.room.state.isPracticeRound = false;
      await this.delay(CHAMPION_REVEAL_MS);
      if (this.isCancelled()) return;
    }

    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
    await this.delay(6000);
  }

  protected override async runRound(_round: number): Promise<void> {
    // Bracket-driven game; runRounds() owns the full flow.
  }

  protected override scoreRound(_round: number): void {
    // G44-4: points are applied live as each heat completes (see
    // _scoreCompletedHeats) so phones/TV show the standings during the bracket.
  }

  override handleInput(client: Client, data: unknown): void {
    const input = data as WesternStandoffInput;
    if (!input || typeof input.action !== "string") return;

    switch (input.action) {
      case "standoff_calibrate_done":
        this._handleCalibration(client, input);
        break;
      case "standoff_shoot":
        this._handleShoot(client, input);
        break;
      case "standoff_pick":
        this._handlePick(client, input);
        break;
      case "standoff_false_start":
        this._handleFalseStart(client, input);
        break;
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearLiveMonitor();
    this._clearLiveResolutionTimeout();
    for (const timeout of this.extraTimeouts) clearTimeout(timeout);
    for (const interval of this.extraIntervals) clearInterval(interval);
    this.extraTimeouts = [];
    this.extraIntervals = [];

    if (this.calibrationResolve) {
      const resolve = this.calibrationResolve;
      this.calibrationResolve = null;
      resolve();
    }

    if (this.preDrawAbort) {
      const abort = this.preDrawAbort;
      this.preDrawAbort = null;
      abort("ended");
    }

    if (this.matchResolve) {
      const resolve = this.matchResolve;
      this.matchResolve = null;
      resolve();
    }

    this.currentMatch = null;
    this.scoredHeatIds.clear();
    this.bracketInitPayload = null;
    this.lastAdvancePayload = null;
    this.tailSnapshot = null;
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    const match = this.currentMatch;
    if (match) {
      if (match.player1Id === oldId) match.player1Id = newId;
      if (match.player2Id === oldId) match.player2Id = newId;
      if (match.winnerId === oldId) match.winnerId = newId;
      if (match.loserId === oldId) match.loserId = newId;
      if (match.shooterId === oldId) match.shooterId = newId;

      const calibration = match.calibrations.get(oldId);
      if (calibration) {
        match.calibrations.delete(oldId);
        match.calibrations.set(newId, calibration);
      }

      if (match.readyPlayerIds.has(oldId)) {
        match.readyPlayerIds.delete(oldId);
        match.readyPlayerIds.add(newId);
      }

      if (match.noMotionPlayerIds.has(oldId)) {
        match.noMotionPlayerIds.delete(oldId);
        match.noMotionPlayerIds.add(newId);
      }

      // A spectator who reloads keeps their pick; a duelist keeps their strikes.
      moveKey(match.picks, oldId, newId);
      moveKey(match.pickChanges, oldId, newId);
      moveKey(match.fouls, oldId, newId);
      if (match.foulWindow?.reporterIds.delete(oldId)) match.foulWindow.reporterIds.add(newId);
      if (match.lastFalseStart) match.lastFalseStart = replaceIdDeep(match.lastFalseStart, oldId, newId);
      match.foulIds = match.foulIds.map((id) => (id === oldId ? newId : id));
    }

    // GX-08: cached result/champion payloads carry session ids too.
    if (this.tailSnapshot) {
      this.tailSnapshot = replaceIdDeep(this.tailSnapshot, oldId, newId);
    }

    this._replaceBracketPlayerId(oldId, newId);
    // RES-02: a returner still waiting for the next duel keeps their place.
    if (this.returningIds.delete(oldId)) this.returningIds.add(newId);
  }

  /**
   * RES-02: a player who dropped out came back under a new session id.
   * GammaRoom already gave them back their bracket places not yet played
   * (a duel not yet fought, or a win that puts them in the next round); a
   * heat forfeited when they dropped stays forfeited. They take part again
   * from the next duel (`_runDuel`). A returner this bracket never had (one
   * who joined between games) keeps watching until the game ends.
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    const bracket = this.room.state.bracket;
    let inBracket = false;
    for (const round of bracket?.rounds ?? []) {
      for (const heat of round.heats) {
        const ids = [...heat.playerIds, ...heat.advancingIds];
        if (ids.includes(previousId) || ids.includes(newId)) inBracket = true;
      }
    }
    if (inBracket) this.returningIds.add(newId);
  }

  /** RES-02: let returners take part again as a new duel starts. */
  private _readmitReturners(): void {
    for (const id of this.returningIds) {
      const player = this.room.state.players.get(id);
      if (player?.sittingOut) player.sittingOut = false;
    }
    this.returningIds.clear();
  }

  /**
   * M21 / GX-02 / G44-4: idempotent snapshot for a phone or TV that
   * (re)joined mid-tournament: bracket size, the latest round advance, then
   * either the live duel's current stage (with the REMAINING time, not the
   * full stage length) or the last result / champion announcement.
   * Duelists also get their saved calibration back so they can still fire.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round") return;

    if (this.bracketInitPayload) client.send("standoff_bracket_init", this.bracketInitPayload);
    if (this.lastAdvancePayload) client.send("standoff_bracket_round_advance", this.lastAdvancePayload);

    const match = this.currentMatch;
    if (!match || match.ended) {
      if (this.tailSnapshot) client.send(this.tailSnapshot.type, this.tailSnapshot.payload);
      return;
    }

    const now = Date.now();
    const remaining = (fullMs: number) =>
      match.stageEndsAt > 0 ? Math.max(0, match.stageEndsAt - now) : fullMs;

    client.send("standoff_match_preview", {
      matchId: match.matchId,
      player1Id: match.player1Id,
      player1Name: this.room.state.players.get(match.player1Id)?.name ?? "Unknown",
      player2Id: match.player2Id,
      player2Name: this.room.state.players.get(match.player2Id)?.name ?? "Unknown",
      bracketRound: match.bracketRound,
      previewMs: match.stage === "preview" ? remaining(MATCH_PREVIEW_MS) : 0,
      isPractice: match.isPractice,
      serverTimestamp: now,
    });
    // The crowd's "Who wins?" split (a spectator phone reads its own pick from it).
    client.send("standoff_picks", this._picksPayload(match));

    const isDuelist = !this.isViewScreenClient(client) && this._isPlayerInCurrentMatch(client.sessionId);
    const calibration = isDuelist ? match.calibrations.get(client.sessionId) : undefined;
    const sendCalibrationSaved = () => {
      if (!calibration) return;
      const noMotion = match.noMotionPlayerIds.has(client.sessionId);
      client.send("standoff_calibration_saved", {
        matchId: match.matchId,
        readyCount: match.readyPlayerIds.size,
        totalCount: 2,
        baseline: calibration,
        noMotion,
        handicapMs: noMotion ? NO_MOTION_HANDICAP_MS : 0,
      });
    };

    switch (match.stage) {
      case "calibrating":
        client.send("standoff_calibrate_start", {
          matchId: match.matchId,
          timeoutMs: remaining(CALIBRATION_TIMEOUT_MS),
          totalCount: 2,
          isPractice: match.isPractice,
        });
        client.send("standoff_ready", {
          matchId: match.matchId,
          readyCount: match.readyPlayerIds.size,
          totalCount: 2,
          readyPlayerId: "",
          readyPlayerIds: [...match.readyPlayerIds],
        });
        sendCalibrationSaved();
        break;
      case "countdown":
        sendCalibrationSaved();
        client.send("standoff_paces_countdown", {
          matchId: match.matchId,
          seconds: Math.max(1, Math.ceil(remaining(PACE_COUNTDOWN_SECONDS * 1000) / 1000)),
          isPractice: match.isPractice,
        });
        break;
      case "steady":
        sendCalibrationSaved();
        client.send("standoff_steady", this._steadyPayload(match));
        break;
      case "foul":
        sendCalibrationSaved();
        if (match.foulWindow || !match.lastFalseStart) {
          // The verdict is still being decided: keep showing "Steady…".
          client.send("standoff_steady", this._steadyPayload(match));
        } else {
          client.send("standoff_false_start", {
            ...match.lastFalseStart,
            strikes: Object.fromEntries(match.fouls),
            restartInMs: remaining(FALSE_START_PAUSE_MS),
          });
        }
        break;
      case "live":
        sendCalibrationSaved();
        client.send("standoff_draw", {
          matchId: match.matchId,
          timeoutMs: remaining(LIVE_DUEL_TIMEOUT_MS),
          serverTimestamp: match.drawAt,
          isPractice: match.isPractice,
          strikes: Object.fromEntries(match.fouls),
        });
        break;
      default:
        break;
    }
  }

  override onPlayerDropped(sessionId: string): void {
    this.returningIds.delete(sessionId);
    const bracket = this.room.state.bracket;
    if (!bracket) return;
    // A player's reconnect grace expired — they are gone for good. Resolve any
    // *pending* heat that still references their stale sessionId by forfeit so
    // the bracket loop never sees a heat it can't fill. Without this the loop's
    // "skip missing player" path left the heat pending forever, and once all
    // remaining heats were stale the while(true) re-entered them with no await
    // between iterations — a synchronous infinite loop pinning a CPU core and
    // hanging the room (S34). In-progress heats are left untouched; their duel's
    // own timeout handles a mid-duel disconnect.
    for (const round of bracket.rounds) {
      for (const heat of round.heats) {
        if (heat.status !== "pending") continue;
        if (!heat.playerIds.includes(sessionId)) continue;
        this._forfeitHeat(heat, sessionId);
      }
    }
  }

  /**
   * Resolve a heat by forfeit when one of its players is permanently gone.
   * Advances the surviving opponent(s) (up to the bracket's advance count),
   * awards the 1v1 win to the survivor for scoreboard consistency, and marks
   * the heat complete. If no player remains present, the heat completes with
   * no advancer. Safe to call from both onPlayerDropped and the runRounds loop.
   */
  private _forfeitHeat(heat: Heat, droppedId: string): void {
    if (heat.status === "complete") return;
    const present = heat.playerIds.filter(
      (pid) => pid !== droppedId && this.room.state.players.has(pid),
    );
    if (present.length > 0) {
      const advanceCount = this.room.state.bracket?.advanceCount || 1;
      for (const pid of present.slice(0, advanceCount)) {
        heat.advancingIds.push(pid);
      }
    }
    // The advancer's point is awarded by _scoreCompletedHeats (G44-2).
    heat.status = "complete";
  }

  private async _runPracticeDuel(): Promise<void> {
    // G44-4: pick the practice pair with the seeded RNG instead of always
    // the first two players to join.
    const players = seededShuffle(this._activePlayers(), stringSeed(`${this.bracketSeed}:practice`));
    if (players.length < 2) return;

    const player1 = players[0];
    const player2 = players[1];
    if (!player1 || !player2) return;

    this.room.state.currentRound = 0;
    this.room.state.isPracticeRound = true;
    player1.currentMatchOpponentId = player2.id;
    player2.currentMatchOpponentId = player1.id;

    await this._runDuel({
      matchId: "practice-standoff",
      player1Id: player1.id,
      player2Id: player2.id,
      player1Name: player1.name,
      player2Name: player2.name,
      bracketRound: 0,
      isPractice: true,
    });

    player1.currentMatchOpponentId = "";
    player2.currentMatchOpponentId = "";
    this.currentMatch = null;
    await this.delay(MATCH_RESULT_DELAY_MS);
  }

  private async _runDuel(options: DuelOptions): Promise<MatchOutcome> {
    // RES-02: a new duel is the next "round" for anyone back from a drop.
    this._readmitReturners();
    this.currentMatch = {
      matchId: options.matchId,
      player1Id: options.player1Id,
      player2Id: options.player2Id,
      bracketRound: options.bracketRound,
      isPractice: options.isPractice,
      stage: "preview",
      calibrations: new Map(),
      readyPlayerIds: new Set(),
      drawAt: 0,
      ended: false,
      winnerId: "",
      loserId: "",
      shooterId: "",
      reactionMs: 0,
      resolutionReason: "",
      timeoutSeed: this.bracketSeed + this._stringSeed(options.matchId),
      stageEndsAt: Date.now() + MATCH_PREVIEW_MS,
      noMotionPlayerIds: new Set(),
      picks: new Map(),
      pickChanges: new Map(),
      picksLocked: false,
      fouls: new Map(),
      doubleFouls: 0,
      steadyRestarts: 0,
      foulWindow: null,
      lastFalseStart: null,
      foulIds: [],
    };
    this.tailSnapshot = null;

    this.broadcast("standoff_match_preview", {
      matchId: options.matchId,
      player1Id: options.player1Id,
      player1Name: options.player1Name,
      player2Id: options.player2Id,
      player2Name: options.player2Name,
      bracketRound: options.bracketRound,
      previewMs: MATCH_PREVIEW_MS,
      isPractice: options.isPractice,
      serverTimestamp: Date.now(),
    });

    await this.delay(MATCH_PREVIEW_MS);

    if (!this.currentMatch || this.currentMatch.ended) {
      return this.currentMatch ? this._matchOutcome(this.currentMatch) : this._fallbackOutcome(options);
    }

    this.currentMatch.stage = "calibrating";
    this.currentMatch.stageEndsAt = Date.now() + CALIBRATION_TIMEOUT_MS;
    this.broadcast("standoff_calibrate_start", {
      matchId: options.matchId,
      timeoutMs: CALIBRATION_TIMEOUT_MS,
      totalCount: 2,
      isPractice: options.isPractice,
    });

    const calibrationPromise = this._waitForCalibration(CALIBRATION_TIMEOUT_MS);
    await calibrationPromise;

    if (!this.currentMatch) {
      return this._fallbackOutcome(options);
    }

    if (this.currentMatch.ended) {
      return this._matchOutcome(this.currentMatch);
    }

    const duel = this.currentMatch;
    duel.stage = "countdown";
    duel.stageEndsAt = Date.now() + PACE_COUNTDOWN_SECONDS * 1000;
    this.broadcast("standoff_paces_countdown", {
      matchId: options.matchId,
      seconds: PACE_COUNTDOWN_SECONDS,
      isPractice: options.isPractice,
    });
    let hold = await this._preDrawHold(duel, PACE_COUNTDOWN_SECONDS * 1000);

    // "Steady…", restarted after each false start, until a hold runs out
    // with nobody turning early (or false starts decide the duel).
    for (;;) {
      if (this.currentMatch !== duel) return this._fallbackOutcome(options);
      if (duel.ended || hold === "ended") return this._matchOutcome(duel);

      if (hold === "foul") {
        // Give the other duelist's report a moment to land (double false start).
        await this.delay(FALSE_START_WINDOW_MS);
        if (this.currentMatch !== duel) return this._fallbackOutcome(options);
        if (duel.ended) return this._matchOutcome(duel);
        const verdict = this._adjudicateFalseStart(duel);
        if (duel.ended) return this._matchOutcome(duel);
        if (verdict === "restart") {
          await this.delay(FALSE_START_PAUSE_MS);
          if (this.currentMatch !== duel) return this._fallbackOutcome(options);
          if (duel.ended) return this._matchOutcome(duel);
        }
      }

      // Seeded suspense: hold "Steady…" for 1–3.5 s so the draw never lands
      // on a beat players can count. The length is not sent to anyone, and a
      // restart after a false start draws a fresh one.
      const steadyMs = this._steadyHoldMs(options.matchId, duel.steadyRestarts);
      this._lockPicks(duel);
      duel.stage = "steady";
      duel.stageEndsAt = Date.now() + steadyMs;
      this.broadcast("standoff_steady", this._steadyPayload(duel));
      hold = await this._preDrawHold(duel, steadyMs);
      if (hold === "elapsed") break;
    }

    if (this.currentMatch !== duel) {
      return this._fallbackOutcome(options);
    }

    if (duel.ended) {
      return this._matchOutcome(duel);
    }

    duel.stage = "live";
    duel.drawAt = Date.now();
    duel.stageEndsAt = duel.drawAt + LIVE_DUEL_TIMEOUT_MS;
    this.room.state.roundDurationSecs = Math.ceil(LIVE_DUEL_TIMEOUT_MS / 1000);
    this.broadcast("standoff_draw", {
      matchId: options.matchId,
      timeoutMs: LIVE_DUEL_TIMEOUT_MS,
      serverTimestamp: duel.drawAt,
      isPractice: options.isPractice,
      strikes: Object.fromEntries(duel.fouls),
    });

    await this._waitForLiveResolution(LIVE_DUEL_TIMEOUT_MS);

    return this.currentMatch ? this._matchOutcome(this.currentMatch) : this._fallbackOutcome(options);
  }

  /**
   * Wait out the paces or a "Steady…" hold. Ends early with "foul" when a
   * duelist reports a false start, or "ended" on teardown.
   */
  private _preDrawHold(match: MatchState, ms: number): Promise<PreDrawResult> {
    return new Promise<PreDrawResult>((resolve) => {
      let settled = false;
      const finish = (result: PreDrawResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (this.preDrawAbort === finish) this.preDrawAbort = null;
        resolve(result);
      };
      const timeout = setTimeout(() => finish(match.ended ? "ended" : "elapsed"), ms);
      this.extraTimeouts.push(timeout);
      this.preDrawAbort = finish;
    });
  }

  private async _waitForCalibration(timeoutMs: number): Promise<void> {
    const match = this.currentMatch;
    if (!match) return;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (this.calibrationResolve === finish) {
          this.calibrationResolve = null;
        }
        clearInterval(interval);
        clearTimeout(timeout);
        resolve();
      };

      this.calibrationResolve = finish;

      const interval = setInterval(() => {
        if (!this.currentMatch || this.currentMatch !== match) {
          finish();
          return;
        }

        if (match.ended || match.calibrations.size >= 2) {
          finish();
          return;
        }

        if (this._resolveDisconnectedMatch(match)) {
          finish();
        }
      }, LIVE_TICK_MS);

      const timeout = setTimeout(() => {
        if (!match.ended && match.calibrations.size < 2) {
          this._resolveCalibrationTimeout(match);
        }
        finish();
      }, timeoutMs);

      this.extraIntervals.push(interval);
      this.extraTimeouts.push(timeout);
    });
  }

  private async _waitForLiveResolution(timeoutMs: number): Promise<void> {
    const match = this.currentMatch;
    if (!match) return;

    this._clearLiveResolutionTimeout();

    await new Promise<void>((resolve) => {
      this.matchResolve = resolve;

      this.liveMonitorInterval = setInterval(() => this._monitorCurrentMatch(), LIVE_TICK_MS);
      // S50: track the live-monitor interval alongside the other intervals so
      // teardown's defensive `extraIntervals` clear covers it too (it is also
      // explicitly cleared via _clearLiveMonitor, but this matches the pattern
      // used by every other interval in the file).
      this.extraIntervals.push(this.liveMonitorInterval);

      this.liveResolutionTimeout = setTimeout(() => {
        if (this.currentMatch !== match || match.ended) return;
        this._resolveLiveTimeout(match);
      }, timeoutMs);

      this.extraTimeouts.push(this.liveResolutionTimeout);
    });
  }

  private _handleCalibration(client: Client, data: WesternStandoffInput): void {
    const match = this.currentMatch;
    if (!match || match.ended) return;
    if (match.stage !== "calibrating") return;
    if (!this._isPlayerInCurrentMatch(client.sessionId)) return;

    // G44-1: a phone without motion data locks in "blind" (see handicap).
    const noMotion = data.noMotion === true;
    const orientation = noMotion ? { ...NO_MOTION_BASELINE } : normalizeOrientation(data);
    if (!orientation) {
      this.send(client.sessionId, "standoff_invalid_shot", {
        matchId: match.matchId,
        reason: "invalid_orientation",
        message: "Move your phone and try calibrating again.",
      });
      return;
    }
    // A phone lying face down has no readable facing to turn away from.
    if (!noMotion && !isCalibrationPose(orientation)) {
      this.send(client.sessionId, "standoff_invalid_shot", {
        matchId: match.matchId,
        reason: "bad_calibration",
        message: "Hold your phone up in front of you, screen facing you, then lock again.",
      });
      return;
    }

    match.stage = "calibrating";
    match.calibrations.set(client.sessionId, orientation);
    const wasReady = match.readyPlayerIds.has(client.sessionId);
    match.readyPlayerIds.add(client.sessionId);
    if (noMotion) match.noMotionPlayerIds.add(client.sessionId);
    else match.noMotionPlayerIds.delete(client.sessionId);

    this.send(client.sessionId, "standoff_calibration_saved", {
      matchId: match.matchId,
      readyCount: match.readyPlayerIds.size,
      totalCount: 2,
      baseline: orientation,
      noMotion,
      handicapMs: noMotion ? NO_MOTION_HANDICAP_MS : 0,
    });

    // Perf: a re-calibration only updates this player's baseline; the ready
    // count every screen shows is unchanged, so don't re-broadcast it.
    if (!wasReady) {
      this.broadcast("standoff_ready", {
        matchId: match.matchId,
        readyCount: match.readyPlayerIds.size,
        totalCount: 2,
        readyPlayerId: client.sessionId,
        readyPlayerIds: [...match.readyPlayerIds],
      });
    }

    if (match.calibrations.size >= 2 && this.calibrationResolve) {
      const resolve = this.calibrationResolve;
      this.calibrationResolve = null;
      resolve();
    }
  }

  /**
   * "Who wins?": a spectator (any phone not in this duel, eliminated players
   * included) picks a side. Open from the preview until the duel leaves the
   * paces; a spectator can change their mind until then.
   */
  private _handlePick(client: Client, data: WesternStandoffInput): void {
    const match = this.currentMatch;
    if (!match || match.ended || match.picksLocked) return;
    if (match.stage !== "preview" && match.stage !== "calibrating" && match.stage !== "countdown") return;
    const id = client.sessionId;
    if (this.isViewScreenClient(client) || !this.room.state.players.has(id)) return;
    if (this._isPlayerInCurrentMatch(id)) return;
    const side: PickSide | null = data.side === 1 ? 1 : data.side === 2 ? 2 : null;
    if (side === null || match.picks.get(id) === side) return;
    const changes = match.pickChanges.get(id) ?? 0;
    if (changes >= MAX_PICK_CHANGES) return;
    match.pickChanges.set(id, changes + 1);
    match.picks.set(id, side);
    this.broadcast("standoff_picks", this._picksPayload(match));
  }

  /**
   * A duelist's phone reports that they turned around before the draw (held
   * FALSE_START_HOLD_MS on the phone). The server re-checks the reported pose
   * against the locked facing with the same turn math a shot uses.
   */
  private _handleFalseStart(client: Client, data: WesternStandoffInput): void {
    const match = this.currentMatch;
    if (!match || match.ended) return;
    const id = client.sessionId;
    if (!this._isPlayerInCurrentMatch(id) || match.noMotionPlayerIds.has(id)) return;
    const calibration = match.calibrations.get(id);
    if (!calibration) return;
    const orientation = normalizeOrientation(data);
    if (!orientation || !isFalseStartPose(calibration, orientation)) return;

    if (match.stage === "countdown" || match.stage === "steady") {
      match.stage = "foul";
      match.foulWindow = { reporterIds: new Set([id]) };
      this._lockPicks(match);
      const abort = this.preDrawAbort;
      if (abort) abort("foul");
      return;
    }

    // The rival's report inside the window makes it a double false start.
    if (match.stage === "foul" && match.foulWindow) match.foulWindow.reporterIds.add(id);
  }

  /**
   * Rule on a false start once the window has closed:
   * - both turned early → double false start, no strike, restart "Steady…"
   *   (the MAX_DOUBLE_FALSE_STARTS-th one goes to the seeded tiebreak);
   * - one turned early → a strike; the FALSE_STARTS_TO_LOSE-th loses the duel,
   *   otherwise "False start!" and restart "Steady…".
   */
  private _adjudicateFalseStart(match: MatchState): "restart" | "resolved" | "none" {
    const reporterIds = [...(match.foulWindow?.reporterIds ?? [])].filter(
      (id) => id === match.player1Id || id === match.player2Id,
    );
    match.foulWindow = null;
    if (reporterIds.length === 0) return "none";

    const rivalOf = (id: string) => (id === match.player1Id ? match.player2Id : match.player1Id);
    const double = reporterIds.length >= 2;

    if (double) {
      match.doubleFouls += 1;
      if (match.doubleFouls >= MAX_DOUBLE_FALSE_STARTS) {
        const winnerId = pickDeterministicWinner(
          [match.player1Id, match.player2Id],
          match.timeoutSeed + match.doubleFouls,
        );
        this._resolveCurrentMatch({
          winnerId,
          loserId: rivalOf(winnerId),
          shooterId: "",
          reactionMs: 0,
          reason: "foul",
          foulIds: [match.player1Id, match.player2Id],
        });
        return "resolved";
      }
    } else {
      const offenderId = reporterIds[0] ?? "";
      const strikes = (match.fouls.get(offenderId) ?? 0) + 1;
      match.fouls.set(offenderId, strikes);
      if (strikes >= FALSE_STARTS_TO_LOSE) {
        this._resolveCurrentMatch({
          winnerId: rivalOf(offenderId),
          loserId: offenderId,
          shooterId: "",
          reactionMs: 0,
          reason: "foul",
          foulIds: [offenderId],
        });
        return "resolved";
      }
    }

    match.steadyRestarts += 1;
    match.stageEndsAt = Date.now() + FALSE_START_PAUSE_MS;
    const payload: FalseStartPayload = {
      matchId: match.matchId,
      offenderIds: double ? [match.player1Id, match.player2Id] : reporterIds,
      double,
      strikes: Object.fromEntries(match.fouls),
      restartInMs: FALSE_START_PAUSE_MS,
      strikesToLose: FALSE_STARTS_TO_LOSE,
      isPractice: match.isPractice,
    };
    match.lastFalseStart = payload;
    this.broadcast("standoff_false_start", payload);
    return "restart";
  }

  private _picksPayload(match: MatchState) {
    const side1: string[] = [];
    const side2: string[] = [];
    for (const [id, side] of match.picks) (side === 1 ? side1 : side2).push(id);
    return {
      matchId: match.matchId,
      side1,
      side2,
      locked: match.picksLocked,
      bonus: match.isPractice ? 0 : PICK_BONUS,
    };
  }

  /** Close "Who wins?" (idempotent) and tell everyone the final split. */
  private _lockPicks(match: MatchState): void {
    if (match.picksLocked) return;
    match.picksLocked = true;
    this.broadcast("standoff_picks", this._picksPayload(match));
  }

  private _steadyPayload(match: MatchState) {
    return {
      matchId: match.matchId,
      isPractice: match.isPractice,
      restart: match.steadyRestarts,
      strikes: Object.fromEntries(match.fouls),
      strikesToLose: FALSE_STARTS_TO_LOSE,
    };
  }

  /**
   * Pay the spectators who called the winner. Picks only count once they
   * locked (the duel reached "Steady…" or a false start); a duel settled
   * earlier (calibration timeout, an early walkover) voids them. Practice
   * picks are shown but unscored.
   */
  private _settlePicks(match: MatchState, winnerId: string) {
    const winnerSide = winnerId === match.player1Id ? 1 : winnerId === match.player2Id ? 2 : 0;
    const settled = match.picksLocked && winnerSide !== 0;
    const correctIds: string[] = [];
    const wrongIds: string[] = [];
    if (settled) {
      for (const [id, side] of match.picks) (side === winnerSide ? correctIds : wrongIds).push(id);
    }
    const bonus = settled && !match.isPractice ? PICK_BONUS : 0;
    if (bonus > 0) for (const id of correctIds) this._addScore(id, bonus);
    return { settled, winnerSide, correctIds, wrongIds, bonus };
  }

  private _handleShoot(client: Client, data: WesternStandoffInput): void {
    const match = this.currentMatch;
    if (!match || match.ended) return;
    if (!this._isPlayerInCurrentMatch(client.sessionId)) return;

    if (match.stage !== "live") {
      this.send(client.sessionId, "standoff_invalid_shot", {
        matchId: match.matchId,
        reason: "too_early",
        message: "Wait for the draw signal!",
      });
      return;
    }

    const calibration = match.calibrations.get(client.sessionId);
    if (!calibration) {
      this.send(client.sessionId, "standoff_invalid_shot", {
        matchId: match.matchId,
        reason: "not_calibrated",
        message: "Calibrate before you draw.",
      });
      return;
    }

    // G44-1: no motion sensor → no pose check, but the shot only counts once
    // the handicap has elapsed (the old fallback was rejected as not_turned
    // every time, i.e. an automatic loss).
    if (match.noMotionPlayerIds.has(client.sessionId)) {
      const sinceDraw = Date.now() - match.drawAt;
      if (sinceDraw < NO_MOTION_HANDICAP_MS) {
        this.send(client.sessionId, "standoff_invalid_shot", {
          matchId: match.matchId,
          reason: "handicap",
          message: "No motion sensor — hold your fire until the handicap ends.",
          handicapRemainingMs: NO_MOTION_HANDICAP_MS - sinceDraw,
        });
        return;
      }
      this._resolveShot(match, client.sessionId);
      return;
    }

    const orientation = normalizeOrientation(data);
    if (!orientation) {
      this.send(client.sessionId, "standoff_invalid_shot", {
        matchId: match.matchId,
        reason: "invalid_orientation",
        message: "Motion data unavailable — try again.",
      });
      return;
    }

    const validation = validateShotPose(calibration, orientation);
    if (!validation.valid) {
      const turnDeg = validation.turnDeg === null ? null : Math.round(validation.turnDeg);
      this.send(client.sessionId, "standoff_invalid_shot", {
        matchId: match.matchId,
        reason: !validation.turnedAround ? "not_turned" : "not_aimed",
        message: !validation.turnedAround
          ? turnDeg === null
            ? "Raise your phone, then turn all the way around to face your rival."
            : `You've turned ${turnDeg}° — turn all the way around to face your rival.`
          : "Raise your phone up in front of you, screen facing you.",
        turnDeg,
      });
      return;
    }

    this._resolveShot(match, client.sessionId);
  }

  private _resolveShot(match: MatchState, winnerId: string): void {
    const loserId = winnerId === match.player1Id ? match.player2Id : match.player1Id;
    const reactionMs = Math.max(0, Date.now() - match.drawAt);

    this._resolveCurrentMatch({
      winnerId,
      loserId,
      shooterId: winnerId,
      reactionMs,
      reason: "shot",
    });
  }

  private _monitorCurrentMatch(): void {
    const match = this.currentMatch;
    if (!match || match.ended || match.stage !== "live") return;
    this._resolveDisconnectedMatch(match);
  }

  private _resolveDisconnectedMatch(match: MatchState): boolean {
    const player1Active = this._isPresentForDuel(match.player1Id);
    const player2Active = this._isPresentForDuel(match.player2Id);

    if (player1Active && player2Active) return false;

    if (player1Active && !player2Active) {
      this._resolveCurrentMatch({
        winnerId: match.player1Id,
        loserId: match.player2Id,
        shooterId: "",
        reactionMs: 0,
        reason: "disconnect",
      });
      return true;
    }

    if (!player1Active && player2Active) {
      this._resolveCurrentMatch({
        winnerId: match.player2Id,
        loserId: match.player1Id,
        shooterId: "",
        reactionMs: 0,
        reason: "disconnect",
      });
      return true;
    }

    this._resolveLiveTimeout(match);
    return true;
  }

  private _resolveCalibrationTimeout(match: MatchState): void {
    if (match.ended) return;

    if (match.calibrations.size === 1) {
      const winnerId = [...match.calibrations.keys()][0] ?? "";
      const loserId = winnerId === match.player1Id ? match.player2Id : match.player1Id;
      this._resolveCurrentMatch({
        winnerId,
        loserId,
        shooterId: "",
        reactionMs: 0,
        reason: "timeout",
      });
      return;
    }

    this._resolveLiveTimeout(match);
  }

  private _resolveLiveTimeout(match: MatchState): void {
    if (match.ended) return;
    // A deterministic timeout winner must be drawn from players actually
    // here — otherwise a survivor who stalls can be beaten by a player who
    // disconnected mid-duel. G44-3: prefer the connected duelist, then one
    // inside the short duel grace (not the 30 s reconnect grace). Both
    // present (or both gone) keeps the seeded coin-flip.
    const ids = [match.player1Id, match.player2Id];
    const connectedIds = ids.filter((id) => this.room.state.players.get(id)?.isConnected === true);
    const presentIds = connectedIds.length > 0 ? connectedIds : ids.filter((id) => this._isPresentForDuel(id));
    const winnerId = presentIds.length === 1
      ? presentIds[0]
      : pickDeterministicWinner(ids, match.timeoutSeed);
    const loserId = winnerId === match.player1Id ? match.player2Id : match.player1Id;

    this._resolveCurrentMatch({
      winnerId,
      loserId,
      shooterId: "",
      reactionMs: LIVE_DUEL_TIMEOUT_MS,
      reason: "timeout",
    });
  }

  private _resolveCurrentMatch(outcome: Omit<MatchOutcome, "isPractice">): void {
    const match = this.currentMatch;
    if (!match || match.ended) return;

    match.ended = true;
    match.stage = "resolved";
    match.winnerId = outcome.winnerId;
    match.loserId = outcome.loserId;
    match.shooterId = outcome.shooterId;
    match.reactionMs = outcome.reactionMs;
    match.resolutionReason = outcome.reason;
    match.foulIds = outcome.foulIds ?? [];
    match.foulWindow = null;

    this._clearLiveMonitor();
    this._clearLiveResolutionTimeout();

    const picks = this._settlePicks(match, outcome.winnerId);

    this._broadcastTail("standoff_match_result", {
      matchId: match.matchId,
      winnerId: outcome.winnerId,
      winnerName: this.room.state.players.get(outcome.winnerId)?.name ?? "Unknown",
      loserId: outcome.loserId,
      loserName: this.room.state.players.get(outcome.loserId)?.name ?? "Unknown",
      shooterId: outcome.shooterId,
      reactionMs: outcome.reactionMs,
      reason: outcome.reason,
      bracketRound: match.bracketRound,
      isPractice: match.isPractice,
      foulIds: match.foulIds,
      picks,
    });

    if (this.matchResolve) {
      const resolve = this.matchResolve;
      this.matchResolve = null;
      resolve();
    }
  }

  private _matchOutcome(match: MatchState): MatchOutcome {
    return {
      winnerId: match.winnerId,
      loserId: match.loserId,
      shooterId: match.shooterId,
      reactionMs: match.reactionMs,
      reason: match.resolutionReason === "" ? "timeout" : match.resolutionReason,
      isPractice: match.isPractice,
      foulIds: match.foulIds,
    };
  }

  private _fallbackOutcome(options: Pick<DuelOptions, "player1Id" | "player2Id" | "isPractice">): MatchOutcome {
    const winnerId = pickDeterministicWinner([options.player1Id, options.player2Id], this.bracketSeed);
    const loserId = winnerId === options.player1Id ? options.player2Id : options.player1Id;
    return {
      winnerId,
      loserId,
      shooterId: "",
      reactionMs: 0,
      reason: "timeout",
      isPractice: options.isPractice,
    };
  }

  private _replaceBracketPlayerId(oldId: string, newId: string): void {
    const bracket = this.room.state.bracket;
    for (const round of bracket.rounds) {
      for (const heat of round.heats) {
        for (let i = 0; i < heat.playerIds.length; i++) {
          if (heat.playerIds[i] === oldId) heat.playerIds[i] = newId;
        }
        for (let i = 0; i < heat.advancingIds.length; i++) {
          if (heat.advancingIds[i] === oldId) heat.advancingIds[i] = newId;
        }
      }
    }
  }

  private _activePlayers() {
    return [...this.room.state.players.values()].filter((player) => this.isPlayerActive(player));
  }

  private _isPlayerInCurrentMatch(sessionId: string): boolean {
    const match = this.currentMatch;
    return !!match && (sessionId === match.player1Id || sessionId === match.player2Id);
  }

  /**
   * G44-2 / G44-4: award every advancer of each newly completed heat —
   * MATCH_WIN_POINTS for a duel win or walkover, BYE_POINTS for a bye —
   * applied to the live score so standings are visible during the
   * tournament. Each heat is scored exactly once.
   */
  private _scoreCompletedHeats(): void {
    const bracket = this.room.state.bracket;
    if (!bracket) return;
    for (const round of bracket.rounds) {
      for (const heat of round.heats) {
        if (heat.status !== "complete" || this.scoredHeatIds.has(heat.id)) continue;
        this.scoredHeatIds.add(heat.id);
        const points = heat.playerIds.length === 1 ? BYE_POINTS : MATCH_WIN_POINTS;
        for (const playerId of heat.advancingIds) {
          if (playerId) this._addScore(playerId, points);
        }
      }
    }
  }

  /**
   * `advanceBracket` reshuffles every round with no memory of byes, so the
   * same duelist could sit out twice. If the new round's bye went to someone
   * who already had more byes than another advancer, swap it to the first
   * advancer (in the seeded draw order) with the fewest byes.
   */
  private _rebalanceByes(bracket: BracketState): void {
    const round = bracket.rounds[bracket.currentRound];
    if (!round) return;
    const byeHeat = round.heats.find((heat: Heat) => heat.playerIds.length === 1);
    const byeId = byeHeat?.playerIds[0];
    if (!byeHeat || !byeId) return;

    const byes = new Map<string, number>();
    for (let index = 0; index < bracket.currentRound; index++) {
      for (const heat of bracket.rounds[index]?.heats ?? []) {
        const id = heat.playerIds.length === 1 ? heat.playerIds[0] : undefined;
        if (id) byes.set(id, (byes.get(id) ?? 0) + 1);
      }
    }
    const byeCount = (id: string) => byes.get(id) ?? 0;

    let fewest = byeCount(byeId);
    for (const heat of round.heats) {
      for (const id of heat.playerIds) fewest = Math.min(fewest, byeCount(id));
    }
    if (byeCount(byeId) <= fewest) return;

    for (const heat of round.heats) {
      if (heat === byeHeat) continue;
      for (let slot = 0; slot < heat.playerIds.length; slot++) {
        const candidate = heat.playerIds[slot];
        if (!candidate || byeCount(candidate) !== fewest) continue;
        heat.playerIds[slot] = byeId;
        byeHeat.playerIds[0] = candidate;
        byeHeat.advancingIds[0] = candidate;
        return;
      }
    }
  }

  /** `attempt` > 0 is a restart after a false start: a fresh seeded hold. */
  private _steadyHoldMs(matchId: string, attempt = 0): number {
    return pickSteadyHoldMs(
      stringSeed(`${this.bracketSeed}:${matchId}:steady${attempt > 0 ? `:${attempt}` : ""}`),
      STEADY_MIN_MS,
      STEADY_MAX_MS,
    );
  }

  /**
   * RES-02: by the id the bracket holds, so a bye or win drawn for a player
   * who is away (or back under a new id) still reaches them.
   */
  private _addScore(playerId: string, points: number): void {
    this.awardPoints(playerId, points);
  }

  /**
   * G44-2: the champion is the sole advancer of the final bracket round —
   * whichever heat that is (not just heats[0]); the runner-up is the
   * opponent they beat in that heat (none for a bye/forfeit with no rival).
   */
  private _findChampion(): { championId: string; runnerUpId: string } {
    const bracket = this.room.state.bracket;
    const finalRound = bracket?.rounds[bracket.currentRound];
    if (!finalRound) return { championId: "", runnerUpId: "" };
    for (const heat of finalRound.heats) {
      const championId = heat.advancingIds.find((id) => !!id);
      if (!championId) continue;
      const [first, second] = getMatchPlayers(heat);
      const runnerUpId = championId === first ? second : championId === second ? first : "";
      return { championId, runnerUpId: runnerUpId ?? "" };
    }
    return { championId: "", runnerUpId: "" };
  }

  /** Broadcast and remember a non-duel message for the round-state sync. */
  private _broadcastTail(type: string, payload: Record<string, unknown>): void {
    this.tailSnapshot = { type, payload };
    this.broadcast(type, payload);
  }

  /** G44-3: present = connected, or disconnected for less than the duel grace. */
  private _isPresentForDuel(playerId: string): boolean {
    const player = this.room.state.players.get(playerId);
    if (!player) return false;
    if (player.isConnected) return true;
    return player.disconnectedAt > 0 && Date.now() - player.disconnectedAt < DUEL_DISCONNECT_GRACE_MS;
  }

  private _stringSeed(value: string): number {
    let seed = 0;
    for (let index = 0; index < value.length; index++) {
      seed = (seed * 31 + value.charCodeAt(index)) >>> 0;
    }
    return seed;
  }

  private _clearLiveMonitor(): void {
    if (this.liveMonitorInterval) {
      clearInterval(this.liveMonitorInterval);
      this.liveMonitorInterval = null;
    }
  }

  private _clearLiveResolutionTimeout(): void {
    if (this.liveResolutionTimeout) {
      clearTimeout(this.liveResolutionTimeout);
      this.liveResolutionTimeout = null;
    }
  }
}
