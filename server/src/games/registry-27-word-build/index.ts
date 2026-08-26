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
 *   "wb_round_setup"   { teams, myTeamId, myFragment, myFragmentIndex, hasDoneButton, roundDurationMs }
 *   "wb_round_go"      { serverTimestamp }
 *   "wb_team_done"     { teamId, timestamp }
 *   "wb_round_reveal"  { correctWord, validWords }
 *   "wb_confirm_start" { teamId, durationMs }
 *   "wb_confirm_received" {}
 *   "wb_round_result"  { teamResults, scores }
 *   "round_skipped"    { reason }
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

interface RoundData {
  word: WordEntry;
  teams: TeamAssignment[];
  assignments: Map<string, PlayerAssignment>;
  roundStartMs: number;
  roundDurationMs: number;

  /** Team completion times. */
  teamDone: Map<string, number>;

  /** Self-report results. */
  teamConfirm: Map<string, boolean>;

  /** Whether the round has ended. */
  ended: boolean;
}

// ── Input types ───────────────────────────────────────────────────────────────

interface WordBuildInput {
  action: "wb_done" | "wb_confirm";
  correct?: boolean;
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
  static override minPlayers = 6;
  static override maxPlayers = 16;

  static override activityLevel: "none" | "some" | "full" = "some";
  static override requiresSameRoom = true;

