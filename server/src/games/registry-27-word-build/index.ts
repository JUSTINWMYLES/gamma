/**
 * server/src/games/registry-27-word-build/index.ts
 *
 * "Word Build" — team-based physical phone arrangement word game.
 *
 * Mechanic
 * ───────
 * - Players are split into 2 teams.
 * - A word (5–10 letters) is selected and split into consecutive fragments,
 *   one per team member's phone.
 * - Players physically arrange their phones in the correct order to spell
 *   the word within 60 seconds.
 * - One random phone per team has a "Done" button to lock in completion time.
 * - After both teams lock in (or time expires), the correct word is revealed.
 * - The "Done" button holder on each team confirms if their team got it right.
 * - Fastest correct team wins the round.
 *
 * Server messages → clients:
 *   "wb_round_setup"   { teams, myTeamId, myFragment, myFragmentIndex, hasDoneButton, roundDurationMs, remainingMs? }
 *   "wb_round_go"      { serverTimestamp, roundDurationMs, teams, remainingMs? }
 *   "wb_team_done"     { teamId, timestamp, elapsedMs }
 *   "wb_round_reveal"  { correctWord, validWords }
 *   "wb_confirm_start" { teamId, durationMs }      (only to holders of teams that pressed Done)
 *   "wb_confirm_received" { teamId, correct }
 *   "wb_round_result"  { teamResults, scores, correctWord, validWords }
 *   "round_skipped"    { reason }
 *
 * `sendRoundStateSync` replays the current stage (build / confirm / results)
 * as an idempotent sequence of the messages above, for phones and TVs alike.
 *
 * Client messages ← players:
 *   { action: "wb_done" }
 *   { action: "wb_confirm", correct: boolean }
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededRng, stringSeed } from "../../utils/rng";
import {
  selectWord,
  splitWordIntoFragments,
  assignTeams,
  scoreRoundResults,
  ROUND_DURATION_SECS,
  MIN_PLAYERS,
  MAX_PLAYERS,
  type TeamAssignment,
  type TeamResult,
  type WordEntry,
  type Fragment,
} from "./wordBuildLogic";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Time for self-report confirmation phase (ms). */
const CONFIRM_DURATION_MS = 15_000;

/** Time to display results before moving on (ms). */
const RESULTS_DISPLAY_MS = 5_000;

// ── Per-round tracking ────────────────────────────────────────────────────────

interface PlayerAssignment {
  sessionId: string;
  teamId: string;
  fragment: Fragment;
  hasDoneButton: boolean;
}

/** build → (Done pressed by both teams / timer) → confirm → results. */
type RoundStage = "build" | "confirm" | "results";

interface RoundData {
  word: WordEntry;
  teams: TeamAssignment[];
  assignments: Map<string, PlayerAssignment>;
  roundStartMs: number;
  roundDurationMs: number;

  /** Team completion times (server clock). */
  teamDone: Map<string, number>;

  /** Self-report results (only teams that pressed Done may report). */
  teamConfirm: Map<string, boolean>;

  stage: RoundStage;

  /** Server time the confirm stage ends (0 outside the confirm stage). */
  confirmEndsAt: number;

  /** Ends the build / confirm wait early; null when nothing is waiting. */
  resolveStage: (() => void) | null;

  /** Per-player points computed at results (migrated on reconnect). */
  scores: Map<string, number>;
}

// ── Input types ───────────────────────────────────────────────────────────────

interface WordBuildInput {
  action?: unknown;
  correct?: unknown;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class WordBuildGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 10;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  // S17 + CRITICAL fix: mirror GameMeta's bounds but cap max at the lobby limit
  // (16). Previously the class declared no statics — so GammaRoom enforced
  // nothing, a 4-player lobby started a game that skipped every round, and the
  // GameMeta max of 20 was unreachable behind MAX_LOBBY_PLAYERS=16 anyway.
  static override minPlayers = MIN_PLAYERS;
  static override maxPlayers = MAX_PLAYERS;

  static override activityLevel: "none" | "some" | "full" = "some";
  static override requiresSameRoom = true;

