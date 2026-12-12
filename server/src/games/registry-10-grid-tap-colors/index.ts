/**
 * server/src/games/registry-10-grid-tap-colors/index.ts
 *
 * "Grid Tap Colors" — Phones form a grid and players compete
 * by tapping lit phones as fast as possible.
 *
 * Speed Tap
 * ─────────
 *   One phone lights up at a time; tap it ASAP.
 *   Next phone lights immediately after tap.
 *   A run is a fixed 10 taps (the lobby's time stepper is hidden for this
 *   game), capped at 20 s.
 *   Score: place points on completion time (100 / 80 / 65 / …) plus +50 for
 *   each of the three prizes — fastest run, best average press, quickest
 *   single press — shown on the TV as award cards before the round ends.
 *
 * Concurrency (head-to-head)
 * ──────────────────────────
 *   < 8 players → 1 racer at a time on the whole grid
 *   8–15 players → 2 racers at a time
 *   16 players   → 4 racers at a time
 *
 *   With 2/4 racers the grid is split into contiguous lanes
 *   (`PhoneAssignment.groupIndex`), one per racer. Every light a racer chases
 *   is shown in their lane colour and taps on a phone are credited to the one
 *   racer whose current target it is — targets never overlap (G10-1).
 *
 *   Targets are picked one at a time from the phones that are tappable right
 *   now (owner connected and not sitting out), so a disconnected or dropped
 *   phone never stalls a run; a target that goes offline is re-targeted by a
 *   watchdog (G10-3).
 *
 *   A player who drops out and comes back (RES-02) gets their phone's place
 *   in the grid back and rejoins the rotation at the next round.
 *
 *   Lanes are bands of whole rows (`planLaneGrid`): 8 → 4×2, 9–10 → 5×2,
 *   11–12 → 3×4, 13–16 → 4×4, so no row is shared by two racers. Display
 *   numbers still run in reading order over the floor grid.
 *
 *   A slapped phone that nobody is chasing is a miss: the phone buzzes on its
 *   own and the TV marks the cell (`grid_miss`, display only).
 *
 * Pre-game
 * ────────
 *   Devices show numbered placement indicators (colour-coded by lane in
 *   head-to-head games); the host confirms placement once, or the 90 s
 *   placement clock (shown on the TV and the host's phone) runs out.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import {
  assignPhones,
  buildPlayerGroups,
  getConcurrentPlayerCount,
  getSpeedTapMetrics,
  laneGridLayout,
  planLaneGrid,
  pickNextTarget,
  scoreSpeedTapRoundDetailed,
  LANE_COLORS,
  type CategoryWinner,
  type LaneGridLayout,
  type PhoneAssignment,
  type SpeedTapPlacement,
  type SpeedTapPlayerResult,
} from "./gridTapLogic";
import { seededRng, seededShuffle, stringSeed } from "../../utils/rng";

// ── Constants ────────────────────────────────────────────────────────────────

/**
 * P3: taps per run. Fixed — the lobby's "Time limit" stepper used to set it
 * secretly; the lobby now shows "10 taps per run" for this game instead.
 */
const RUN_TAPS = 10;

/** Maximum total duration for a Speed Tap round per player (ms). */
const MODE1_ROUND_CAP_MS = 20_000;

/** Delay to show results after a group finishes (ms). */
const RESULT_DISPLAY_MS = 4_000;

/** Music track identifier. */
const MUSIC_TRACK_ID = "ouroboros";

/** Time for the player to get in position before their turn (ms). */
const PLAYER_READY_DELAY_MS = 10_000;

/** Pause between "group start" and the first light: the TV's 3·2·1 (ms). */
const GROUP_START_DELAY_MS = 3_000;

/**
 * P2: placement clock. The host normally proceeds early with "Phones are
 * ready"; the game only moves on by itself when this runs out.
 */
const GRID_READY_TIMEOUT_MS = 90_000;

/** P10: every phone glows white for a moment at round start (grid check). */
const WHITE_READY_MS = 2_000;

/** P4: how long the round's award cards stay up before round_end (ms). */
const AWARDS_DISPLAY_MS = 5_000;

/** G10-3: how often lit targets are checked for a phone that went offline. */
const TARGET_WATCHDOG_MS = 500;

/** A slapped phone that isn't lit shows on the TV at most this often (ms). */
const MISS_COOLDOWN_MS = 400;

// ── Per-run tracking ─────────────────────────────────────────────────────────

interface ActiveSpeedTap {
  playerId: string;
  /** Lane (phone block) this racer plays in — their position in the group. */
  lane: number;
  /** Colour every light of this run is shown in (lane colour head-to-head). */
  color: string | null;
  /** Phone index currently lit for this racer; -1 = no tappable phone yet. */
  currentPhoneIndex: number;
  /** Last phone this racer tapped (avoid lighting it twice in a row). */
  previousPhoneIndex: number;
  /** Seeded RNG driving this racer's target order. */
  rng: () => number;
  /** Timestamp when current phone was lit. */
  litAt: number;
  /** Individual tap times collected so far. */
  tapTimesMs: number[];
  /** Start timestamp for the entire run. */
  startedAt: number;
  /** G10-4: when this racer landed their final tap (null until then). */
  finishedAt: number | null;
  /** Total taps required. */
  totalTaps: number;
  /** Whether this player has completed their run. */
  completed: boolean;
  /** Run ended by the round cap rather than by finishing. */
  timedOut?: boolean;
}