  private round: RoundData | null = null;
  private roundResolve: (() => void) | null = null;
  // CRITICAL fix: the round's own timeout, tracked separately so _handleDone can
  // clear it when both teams finish. Previously the timeout stayed armed until
  // teardown and its closure read `this.round` — if a NEW round started before
  // it fired, it could mark the new round ended and resolve the new round's
  // promise early (or double-resolve a stale one).
  private roundTimeout: ReturnType<typeof setTimeout> | null = null;
  private usedWords: Set<string> = new Set();
  private pendingScores: Map<string, number> = new Map();
  private _extraTimers: ReturnType<typeof setTimeout>[] = [];
  // S57: confirm-phase poll interval must be cleared on teardown, otherwise it
  // keeps ticking against the captured (then-nulled) `rd` every 200ms forever.
  private _extraIntervals: ReturnType<typeof setInterval>[] = [];

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
  }

  protected override async runRound(roundNum: number): Promise<void> {
    const players = this._activePlayers();

    if (players.length < 6) {
      this.broadcast("round_skipped", { reason: "Not enough connected players (need 6+)" });
      return;
    }

    // ── 1. Assign teams ───────────────────────────────────────────────────
    const playerIds = players.map((p) => p.id);
    // M35: pass a seeded RNG so team assignment is deterministic per
    // (roomCode, round) instead of Math.random.
    const teamRng = seededRng(stringSeed(`${this.room.state.roomCode}:${roundNum}:teams`));
    const [teamA, teamB] = assignTeams(playerIds, teamRng);
    const teams = [teamA, teamB];

    // ── 2. Select word ────────────────────────────────────────────────────
    // Pick a word that fits BOTH team sizes: long enough for the larger team
    // (no empty fragments), short enough for the smaller team (≤2 letters each).
    const minTeamSize = Math.min(teamA.playerIds.length, teamB.playerIds.length);
    const maxTeamSize = Math.max(teamA.playerIds.length, teamB.playerIds.length);
    // M35: seeded word selection (deterministic per roomCode+round).
    const wordRng = seededRng(stringSeed(`${this.room.state.roomCode}:${roundNum}:word`));
    const wordEntry = selectWord(minTeamSize, maxTeamSize, this.usedWords, wordRng);

    if (!wordEntry) {
      this.broadcast("round_skipped", { reason: "No suitable words available" });
      return;
    }

    this.usedWords.add(wordEntry.word);

    // ── 3. Build assignments ──────────────────────────────────────────────
    const assignments = new Map<string, PlayerAssignment>();

    for (const team of teams) {
      const fragments = splitWordIntoFragments(wordEntry.word, team.playerIds.length);
      const doneRng = seededRng(stringSeed(`${this.room.state.roomCode}:${roundNum}:done:${team.teamId}`));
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

    this.round = {
      word: wordEntry,
      teams,
      assignments,
      roundStartMs: now,
      roundDurationMs,
      teamDone: new Map(),
      teamConfirm: new Map(),
      ended: false,
    };

    // ── 4. Send assignments to each player ────────────────────────────────
    for (const [sessionId, assignment] of assignments) {
      this.send(sessionId, "wb_round_setup", {
        teams: teams.map((t) => ({
          teamId: t.teamId,
          playerIds: t.playerIds,
          playerNames: t.playerIds.map((id) => this.room.state.players.get(id)?.name ?? "Unknown"),
        })),
        myTeamId: assignment.teamId,
        myFragment: assignment.fragment.letters,
        myFragmentIndex: assignment.fragment.index,
        hasDoneButton: assignment.hasDoneButton,
        roundDurationMs,
      });
    }

    // Also broadcast to TV/viewer
    this.broadcast("wb_round_go", {
      serverTimestamp: now,
      roundDurationMs,
      teams: teams.map((t) => ({
        teamId: t.teamId,
        playerNames: t.playerIds.map((id) => this.room.state.players.get(id)?.name ?? "Unknown"),
      })),
    });

    // Set round duration for client timers
    this.room.state.roundDurationSecs = ROUND_DURATION_SECS;

    // ── 5. Wait for both teams done or timeout ────────────────────────────
    // CRITICAL fix: capture the round in a local `rd` so the timeout closure
    // can never touch a LATER round's state. The timeout is also cleared when
    // both teams finish (see _handleDone) so it doesn't linger and fire into a
    // subsequent round.
    const rd = this.round;
    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;

      const timeout = setTimeout(() => {
        if (rd && !rd.ended) {
          rd.ended = true;
          resolve();
        }
      }, roundDurationMs);

      this.roundTimeout = timeout;
      this._extraTimers.push(timeout);
    });
    this.roundTimeout = null;

    // ── 6. Reveal phase ──────────────────────────────────────────────────
    this.broadcast("wb_round_reveal", {
      correctWord: wordEntry.word,
      validWords: wordEntry.validArrangements,
    });

    // ── 7. Confirmation phase ────────────────────────────────────────────
    await this._runConfirmPhase();

    // ── 8. Compute results ───────────────────────────────────────────────
    this._computeAndBroadcastResults();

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
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
    for (const i of this._extraIntervals) clearInterval(i);
    this._extraIntervals = [];
    if (this.roundTimeout) {
      clearTimeout(this.roundTimeout);
      this.roundTimeout = null;
    }
    this.round = null;
    this.roundResolve = null;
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
    if (this.pendingScores.has(oldId)) {
      const score = this.pendingScores.get(oldId) ?? 0;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, (this.pendingScores.get(newId) ?? 0) + score);
    }
  }

  /**
   * S52 (theme #1): re-send the player's assignment so a mid-round refresh
   * resumes with their fragment + done-button instead of a blank "waiting"
   * screen. `remainingMs` keeps the countdown honest rather than restarting it.
   */
  override sendRoundStateSync(client: Client): void {
    const rd = this.round;
    if (!rd || rd.ended) return;

    const assignment = rd.assignments.get(client.sessionId);
    if (!assignment) return;

    const teamsPayload = rd.teams.map((t) => ({
      teamId: t.teamId,
      playerIds: t.playerIds,
      playerNames: t.playerIds.map((id) => this.room.state.players.get(id)?.name ?? "Unknown"),
    }));

    client.send("wb_round_setup", {
      teams: teamsPayload,
      myTeamId: assignment.teamId,
      myFragment: assignment.fragment.letters,
      myFragmentIndex: assignment.fragment.index,
      hasDoneButton: assignment.hasDoneButton,
      roundDurationMs: rd.roundDurationMs,
      remainingMs: Math.max(0, rd.roundDurationMs - (Date.now() - rd.roundStartMs)),
    });

    // Also replay the TV's go signal (the phone ignores wb_round_go; the TV
    // ignores wb_round_setup, so one sync payload covers both).
    client.send("wb_round_go", {
      serverTimestamp: rd.roundStartMs,
      roundDurationMs: rd.roundDurationMs,
      teams: rd.teams.map((t) => ({
        teamId: t.teamId,
        playerNames: t.playerIds.map((id) => this.room.state.players.get(id)?.name ?? "Unknown"),
      })),
    });
  }

  /**
   * A permanently-dropped player's assignment must be removed, and if they
   * were the done-button holder the button is reassigned to a remaining
   * teammate — otherwise that team can never lock in and always stalls to the
   * full timeout.
   */
  override onPlayerDropped(sessionId: string): void {
    const rd = this.round;
    if (!rd || rd.ended) return;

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
        this.send(newHolderId, "wb_round_setup", {
          teams: rd.teams.map((t) => ({
            teamId: t.teamId,
            playerIds: t.playerIds,
            playerNames: t.playerIds.map((id) => this.room.state.players.get(id)?.name ?? "Unknown"),
          })),
          myTeamId: newHolder.teamId,
          myFragment: newHolder.fragment.letters,
          myFragmentIndex: newHolder.fragment.index,
          hasDoneButton: true,
          roundDurationMs: rd.roundDurationMs,
          remainingMs: Math.max(0, rd.roundDurationMs - (Date.now() - rd.roundStartMs)),
        });
      }
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleDone(client: Client): void {
    const rd = this.round;
    if (!rd || rd.ended) return;

    const assignment = rd.assignments.get(client.sessionId);
    if (!assignment || !assignment.hasDoneButton) return;

    // Already done?
    if (rd.teamDone.has(assignment.teamId)) return;

    const now = Date.now();
    rd.teamDone.set(assignment.teamId, now);

    this.broadcast("wb_team_done", {
      teamId: assignment.teamId,
      timestamp: now,
    });

    // Check if both teams are done
    if (rd.teamDone.size >= 2) {
      rd.ended = true;
      // CRITICAL fix: clear the round timeout so it can't fire later and end a
      // subsequent round (the closure now reads the captured `rd`, but a stale
      // resolve would still be a no-op — clearing avoids the wasted timer).
      if (this.roundTimeout) {
        clearTimeout(this.roundTimeout);
        this.roundTimeout = null;
      }
      if (this.roundResolve) {
        this.roundResolve();
        this.roundResolve = null;
      }
    }
  }

  private _handleConfirm(client: Client, correct: boolean | undefined): void {
    const rd = this.round;
    if (!rd) return;

    const assignment = rd.assignments.get(client.sessionId);
    if (!assignment || !assignment.hasDoneButton) return;

    // Already confirmed?
    if (rd.teamConfirm.has(assignment.teamId)) return;

    rd.teamConfirm.set(assignment.teamId, correct === true);

    this.send(client.sessionId, "wb_confirm_received", {});

    // Check if both teams have confirmed
    if (rd.teamConfirm.size >= 2) {
      // Will resolve the confirm phase
    }
  }

  // ── Confirm phase ─────────────────────────────────────────────────────────

  private async _runConfirmPhase(): Promise<void> {
    const rd = this.round;
    if (!rd) return;

    // Tell each team's "Done" button holder to confirm
    for (const [, assignment] of rd.assignments) {
      if (assignment.hasDoneButton) {
        this.send(assignment.sessionId, "wb_confirm_start", {
          teamId: assignment.teamId,
          durationMs: CONFIRM_DURATION_MS,
        });
      }
    }

    await new Promise<void>((resolve) => {
      const checkInterval = setInterval(() => {
        if (rd.teamConfirm.size >= 2) {
          clearInterval(checkInterval);
          resolve();
        }
      }, 200);
      this._extraIntervals.push(checkInterval);

      const timeout = setTimeout(() => {
        clearInterval(checkInterval);
        resolve();
      }, CONFIRM_DURATION_MS);

      this._extraTimers.push(timeout);
    });
  }

  // ── Results ───────────────────────────────────────────────────────────────

  private _computeAndBroadcastResults(): void {
    const rd = this.round;
    if (!rd) return;

    const teamResults: TeamResult[] = rd.teams.map((team) => ({
      teamId: team.teamId,
      completionTimeMs: rd.teamDone.get(team.teamId) ?? null,
      selfReportCorrect: rd.teamConfirm.get(team.teamId) ?? null,
    }));

    const scores = scoreRoundResults(rd.teams, teamResults);

    // Store for scoreRound()
    this.pendingScores.clear();
    for (const [id, pts] of scores.entries()) {
      this.pendingScores.set(id, pts);
    }

    this.broadcast("wb_round_result", {
      teamResults: teamResults.map((tr) => ({
        teamId: tr.teamId,
        completionTimeMs: tr.completionTimeMs,
        selfReportCorrect: tr.selfReportCorrect,
        playerNames: rd.teams.find((t) => t.teamId === tr.teamId)
          ?.playerIds.map((id) => this.room.state.players.get(id)?.name ?? "Unknown") ?? [],
      })),
      scores: Object.fromEntries(scores),
      correctWord: rd.word.word,
      validWords: rd.word.validArrangements,
    });
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }
}