  private round: RoundData | null = null;
  /** Reason the current round was skipped (replayed by the state sync). */
  private skipReason: string | null = null;
  private usedWords: Set<string> = new Set();
  private pendingScores: Map<string, number> = new Map();
  private _extraTimers: ReturnType<typeof setTimeout>[] = [];

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
  }

  protected override async runRound(roundNum: number): Promise<void> {
    // GX-03 / GX-05 / G27-1: reset every per-round field synchronously, before
    // the first await. A previous round's (or the practice round's) timers,
    // round data and unscored points must never reach this round.
    this._clearExtraTimers();
    this.round = null;
    this.skipReason = null;
    this.pendingScores.clear();

    const players = this._activePlayers();

    if (players.length < MIN_PLAYERS) {
      this._skipRound(`Not enough connected players (need ${MIN_PLAYERS}+)`);
      return;
    }

    // ── 1. Assign teams ───────────────────────────────────────────────────
    const playerIds = players.map((p) => p.id);
    // M35: pass a seeded RNG so team assignment is deterministic per
    // (roomCode, round) instead of Math.random. The practice round gets its
    // own seed so it doesn't preview round 1's teams.
    const seedBase = `${this.room.state.roomCode}:${this.isPracticeRoundNow() ? "practice" : roundNum}`;
    const teamRng = seededRng(stringSeed(`${seedBase}:teams`));
    const [teamA, teamB] = assignTeams(playerIds, teamRng);
    const teams = [teamA, teamB];

    // ── 2. Select word ────────────────────────────────────────────────────
    // Pick a word that fits BOTH team sizes: long enough for the larger team
    // (no empty fragments), short enough for the smaller team (≤2 letters each).
    const minTeamSize = Math.min(teamA.playerIds.length, teamB.playerIds.length);
    const maxTeamSize = Math.max(teamA.playerIds.length, teamB.playerIds.length);
    // M35: seeded word selection (deterministic per roomCode+round).
    const wordRng = seededRng(stringSeed(`${seedBase}:word`));
    const wordEntry = selectWord(minTeamSize, maxTeamSize, this.usedWords, wordRng);

    if (!wordEntry) {
      this._skipRound("No suitable words available");
      return;
    }

    this.usedWords.add(wordEntry.word);

    // ── 3. Build assignments ──────────────────────────────────────────────
    const assignments = new Map<string, PlayerAssignment>();

    for (const team of teams) {
      const fragments = splitWordIntoFragments(wordEntry.word, team.playerIds.length);
      const doneRng = seededRng(stringSeed(`${seedBase}:done:${team.teamId}`));
      const doneButtonIndex = Math.floor(doneRng() * team.playerIds.length);

      for (let i = 0; i < team.playerIds.length; i++) {
        assignments.set(team.playerIds[i], {
          sessionId: team.playerIds[i],
          teamId: team.teamId,
          fragment: fragments[i],
          hasDoneButton: i === doneButtonIndex,
        });
      }
    }

    const now = Date.now();
    const roundDurationMs = ROUND_DURATION_SECS * 1000;

    const rd: RoundData = {
      word: wordEntry,
      teams,
      assignments,
      roundStartMs: now,
      roundDurationMs,
      teamDone: new Map(),
      teamConfirm: new Map(),
      stage: "build",
      confirmEndsAt: 0,
      resolveStage: null,
      scores: new Map(),
    };
    this.round = rd;

    // ── 4. Send assignments to each player ────────────────────────────────
    for (const [sessionId, assignment] of assignments) {
      this.send(sessionId, "wb_round_setup", this._setupPayload(rd, assignment));
    }

    // Also broadcast to TV/viewer
    this.broadcast("wb_round_go", this._goPayload(rd));

    // Set round duration for client timers
    this.room.state.roundDurationSecs = ROUND_DURATION_SECS;

    // ── 5. Wait for both teams done or timeout ────────────────────────────
    // G27-1: the timer belongs to THIS round only and is cleared as soon as
    // the wait ends, so a fast round can't leave a live 60 s timer behind to
    // end the next round early.
    await this._waitForStage(rd, roundDurationMs);
    if (this.isCancelled() || this.round !== rd) return;

    // ── 6. Reveal phase ──────────────────────────────────────────────────
    rd.stage = "confirm";
    this.broadcast("wb_round_reveal", this._revealPayload(rd));

    // ── 7. Confirmation phase ────────────────────────────────────────────
    await this._runConfirmPhase(rd);
    if (this.isCancelled() || this.round !== rd) return;

    // ── 8. Compute results ───────────────────────────────────────────────
    this._computeAndBroadcastResults(rd);

    await this.delay(RESULTS_DISPLAY_MS);
  }

  protected override scoreRound(_round: number): void {
    for (const [playerId, points] of this.pendingScores.entries()) {
      const player = this.room.state.players.get(playerId);
      if (player) {
        player.score += points;
      }
    }
    this.pendingScores.clear();
  }

  override handleInput(client: Client, data: unknown): void {
    const input = data as WordBuildInput;
    if (!input || !input.action) return;

    switch (input.action) {
      case "wb_done":
        this._handleDone(client);
        break;
      case "wb_confirm":
        this._handleConfirm(client, input.correct);
        break;
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearExtraTimers();
    this.round = null;
    this.skipReason = null;
    this.pendingScores.clear();
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    // Migrate sessionId-keyed round state so a page refresh mid-round keeps the
    // player's assignment (including done-button holder) and pending score.
    // Without this, the holder's refresh made _handleDone/_handleConfirm find no
    // assignment and the team stalled to the full timeout every round (S52).
    if (this.round) {
      if (this.round.assignments.has(oldId)) {
        const assignment = this.round.assignments.get(oldId)!;
        this.round.assignments.delete(oldId);
        this.round.assignments.set(newId, { ...assignment, sessionId: newId });
      }
      for (const team of this.round.teams) {
        for (let i = 0; i < team.playerIds.length; i++) {
          if (team.playerIds[i] === oldId) team.playerIds[i] = newId;
        }
      }
    }
    if (this.round?.scores.has(oldId)) {
      const pts = this.round.scores.get(oldId) ?? 0;
      this.round.scores.delete(oldId);
      this.round.scores.set(newId, pts);
    }
    if (this.pendingScores.has(oldId)) {
      const score = this.pendingScores.get(oldId) ?? 0;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, (this.pendingScores.get(newId) ?? 0) + score);
    }
  }

  /**
   * S52 / G27-2 / GX-02: replay the current stage as an idempotent sequence of
   * the live messages, so a refresh at ANY point of the round resumes:
   *   build   → assignment (phones) / go signal (TVs) + who already locked in
   *   confirm → … + the reveal, and the confirm prompt for a Done holder whose
   *             team finished but hasn't confirmed yet (or its acknowledgement)
   *   results → … + the round result
   * `remainingMs` keeps countdowns honest instead of restarting them.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.skipReason) {
      client.send("round_skipped", { reason: this.skipReason });
      return;
    }
    const rd = this.round;
    if (!rd) return;

    const isDisplay = this.isViewScreenClient(client);
    const assignment = rd.assignments.get(client.sessionId);
    if (!isDisplay && !assignment) return;

    if (assignment) client.send("wb_round_setup", this._setupPayload(rd, assignment));
    // The phone ignores wb_round_go and the TV ignores wb_round_setup.
    if (isDisplay) client.send("wb_round_go", this._goPayload(rd));

    for (const teamId of rd.teamDone.keys()) {
      client.send("wb_team_done", this._teamDonePayload(rd, teamId));
    }
    if (rd.stage === "build") return;

    client.send("wb_round_reveal", this._revealPayload(rd));

    if (rd.stage === "confirm") {
      if (assignment?.hasDoneButton && rd.teamDone.has(assignment.teamId)) {
        const confirmed = rd.teamConfirm.get(assignment.teamId);
        if (confirmed !== undefined) {
          client.send("wb_confirm_received", { teamId: assignment.teamId, correct: confirmed });
        } else {
          client.send("wb_confirm_start", {
            teamId: assignment.teamId,
            durationMs: Math.max(0, rd.confirmEndsAt - Date.now()),
          });
        }
      }
      return;
    }

    client.send("wb_round_result", this._resultPayload(rd));
  }

  /**
   * A permanently-dropped player's assignment must be removed, and if they
   * were the done-button holder the button is reassigned to a remaining
   * teammate — otherwise that team can never lock in and always stalls to the
   * full timeout.
   */
  override onPlayerDropped(sessionId: string): void {
    const rd = this.round;
    if (!rd || rd.stage === "results") return;

    const droppedAssignment = rd.assignments.get(sessionId);
    rd.assignments.delete(sessionId);

    const team = rd.teams.find((t) => t.playerIds.includes(sessionId));
    if (team) {
      team.playerIds = team.playerIds.filter((id) => id !== sessionId);
    }

    if (droppedAssignment?.hasDoneButton && team && team.playerIds.length > 0) {
      const newHolderId = team.playerIds[0];
      const newHolder = rd.assignments.get(newHolderId);
      if (newHolder) {
        newHolder.hasDoneButton = true;
        // Replays the stage too, so a holder handed the button during the
        // confirm stage gets the confirm prompt.
        const holderClient = this._findClient(newHolderId);
        if (holderClient) this.sendRoundStateSync(holderClient);
      }
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleDone(client: Client): void {
    const rd = this.round;
    if (!rd || rd.stage !== "build") return;

    const assignment = rd.assignments.get(client.sessionId);
    if (!assignment || !assignment.hasDoneButton) return;

    // Already done? Re-send the status so a refreshed holder's UI unsticks.
    if (rd.teamDone.has(assignment.teamId)) {
      this.send(client.sessionId, "wb_team_done", this._teamDonePayload(rd, assignment.teamId));
      return;
    }

    const now = Date.now();
    rd.teamDone.set(assignment.teamId, now);

    this.broadcast("wb_team_done", this._teamDonePayload(rd, assignment.teamId));

    // Both teams locked in → end the build stage now.
    if (rd.teams.every((t) => rd.teamDone.has(t.teamId))) {
      rd.resolveStage?.();
    }
  }

  private _handleConfirm(client: Client, correct: unknown): void {
    const rd = this.round;
    if (!rd || rd.stage !== "confirm") return;

    const assignment = rd.assignments.get(client.sessionId);
    if (!assignment || !assignment.hasDoneButton) return;

    // G27-3: only a team that actually pressed Done can claim it was correct.
    if (!rd.teamDone.has(assignment.teamId)) return;

    // Already confirmed? Re-acknowledge (idempotent) instead of going silent.
    if (!rd.teamConfirm.has(assignment.teamId)) {
      rd.teamConfirm.set(assignment.teamId, correct === true);
    }

    this.send(client.sessionId, "wb_confirm_received", {
      teamId: assignment.teamId,
      correct: rd.teamConfirm.get(assignment.teamId) === true,
    });

    // Every team that finished has confirmed → end the confirm stage now.
    if ([...rd.teamDone.keys()].every((teamId) => rd.teamConfirm.has(teamId))) {
      rd.resolveStage?.();
    }
  }

  // ── Confirm phase ─────────────────────────────────────────────────────────

  private async _runConfirmPhase(rd: RoundData): Promise<void> {
    // G27-3: only teams that pressed Done have anything to confirm. If no team
    // finished there is nothing to wait for.
    if (rd.teamDone.size === 0) return;

    rd.confirmEndsAt = Date.now() + CONFIRM_DURATION_MS;

    for (const assignment of rd.assignments.values()) {
      if (assignment.hasDoneButton && rd.teamDone.has(assignment.teamId)) {
        this.send(assignment.sessionId, "wb_confirm_start", {
          teamId: assignment.teamId,
          durationMs: CONFIRM_DURATION_MS,
        });
      }
    }

    await this._waitForStage(rd, CONFIRM_DURATION_MS);
    rd.confirmEndsAt = 0;
  }

  /**
   * Wait until `rd.resolveStage` is called or `ms` elapses. The timer is owned
   * by this wait and cleared the moment it settles (G27-1).
   */
  private _waitForStage(rd: RoundData, ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const finish = () => {
        if (timer !== null) {
          clearTimeout(timer);
          const i = this._extraTimers.indexOf(timer);
          if (i !== -1) this._extraTimers.splice(i, 1);
          timer = null;
        }
        if (rd.resolveStage === finish) rd.resolveStage = null;
        resolve();
      };
      rd.resolveStage = finish;
      timer = setTimeout(finish, ms);
      this._extraTimers.push(timer);
    });
  }

  // ── Results ───────────────────────────────────────────────────────────────

  private _computeAndBroadcastResults(rd: RoundData): void {
    const teamResults: TeamResult[] = rd.teams.map((team) => ({
      teamId: team.teamId,
      completionTimeMs: rd.teamDone.get(team.teamId) ?? null,
      selfReportCorrect: rd.teamDone.has(team.teamId)
        ? rd.teamConfirm.get(team.teamId) ?? null
        : null,
    }));

    rd.scores = scoreRoundResults(rd.teams, teamResults);
    rd.stage = "results";

    // Store for scoreRound()
    this.pendingScores.clear();
    for (const [id, pts] of rd.scores.entries()) {
      this.pendingScores.set(id, pts);
    }

    this.broadcast("wb_round_result", this._resultPayload(rd));
  }

  // ── Payload builders (shared by the live flow and the state sync) ────────

  private _teamsPayload(rd: RoundData) {
    return rd.teams.map((t) => ({
      teamId: t.teamId,
      playerIds: [...t.playerIds],
      playerNames: t.playerIds.map((id) => this._playerName(id)),
    }));
  }

  private _remainingBuildMs(rd: RoundData): number {
    if (rd.stage !== "build") return 0;
    return Math.max(0, rd.roundDurationMs - (Date.now() - rd.roundStartMs));
  }

  private _setupPayload(rd: RoundData, assignment: PlayerAssignment) {
    return {
      teams: this._teamsPayload(rd),
      myTeamId: assignment.teamId,
      myFragment: assignment.fragment.letters,
      myFragmentIndex: assignment.fragment.index,
      hasDoneButton: assignment.hasDoneButton,
      roundDurationMs: rd.roundDurationMs,
      remainingMs: this._remainingBuildMs(rd),
    };
  }

  private _goPayload(rd: RoundData) {
    return {
      serverTimestamp: rd.roundStartMs,
      roundDurationMs: rd.roundDurationMs,
      remainingMs: this._remainingBuildMs(rd),
      teams: rd.teams.map((t) => ({
        teamId: t.teamId,
        playerNames: t.playerIds.map((id) => this._playerName(id)),
      })),
    };
  }

  private _teamDonePayload(rd: RoundData, teamId: string) {
    const timestamp = rd.teamDone.get(teamId) ?? 0;
    return { teamId, timestamp, elapsedMs: Math.max(0, timestamp - rd.roundStartMs) };
  }

  private _revealPayload(rd: RoundData) {
    return { correctWord: rd.word.word, validWords: rd.word.validArrangements };
  }

  /**
   * G27-3: `finished` says whether the team pressed Done; `selfReportCorrect`
   * is only ever non-null for finished teams; `elapsedMs` is measured on the
   * server clock (clients used to subtract their own clock from a server
   * timestamp).
   */
  private _resultPayload(rd: RoundData) {
    return {
      teamResults: rd.teams.map((team) => {
        const doneAt = rd.teamDone.get(team.teamId);
        const finished = doneAt !== undefined;
        return {
          teamId: team.teamId,
          finished,
          completionTimeMs: finished ? doneAt : null,
          elapsedMs: finished ? Math.max(0, doneAt - rd.roundStartMs) : null,
          selfReportCorrect: finished ? rd.teamConfirm.get(team.teamId) ?? null : null,
          playerNames: team.playerIds.map((id) => this._playerName(id)),
        };
      }),
      scores: Object.fromEntries(rd.scores),
      correctWord: rd.word.word,
      validWords: rd.word.validArrangements,
    };
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  private _skipRound(reason: string): void {
    this.skipReason = reason;
    this.broadcast("round_skipped", { reason });
  }

  private _clearExtraTimers(): void {
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
    if (this.round) this.round.resolveStage = null;
  }

  private _findClient(sessionId: string): Client | undefined {
    for (const c of this.room.clients as Iterable<Client>) {
      if (c.sessionId === sessionId) return c;
    }
    return undefined;
  }

  private _playerName(id: string): string {
    return this.room.state.players.get(id)?.name ?? "Unknown";
  }

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }
}