type GridSyncPhase =
  | "idle"
  | "waiting_admin"
  | "white_ready"
  | "player_announce"
  | "playing"
  | "group_results"
  | "round_scores";

interface GroupResultEntry {
  playerId: string;
  playerName: string;
  completionTimeMs: number;
  tapTimesMs: number[];
  completed: boolean;
  tapCount: number;
  averageTapTimeMs: number | null;
  fastestTapTimeMs: number | null;
  color: string | null;
}

// ── Game class ───────────────────────────────────────────────────────────────

export default class GridTapColorsGame extends BaseGame {
  // ── Plugin metadata ──────────────────────────────────────────────
  static override requiresTV = true;
  static override supportsBracket = false;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "some";
  static override requiresSameRoom = true;
  /** Mirror GameMeta bounds (2/16) so GammaRoom's S17 lobby gating enforces them. */
  static override minPlayers = 2;
  static override maxPlayers = 16;

  // ── Instance state ───────────────────────────────────────────────

  /** Phone grid assignments. */
  private phoneAssignments: PhoneAssignment[] = [];

  /** Lane-aware grid (size + each lane's rows) sent to the clients. */
  private gridLayout: LaneGridLayout = { cols: 2, rows: 1, lanes: [{ lane: 0, rowStart: 0, rowEnd: 0 }] };

  /** Phone index → when it last reported a miss (unlit phone slapped mid-run). */
  private lastMissAt: Map<number, number> = new Map();

  /** Player groups for round rotation. */
  private playerGroups: string[][] = [];

  /** Active runs keyed by racer playerId. */
  private activeSpeedTaps: Map<string, ActiveSpeedTap> = new Map();

  /** Taps per run (fixed, P3). */
  private totalTaps: number = RUN_TAPS;

  /** Resolve function for the current tap wait. */
  private tapResolve: (() => void) | null = null;

  /** Active timeout guarding the current tap wait. */
  private tapTimeout: ReturnType<typeof setTimeout> | null = null;

  /** Monotonic token so stale turn timers cannot affect later turns. */
  private tapWaitToken = 0;

  /** Resolve function for admin grid ready. */
  private gridReadyResolve: (() => void) | null = null;

  /** Whether the initial phone placement flow has already completed. */
  private gridSetupComplete = false;

  /** How many players compete simultaneously (1 | 2 | 4). */
  private concurrentPlayerCount = 1;

  /** Extra timers. */
  private _extraTimers: ReturnType<typeof setTimeout>[] = [];

  /** G10-3: interval re-targeting runs whose lit phone went offline. */
  private targetWatchdog: ReturnType<typeof setInterval> | null = null;

  // ── Round snapshot (G10-2 / GX-02 resync) ────────────────────────
  private currentRound = 0;
  private syncPhase: GridSyncPhase = "idle";
  private currentGroupIndex = -1;
  /** The current group's racers in lane order, as announced (G10-4). */
  private groupLaneOrder: string[] = [];
  private announceEndsAt = 0;
  private waitingAdminEndsAt = 0;
  private musicPlaying = false;
  private lastGroupResults: { round: number; groupIndex: number; results: GroupResultEntry[] } | null = null;
  private lastRoundScores: Record<string, number> | null = null;
  /** P4: the round's prize winners and places, for the award cards (and resync). */
  private lastCategoryWinners: CategoryWinner[] = [];
  private lastPlacements: SpeedTapPlacement[] = [];
  /** When the current group's first lights come on (ms epoch). */
  private groupGoAt = 0;

  /** Results of every run this round (instance field so reconnects can migrate ids). */
  private roundResults: SpeedTapPlayerResult[] = [];

  /** GX-05: scores computed in runRound, applied in scoreRound (never for practice). */
  private pendingScores: Map<string, number> = new Map();

  /** RES-02: dropped player id → the grid phone they owned, for a later return. */
  private droppedPhones: Map<string, number> = new Map();

  /** RES-02: came back after a drop (new id → their phone); back in at the next round. */
  private returningPhones: Map<string, number> = new Map();

  // ── Lifecycle ────────────────────────────────────────────────────

  /**
   * RES-02: the grid and the turn rotation are fixed in onLoad, so BaseGame
   * must not readmit every returner. `clearSittingOut` readmits only the ones
   * who had a phone in this game's grid.
   */
  protected override readmitsReturningPlayers(): boolean {
    return false;
  }

  /**
   * RES-02: at the start of each round, a player who dropped out and came
   * back gets their phone back in the grid and rejoins the turn rotation
   * (`runRound` reshuffles it). A returner the game never placed (one who
   * joined between games) keeps watching until the game ends.
   */
  protected override clearSittingOut(): void {
    for (const [id, phoneIndex] of this.returningPhones) {
      const player = this.room.state.players.get(id);
      if (!player) continue;
      player.sittingOut = false;
      const assignment = this.phoneAssignments[phoneIndex];
      if (assignment && !assignment.phoneId) assignment.phoneId = id;
      if (!this.playerGroups.some((group) => group.includes(id))) this.playerGroups.push([id]);
    }
    this.returningPhones.clear();
  }

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }

    // P3: a run is always RUN_TAPS taps; `timeLimitSecs` is not read.
    this.totalTaps = RUN_TAPS;

    const playerIds = this._activePlayers().map((p) => p.id);

    // 2.9: wire up the existing concurrency helpers. Previously every player
    // ran alone (assignPhones(…, 1)), making 16-player rounds take ~9.6 min.
    // Groups of 2/4 now compete simultaneously, each in their own lane.
    this.concurrentPlayerCount = getConcurrentPlayerCount(playerIds.length);
    // Lane-aware grid: head-to-head lanes are bands of whole rows, and the
    // display numbers run in reading order over the physical grid.
    this.phoneAssignments = assignPhones(playerIds, this.concurrentPlayerCount);
    this.gridLayout = laneGridLayout(planLaneGrid(playerIds.length, this.concurrentPlayerCount));
    this.playerGroups = buildPlayerGroups(playerIds, this.concurrentPlayerCount);

    this.gridSetupComplete = false;
  }

  // ── Round logic ──────────────────────────────────────────────────

  protected override async runRound(round: number): Promise<void> {
    // GX-03 / GX-05: reset every per-round field synchronously, before the
    // first await, so held round-state syncs and scoreRound see this round.
    this._stopTargetWatchdog();
    this.activeSpeedTaps.clear();
    this.groupLaneOrder = [];
    this.roundResults = [];
    this.pendingScores = new Map();
    this.lastGroupResults = null;
    this.lastRoundScores = null;
    this.lastCategoryWinners = [];
    this.lastPlacements = [];
    this.currentGroupIndex = -1;
    this.currentRound = round;
    this.musicPlaying = false;
    this.syncPhase = "idle";
    this._shuffleTurnOrder(round);

    this._syncGridSetupState();
    if (!this.gridSetupComplete) {
      this.syncPhase = "waiting_admin";
      await this._waitForAdminGridReady();
      if (this.isCancelled()) return;
      this.gridSetupComplete = true;
    }

    // Broadcast round start — all phones go white for a moment, so a phone
    // that slept or fell over stands out before the first racer runs.
    this.syncPhase = "white_ready";
    this.broadcast("grid_round_start", this._roundStartPayload());

    this.musicPlaying = true;
    this.broadcast("grid_music", {
      action: "play",
      track: MUSIC_TRACK_ID,
    });

    await this.delay(WHITE_READY_MS);
    if (this.isCancelled()) return;

    await this._runSpeedTapRound(round);
    if (this.isCancelled()) return;

    this.musicPlaying = false;
    this.broadcast("grid_music", {
      action: "stop",
      track: MUSIC_TRACK_ID,
    });
  }

  protected override scoreRound(_round: number): void {
    // GX-05: BaseGame only calls this for scored rounds, so practice points
    // computed in runRound never reach PlayerState. RES-02: by the id the
    // racer had, so a racer who dropped (or dropped and came back) since
    // their run still gets the points.
    for (const [playerId, points] of this.pendingScores) {
      this.awardPoints(playerId, points);
    }
    this.pendingScores.clear();
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const action = (data as { action?: unknown }).action;

    if (action === "admin_grid_ready") {
      // Only the host can confirm grid ready
      if (client.sessionId === this.room.state.hostSessionId) {
        if (this.gridReadyResolve) {
          this.gridReadyResolve();
          this.gridReadyResolve = null;
        }
      }
      return;
    }

    if (action === "tap") {
      // G10-2: the tapped phone is always the sender's own phone, so derive
      // its index server-side. The client's `phoneIndex` is ignored — a
      // refreshed phone used to send -1 (displayNumber 0) and was dead.
      this._handleSpeedTap(client.sessionId);
    }
  }

  override teardown(): void {
    super.teardown();
    this._stopTargetWatchdog();
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
    this.activeSpeedTaps.clear();
    this.tapResolve = null;
    if (this.tapTimeout) {
      clearTimeout(this.tapTimeout);
      this.tapTimeout = null;
    }
    this.gridReadyResolve = null;
    this.gridSetupComplete = false;
    this.roundResults = [];
    this.pendingScores.clear();
    this.syncPhase = "idle";
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    // Remap the reconnecting player's phone assignment, group membership, and
    // every cached id (runs, results, pending scores, snapshots) — GX-08.
    for (const a of this.phoneAssignments) {
      if (a.phoneId === oldId) a.phoneId = newId;
    }
    for (const group of [...this.playerGroups, this.groupLaneOrder]) {
      for (let i = 0; i < group.length; i++) {
        if (group[i] === oldId) group[i] = newId;
      }
    }
    const run = this.activeSpeedTaps.get(oldId);
    if (run) {
      this.activeSpeedTaps.delete(oldId);
      run.playerId = newId;
      this.activeSpeedTaps.set(newId, run);
    }
    for (const r of this.roundResults) {
      if (r.playerId === oldId) r.playerId = newId;
    }
    if (this.pendingScores.has(oldId)) {
      this.pendingScores.set(newId, this.pendingScores.get(oldId)!);
      this.pendingScores.delete(oldId);
    }
    if (this.lastGroupResults) {
      for (const r of this.lastGroupResults.results) {
        if (r.playerId === oldId) r.playerId = newId;
      }
    }
    if (this.lastRoundScores && oldId in this.lastRoundScores) {
      this.lastRoundScores[newId] = this.lastRoundScores[oldId];
      delete this.lastRoundScores[oldId];
    }
    for (const w of this.lastCategoryWinners) {
      if (w.playerId === oldId) w.playerId = newId;
    }
    for (const p of this.lastPlacements) {
      if (p.playerId === oldId) p.playerId = newId;
    }
    // RES-02: a returner still waiting for the next round keeps their place.
    const returningPhone = this.returningPhones.get(oldId);
    if (returningPhone !== undefined) {
      this.returningPhones.delete(oldId);
      this.returningPhones.set(newId, returningPhone);
    }
  }

  /**
   * G10-4: a racer's lane is their position in the group when it was
   * announced. onPlayerDropped splices the live group, so positions in it
   * shift; lanes (and so phone blocks and colours) must not.
   */
  private _laneOf(playerId: string, group: readonly string[]): number {
    const lane = this.groupLaneOrder.indexOf(playerId);
    return lane >= 0 ? lane : group.indexOf(playerId);
  }

  override onPlayerDropped(sessionId: string): void {
    // Drop from future group rotations so an emptied room never schedules them.
    for (const group of this.playerGroups) {
      const idx = group.indexOf(sessionId);
      if (idx >= 0) group.splice(idx, 1);
    }

    // If they were mid-run, end their run so the group wait doesn't hang on
    // them for the full 20s cap.
    const run = this.activeSpeedTaps.get(sessionId);
    if (run) {
      if (run.currentPhoneIndex >= 0) this._sendLight(run, run.currentPhoneIndex, false);
      run.completed = true;
      run.currentPhoneIndex = -1;
      this.activeSpeedTaps.delete(sessionId);
      this._checkAllSpeedTapsDone();
    }

    // Blank their phone so it is never lit as a tap target again, and move
    // any run currently aimed at it to a live phone (G10-3). RES-02: remember
    // which phone it was, in case they come back.
    const phoneIndex = this.phoneAssignments.findIndex((a) => a.phoneId === sessionId);
    if (phoneIndex >= 0) {
      this.phoneAssignments[phoneIndex].phoneId = "";
      this.droppedPhones.set(sessionId, phoneIndex);
    }
    // Back from an earlier drop but gone again before the next round.
    const returningPhone = this.returningPhones.get(sessionId);
    if (returningPhone !== undefined) {
      this.returningPhones.delete(sessionId);
      this.droppedPhones.set(sessionId, returningPhone);
    }
    this._retargetStalledRuns();
  }

  /**
   * RES-02: a player who dropped out came back under a new session id. They
   * keep their phone's place in the grid and rejoin the rotation when the
   * next round starts (`clearSittingOut`); until then they watch.
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    const phoneIndex = this.droppedPhones.get(previousId);
    if (phoneIndex === undefined) return;
    this.droppedPhones.delete(previousId);
    this.returningPhones.set(newId, phoneIndex);
  }

  /**
   * G10-2 / GX-02: idempotent snapshot of the current round for a phone that
   * remounted after a refresh, or a TV that (re)joined mid-round. Replays
   * the same messages the live flow sends, built from current state.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.syncPhase === "idle") return;
    const isDisplay = this.isViewScreenClient(client);
    const out = (type: string, payload: unknown) => client.send(type, payload);
    const myPhoneIndex = isDisplay
      ? -1
      : this.phoneAssignments.findIndex((a) => a.phoneId === client.sessionId);

    out("grid_setup", this._setupPayload());
    if (myPhoneIndex >= 0) {
      out("grid_phone_assignment", this._assignmentPayload(this.phoneAssignments[myPhoneIndex]));
    }
    if (this.musicPlaying) out("grid_music", { action: "play", track: MUSIC_TRACK_ID });

    switch (this.syncPhase) {
      case "waiting_admin":
        out("grid_waiting_for_admin", {
          message: "Waiting for host to confirm phone placement",
          timeoutMs: Math.max(0, this.waitingAdminEndsAt - Date.now()),
          totalMs: GRID_READY_TIMEOUT_MS,
        });
        return;
      case "white_ready":
        out("grid_round_start", this._roundStartPayload());
        return;
      case "player_announce":
        out("grid_round_start", this._roundStartPayload());
        out(
          "grid_player_announce",
          this._announcePayload(this.currentGroupIndex, Math.max(0, this.announceEndsAt - Date.now())),
        );
        return;
      case "playing": {
        out("grid_round_start", this._roundStartPayload());
        out("grid_group_start", this._groupStartPayload(this.currentGroupIndex));
        for (const run of this.activeSpeedTaps.values()) {
          if (isDisplay) {
            if (run.currentPhoneIndex >= 0) {
              out("grid_phone_state", this._phoneStatePayload(run, run.currentPhoneIndex, true));
            }
            if (run.tapTimesMs.length > 0) out("grid_tap_progress", this._progressPayload(run));
          } else {
            if (run.currentPhoneIndex >= 0 && run.currentPhoneIndex === myPhoneIndex) {
              out("grid_phone_light", this._lightPayload(run, myPhoneIndex, true));
            }
            if (run.playerId === client.sessionId && run.tapTimesMs.length > 0) {
              out("grid_tap_confirmed", this._tapConfirmedPayload(run));
            }
          }
          if (run.completed) out("grid_player_complete", this._completePayload(run));
        }
        return;
      }
      case "group_results":
        out("grid_round_start", this._roundStartPayload());
        if (this.lastGroupResults) out("grid_group_results", this.lastGroupResults);
        return;
      case "round_scores":
        out("grid_round_scores", this._roundScoresPayload());
        return;
    }
  }

  // ── Speed Tap ──────────────────────────────────────────────────

  private async _runSpeedTapRound(round: number): Promise<void> {
    for (let gi = 0; gi < this.playerGroups.length; gi++) {
      const group = this.playerGroups[gi];
      if (!group.some((id) => this.isPlayerActive(this.room.state.players.get(id)))) continue;

      // Announce which player/group is next with get-in-position time
      this.currentGroupIndex = gi;
      this.groupLaneOrder = [...group];
      this.syncPhase = "player_announce";
      this.announceEndsAt = Date.now() + PLAYER_READY_DELAY_MS;
      this.broadcast("grid_player_announce", this._announcePayload(gi, PLAYER_READY_DELAY_MS));

      await this.delay(PLAYER_READY_DELAY_MS);
      if (this.isCancelled()) return;

      this.syncPhase = "playing";
      this.groupGoAt = Date.now() + GROUP_START_DELAY_MS;
      this.lastMissAt.clear();
      this.broadcast("grid_group_start", this._groupStartPayload(gi));

      await this.delay(GROUP_START_DELAY_MS);
      if (this.isCancelled()) return;

      const groupResults = await this._runSpeedTapGroup(group, round);
      if (this.isCancelled()) return;
      this.roundResults.push(...groupResults);

      this.syncPhase = "group_results";
      this.lastGroupResults = {
        round,
        groupIndex: gi,
        results: groupResults.map((r) => {
          const metrics = getSpeedTapMetrics(r);
          return {
            playerId: r.playerId,
            playerName: this.room.state.players.get(r.playerId)?.name ?? "Unknown",
            completionTimeMs: r.completionTimeMs,
            tapTimesMs: r.tapTimesMs,
            completed: r.completed,
            tapCount: metrics.tapCount,
            averageTapTimeMs: metrics.averageTapTimeMs,
            fastestTapTimeMs: metrics.fastestTapTimeMs,
            color: this._laneColor(this._laneOf(r.playerId, group)),
          };
        }),
      };
      this.broadcast("grid_group_results", this.lastGroupResults);

      await this.delay(RESULT_DISPLAY_MS);
      if (this.isCancelled()) return;
    }

    const outcome = scoreSpeedTapRoundDetailed(this.roundResults);
    this.pendingScores = outcome.scores;
    this.lastRoundScores = Object.fromEntries(outcome.scores);
    this.lastCategoryWinners = outcome.categoryWinners;
    this.lastPlacements = outcome.placements;
    this.syncPhase = "round_scores";
    this.broadcast("grid_round_scores", this._roundScoresPayload());

    // P4: keep the award cards up before BaseGame moves on to round_end.
    await this.delay(AWARDS_DISPLAY_MS);
  }

  private async _runSpeedTapGroup(
    group: string[],
    round: number,
  ): Promise<SpeedTapPlayerResult[]> {
    const racers: string[] = [];
    const now = Date.now();
    group.forEach((playerId) => {
      if (!this.isPlayerActive(this.room.state.players.get(playerId))) return;
      const lane = this._laneOf(playerId, group);
      const run: ActiveSpeedTap = {
        playerId,
        lane,
        color: this._laneColor(lane),
        currentPhoneIndex: -1,
        previousPhoneIndex: -1,
        // Practice and round 1 share `round`; keep their target orders apart.
        rng: seededRng(
          stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:seq:${playerId}`),
        ),
        litAt: now,
        tapTimesMs: [],
        startedAt: now,
        finishedAt: null,
        totalTaps: this.totalTaps,
        completed: false,
      };
      this.activeSpeedTaps.set(playerId, run);
      racers.push(playerId);
      // Chosen one racer at a time so concurrent targets never overlap.
      this._advanceTarget(run, now);
    });

    this._startTargetWatchdog();
    await this._waitForAllSpeedTapsComplete(racers);
    this._stopTargetWatchdog();

    const endedAt = Date.now();
    const results: SpeedTapPlayerResult[] = [];
    for (const playerId of [...this.activeSpeedTaps.keys()]) {
      const run = this.activeSpeedTaps.get(playerId)!;
      if (run.currentPhoneIndex >= 0) {
        this._sendLight(run, run.currentPhoneIndex, false);
        run.currentPhoneIndex = -1;
      }
      const finished = run.finishedAt !== null && run.tapTimesMs.length >= run.totalTaps;
      results.push({
        playerId: run.playerId,
        // G10-4: each racer's own finish time, not the whole group's.
        completionTimeMs: finished
          ? run.finishedAt! - run.startedAt
          : Math.min(endedAt - run.startedAt, MODE1_ROUND_CAP_MS),
        tapTimesMs: run.tapTimesMs,
        completed: finished,
      });
    }
    this.activeSpeedTaps.clear();

    return results;
  }

  private _handleSpeedTap(sessionId: string): void {
    const phoneIndex = this.phoneAssignments.findIndex((a) => a.phoneId === sessionId);
    if (phoneIndex < 0) return;

    // G10-1: targets never overlap, so at most one run is waiting on this phone.
    let run: ActiveSpeedTap | undefined;
    for (const candidate of this.activeSpeedTaps.values()) {
      if (!candidate.completed && candidate.currentPhoneIndex === phoneIndex) {
        run = candidate;
        break;
      }
    }
    if (!run) {
      this._reportMiss(phoneIndex);
      return;
    }

    const now = Date.now();
    const tapTime = now - run.litAt;
    run.tapTimesMs.push(tapTime);

    this._sendLight(run, phoneIndex, false, true);
    run.previousPhoneIndex = phoneIndex;
    run.currentPhoneIndex = -1;

    // Progress goes to the racer's own phone and the TV (GX-11: the tapped
    // phone's owner is usually somebody else).
    this.send(run.playerId, "grid_tap_confirmed", this._tapConfirmedPayload(run));
    this.sendToViewScreens("grid_tap_progress", this._progressPayload(run));

    if (run.tapTimesMs.length >= run.totalTaps) {
      run.completed = true;
      run.finishedAt = now;
      this.broadcast("grid_player_complete", this._completePayload(run));
      this._checkAllSpeedTapsDone();
    } else {
      this._advanceTarget(run, now);
    }
  }

  /**
   * A phone nobody is chasing was slapped mid-run (a racer hit the wrong
   * cell). The phone buzzes on its own; the TV marks the cell. Only after GO
   * while some run is still going, at most once per MISS_COOLDOWN_MS a phone.
   */
  private _reportMiss(phoneIndex: number): void {
    if (this.syncPhase !== "playing") return;
    const now = Date.now();
    if (now < this.groupGoAt) return;
    let racing = false;
    for (const r of this.activeSpeedTaps.values()) {
      if (!r.completed) {
        racing = true;
        break;
      }
    }
    if (!racing) return;
    if (now - (this.lastMissAt.get(phoneIndex) ?? -Infinity) < MISS_COOLDOWN_MS) return;
    this.lastMissAt.set(phoneIndex, now);
    this.sendToViewScreens("grid_miss", { phoneIndex });
  }

  /** Pick and light the run's next target (or leave it at -1 if none is tappable). */
  private _advanceTarget(run: ActiveSpeedTap, now: number): void {
    const next = pickNextTarget(this._candidatePhones(run), run.previousPhoneIndex, run.rng);
    run.currentPhoneIndex = next;
    run.litAt = now;
    if (next >= 0) this._sendLight(run, next, true);
  }

  /**
   * Phones `run` may be sent to next: live phones in its lane that no other
   * run is targeting. If the whole lane is offline, fall back to live phones
   * outside the other racers' lanes, then to any free live phone.
   */
  private _candidatePhones(run: ActiveSpeedTap): number[] {
    const taken = new Set<number>();
    const otherLanes = new Set<number>();
    for (const other of this.activeSpeedTaps.values()) {
      if (other === run) continue;
      if (other.currentPhoneIndex >= 0) taken.add(other.currentPhoneIndex);
      if (!other.completed) otherLanes.add(other.lane);
    }
    const free: number[] = [];
    for (let i = 0; i < this.phoneAssignments.length; i++) {
      if (!taken.has(i) && this._isPhoneLive(i)) free.push(i);
    }
    if (this.concurrentPlayerCount <= 1) return free;

    const inLane = free.filter((i) => this.phoneAssignments[i].groupIndex === run.lane);
    if (inLane.length > 0) return inLane;
    const unclaimed = free.filter((i) => !otherLanes.has(this.phoneAssignments[i].groupIndex));
    return unclaimed.length > 0 ? unclaimed : free;
  }

  /**
   * A phone can be lit only while its owner's session is connected and in
   * the game: not sitting out after a drop (the room ignores that phone's
   * taps, so a light there would run the racer out to the cap) and not
   * eliminated.
   */
  private _isPhoneLive(phoneIndex: number): boolean {
    const assignment = this.phoneAssignments[phoneIndex];
    if (!assignment || !assignment.phoneId) return false;
    const owner = this.room.state.players.get(assignment.phoneId);
    return owner?.isConnected === true && this.isPlayerActive(owner);
  }

  /** G10-3: move runs off phones that went offline; retry runs with no target. */
  private _retargetStalledRuns(): void {
    const now = Date.now();
    for (const run of this.activeSpeedTaps.values()) {
      if (run.completed) continue;
      if (run.currentPhoneIndex >= 0 && this._isPhoneLive(run.currentPhoneIndex)) continue;
      if (run.currentPhoneIndex >= 0) {
        this._sendLight(run, run.currentPhoneIndex, false);
        run.currentPhoneIndex = -1;
      }
      this._advanceTarget(run, now);
    }
  }

  private _startTargetWatchdog(): void {
    this._stopTargetWatchdog();
    this.targetWatchdog = setInterval(() => {
      if (this.isCancelled()) return;
      this._retargetStalledRuns();
    }, TARGET_WATCHDOG_MS);
  }

  private _stopTargetWatchdog(): void {
    if (this.targetWatchdog) {
      clearInterval(this.targetWatchdog);
      this.targetWatchdog = null;
    }
  }

  /**
   * Light/unlight `phoneIndex` for `run` on that phone and on the TV.
   * `tapped` marks an unlight caused by a landed tap (the TV ripples it).
   */
  private _sendLight(run: ActiveSpeedTap, phoneIndex: number, lit: boolean, tapped = false): void {
    const assignment = this.phoneAssignments[phoneIndex];
    if (!assignment) return;
    if (assignment.phoneId) {
      this.send(assignment.phoneId, "grid_phone_light", this._lightPayload(run, phoneIndex, lit));
    }
    this.sendToViewScreens("grid_phone_state", {
      ...this._phoneStatePayload(run, phoneIndex, lit),
      ...(tapped ? { tapped: true } : {}),
    });
  }

  private _waitForAllSpeedTapsComplete(playerIds: string[]): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.tapTimeout) {
        clearTimeout(this.tapTimeout);
        this.tapTimeout = null;
      }

      const waitToken = ++this.tapWaitToken;
      this.tapResolve = () => {
        if (this.tapWaitToken !== waitToken) return;
        if (this.tapTimeout) {
          clearTimeout(this.tapTimeout);
          this.tapTimeout = null;
        }
        this.tapResolve = null;
        resolve();
      };

      const timeout = setTimeout(() => {
        if (this.tapWaitToken !== waitToken) return;
        for (const pid of playerIds) {
          const run = this.activeSpeedTaps.get(pid);
          if (run && !run.completed) {
            run.completed = true;
            run.timedOut = true;
            this.broadcast("grid_player_complete", this._completePayload(run));
          }
        }
        this.tapResolve?.();
      }, MODE1_ROUND_CAP_MS);
      this.tapTimeout = timeout;
      this._extraTimers.push(timeout);
      this._checkAllSpeedTapsDone();
    });
  }

  private _checkAllSpeedTapsDone(): void {
    const allDone = [...this.activeSpeedTaps.values()].every(
      (s) => s.completed,
    );
    if (allDone && this.tapResolve) {
      this.tapResolve();
    }
  }

  // ── Payload builders (shared by live broadcasts and resync) ──────

  /** Lane colour for the racer at `lane` in a head-to-head group (null = solo). */
  private _laneColor(lane: number): string | null {
    if (this.concurrentPlayerCount <= 1 || lane < 0) return null;
    return LANE_COLORS[lane % LANE_COLORS.length];
  }

  private _playerName(id: string): string {
    return this.room.state.players.get(id)?.name ?? "Unknown";
  }

  private _setupPayload() {
    return {
      phoneAssignments: this.phoneAssignments,
      concurrentPlayers: this.concurrentPlayerCount,
      gameMode: "speed_tap",
      totalTaps: this.totalTaps,
      musicTrack: MUSIC_TRACK_ID,
      gridLayout: this.gridLayout,
      playerGroups: this.playerGroups.map((group, gi) => ({
        groupIndex: gi,
        playerIds: group,
        playerNames: group.map((id) => this._playerName(id)),
      })),
    };
  }

  private _assignmentPayload(assignment: PhoneAssignment) {
    return {
      displayNumber: assignment.displayNumber,
      color: assignment.color,
      groupIndex: assignment.groupIndex,
      // Lane-aware grid: where this phone lies (0-based), for the mini-map.
      row: assignment.row,
      col: assignment.col,
      totalGroups: this.playerGroups.length,
      gridLayout: this.gridLayout,
    };
  }

  private _roundStartPayload() {
    return {
      round: this.currentRound,
      gameMode: "speed_tap",
      totalTaps: this.totalTaps,
      practice: this.isPracticeRoundNow(),
      concurrentPlayers: this.concurrentPlayerCount,
    };
  }

  private _lanes(gi: number) {
    const group = this.playerGroups[gi] ?? [];
    return group.map((playerId) => {
      const lane = this._laneOf(playerId, group);
      return {
        playerId,
        playerName: this._playerName(playerId),
        // The racer's phone block (`PhoneAssignment.groupIndex`) head-to-head.
        lane,
        color: this._laneColor(lane),
      };
    });
  }

  private _announcePayload(gi: number, readyDurationMs: number) {
    const group = this.playerGroups[gi] ?? [];
    return {
      round: this.currentRound,
      groupIndex: gi,
      totalGroups: this.playerGroups.length,
      playerIds: [...group],
      playerNames: group.map((id) => this._playerName(id)),
      lanes: this._lanes(gi),
      readyDurationMs,
      gridLayout: this.gridLayout,
      concurrentPlayers: this.concurrentPlayerCount,
    };
  }

  private _groupStartPayload(gi: number) {
    const group = this.playerGroups[gi] ?? [];
    const now = Date.now();
    return {
      round: this.currentRound,
      groupIndex: gi,
      playerIds: [...group],
      playerNames: group.map((id) => this._playerName(id)),
      lanes: this._lanes(gi),
      // P7: relative times (clock-skew safe) for the TV's 3·2·1·GO and run clock.
      startsInMs: Math.max(0, this.groupGoAt - now),
      runCapMs: MODE1_ROUND_CAP_MS,
      runEndsInMs: Math.max(0, this.groupGoAt + MODE1_ROUND_CAP_MS - now),
    };
  }

  /** Colour a lit phone shows: the racer's lane colour, else the phone's own. */
  private _litColor(run: ActiveSpeedTap, phoneIndex: number): string {
    return run.color ?? this.phoneAssignments[phoneIndex]?.color ?? LANE_COLORS[0];
  }

  /**
   * G10-5: the lit phone shows the ACTIVE racer's name and progress (the
   * phone's owner is usually someone else).
   */
  private _lightPayload(run: ActiveSpeedTap, phoneIndex: number, lit: boolean) {
    return {
      playerId: run.playerId,
      playerName: this._playerName(run.playerId),
      phoneIndex,
      color: this._litColor(run, phoneIndex),
      lit,
      tapNumber: run.tapTimesMs.length,
      totalTaps: run.totalTaps,
      lastTapTimeMs: run.tapTimesMs[run.tapTimesMs.length - 1] ?? 0,
    };
  }

  private _phoneStatePayload(run: ActiveSpeedTap, phoneIndex: number, lit: boolean) {
    return {
      playerId: run.playerId,
      phoneIndex,
      color: this._litColor(run, phoneIndex),
      lit,
    };
  }

  private _tapConfirmedPayload(run: ActiveSpeedTap) {
    return {
      playerId: run.playerId,
      tapNumber: run.tapTimesMs.length,
      tapTimeMs: run.tapTimesMs[run.tapTimesMs.length - 1] ?? 0,
      totalTaps: run.totalTaps,
    };
  }

  private _progressPayload(run: ActiveSpeedTap) {
    return {
      playerId: run.playerId,
      playerName: this._playerName(run.playerId),
      tapNumber: run.tapTimesMs.length,
      totalTaps: run.totalTaps,
      tapTimeMs: run.tapTimesMs[run.tapTimesMs.length - 1] ?? 0,
    };
  }

  private _completePayload(run: ActiveSpeedTap) {
    const finished = run.finishedAt !== null;
    const completionTimeMs = finished
      ? run.finishedAt! - run.startedAt
      : Math.min(Date.now() - run.startedAt, MODE1_ROUND_CAP_MS);
    const metrics = getSpeedTapMetrics({
      playerId: run.playerId,
      completionTimeMs,
      tapTimesMs: run.tapTimesMs,
      completed: finished,
    });
    return {
      playerId: run.playerId,
      playerName: this._playerName(run.playerId),
      completionTimeMs,
      averageTapTimeMs: metrics.averageTapTimeMs,
      fastestTapTimeMs: metrics.fastestTapTimeMs,
      ...(run.timedOut ? { timedOut: true } : {}),
    };
  }

  private _roundScoresPayload() {
    return {
      round: this.currentRound,
      scores: { ...(this.lastRoundScores ?? {}) },
      practice: this.isPracticeRoundNow(),
      // P4: the three prizes (a tie lists each tied player) and every racer's place.
      categoryWinners: this.lastCategoryWinners.map((w) => ({
        ...w,
        playerName: this._playerName(w.playerId),
      })),
      placements: this.lastPlacements.map((p) => ({
        ...p,
        playerName: this._playerName(p.playerId),
      })),
      displayMs: AWARDS_DISPLAY_MS,
    };
  }

  // ── Utilities ─────────────────────────────────────────────────────

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /**
   * P10: a fresh (seeded) turn order each round, so the host — first to join
   * — doesn't always race first and head-to-head pairings vary. Lanes stay
   * the racers' positions in their group, so phone blocks never move.
   */
  private _shuffleTurnOrder(round: number): void {
    const ids = this.playerGroups.flat();
    if (ids.length < 2) return;
    const order = seededShuffle(ids, stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:order`));
    this.playerGroups = buildPlayerGroups(order, this.concurrentPlayerCount);
  }

  /**
   * Re-broadcast the current grid setup every round so remounted TV/phone
   * screens always recover their placement state before gameplay resumes.
   */
  private _syncGridSetupState(): void {
    this.broadcast("grid_setup", this._setupPayload());

    for (const assignment of this.phoneAssignments) {
      if (!assignment.phoneId) continue;
      this.send(assignment.phoneId, "grid_phone_assignment", this._assignmentPayload(assignment));
    }
  }

  private _waitForAdminGridReady(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.gridReadyResolve = resolve;
      this.waitingAdminEndsAt = Date.now() + GRID_READY_TIMEOUT_MS;

      // Broadcast that we're waiting for admin confirmation
      // `timeoutMs` = time left (P2: the TV and host phone count it down).
      this.broadcast("grid_waiting_for_admin", {
        message: "Waiting for host to confirm phone placement",
        timeoutMs: GRID_READY_TIMEOUT_MS,
        totalMs: GRID_READY_TIMEOUT_MS,
      });

      // Auto-proceed only when the placement clock runs out (P2).
      const timeout = setTimeout(() => {
        this.gridReadyResolve = null;
        resolve();
      }, GRID_READY_TIMEOUT_MS);
      this._extraTimers.push(timeout);
    });
  }
}
