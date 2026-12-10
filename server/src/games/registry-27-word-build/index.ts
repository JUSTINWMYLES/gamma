/**
 * server/src/games/registry-27-word-build/index.ts
 *
 * "Word Build" — team-based physical phone arrangement word game.
 *
 * Mechanic
 * ───────
 * - Players are split into 2 teams (reshuffled every round).
 * - A word (5–10 letters) is selected and split into consecutive fragments,
 *   one per team member's phone. Phones show their letters and the number of
 *   pieces, never where their piece goes: working out the order IS the game.
 * - Players physically arrange their phones to spell the word before the
 *   build timer (the lobby "Time limit", 60 s by default) runs out.
 * - One random phone per team holds the "Done" button; any teammate can
 *   also press "We got it", so a quiet holder can't strand the team.
 * - After both teams lock in (or time expires) the word is revealed and each
 *   team that locked in is judged by the OTHER team ("Did Team A spell
 *   it?"), so nobody certifies their own word. If the other team has nobody
 *   connected, the team confirms itself and the TV shows that claim. A claim
 *   nobody judges in time stands.
 * - First correct team: 100 points, second correct team: 50.
 *
 * Server messages → clients:
 *   "wb_round_setup"   (phones) { serverTimestamp, practice, teams, myTeamId, myFragment,
 *                                 teamSize, hasDoneButton, roundDurationMs, remainingMs }
 *   "wb_round_go"      { serverTimestamp, practice, roundDurationMs, remainingMs, teams }
 *                      (TVs; phones without an assignment treat it as "sit this one out")
 *   "wb_teams_update"  { teams, teamId, droppedName, lettersMoved }   (after a drop)
 *   "wb_team_done"     { teamId, timestamp, elapsedMs, byName }
 *   "wb_round_reveal"  { correctWord, validWords }
 *   "wb_judging"       { claims: Claim[], remainingMs, totalMs }
 *   "wb_verdict"       Claim                                         (a claim was judged)
 *   "wb_round_result"  { teamResults, winnerTeamId, scores, correctWord, validWords, practice }
 *   "round_skipped"    { reason }
 *   where Claim = { teamId, judgeTeamId, selfJudge, elapsedMs, doneByName,
 *                   judgeHolderName, verdict, source, byName }
 *
 * `sendRoundStateSync` replays the current stage (build / confirm / results)
 * as an idempotent sequence of the messages above, for phones and TVs alike.
 *
 * Client messages ← players:
 *   { action: "wb_done" }                                  any member of the team
 *   { action: "wb_confirm", correct: boolean, teamId? }    a member of the judging team
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededRng, stringSeed } from "../../utils/rng";
import {
  selectWord,
  splitWordIntoFragments,
  mergeDroppedFragment,
  assignTeams,
  scoreRoundResults,
  teamPointsFor,
  buildDurationSecs,
  ROUND_DURATION_SECS,
  FIRST_CORRECT_POINTS,
  MIN_PLAYERS,
  MAX_PLAYERS,
  type TeamAssignment,
  type TeamResult,
  type WordEntry,
  type Fragment,
} from "./wordBuildLogic";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Time the judging team has to give a verdict (ms). Fixed. */
export const CONFIRM_DURATION_MS = 15_000;

/** Time to display results before moving on (ms). Fixed. */
export const RESULTS_DISPLAY_MS = 5_000;

// ── Per-round tracking ────────────────────────────────────────────────────────

interface PlayerAssignment {
  sessionId: string;
  teamId: string;
  fragment: Fragment;
  hasDoneButton: boolean;
}

/** build → (Done pressed by both teams / timer) → confirm → results. */
type RoundStage = "build" | "confirm" | "results";

/** How a claim's verdict was reached. */
type VerdictSource = "judge" | "self" | "unchallenged";

/** A team that pressed Done, waiting for (or holding) its verdict. */
interface Claim {
  teamId: string;
  /** The team that judges it: the other team, or itself when nobody else is connected. */
  judgeTeamId: string;
  selfJudge: boolean;
  verdict: boolean | null;
  source: VerdictSource | null;
  /** Name of the player who gave the verdict. */
  byName: string | null;
}

interface RoundData {
  word: WordEntry;
  teams: TeamAssignment[];
  assignments: Map<string, PlayerAssignment>;
  roundStartMs: number;
  roundDurationMs: number;
  practice: boolean;

  /** Team completion times (server clock). */
  teamDone: Map<string, number>;
  /** Who pressed Done for each team (display name). */
  teamDoneBy: Map<string, string>;

  /** One claim per team that pressed Done, created when judging starts. */
  claims: Map<string, Claim>;

  stage: RoundStage;

  /** Server time the confirm stage ends (0 outside the confirm stage). */
  confirmEndsAt: number;

  /** Ends the build / confirm wait early; null when nothing is waiting. */
  resolveStage: (() => void) | null;

  /** Per-player points computed at results (migrated on reconnect). */
  scores: Map<string, number>;
  /** Per-team points computed at results. */
  teamPoints: Map<string, number>;
}

// ── Input types ───────────────────────────────────────────────────────────────

interface WordBuildInput {
  action?: unknown;
  correct?: unknown;
  teamId?: unknown;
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
  /** The lobby "Time limit" sets the build stage; judging and results are fixed. */
  static override defaultTimeLimitSecs = ROUND_DURATION_SECS;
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
    const seedBase = `${this.seedPrefix}:${this.roundSeedKey(roundNum)}`;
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

    // The host's lobby "Time limit" drives the build stage (default 60 s).
    const buildSecs = buildDurationSecs(this.room.state.gameConfig.timeLimitSecs);
    const roundDurationMs = buildSecs * 1000;

    const rd: RoundData = {
      word: wordEntry,
      teams,
      assignments,
      roundStartMs: Date.now(),
      roundDurationMs,
      practice: this.isPracticeRoundNow(),
      teamDone: new Map(),
      teamDoneBy: new Map(),
      claims: new Map(),
      stage: "build",
      confirmEndsAt: 0,
      resolveStage: null,
      scores: new Map(),
      teamPoints: new Map(),
    };
    this.round = rd;

    // ── 4. Send assignments to each player ────────────────────────────────
    for (const [sessionId, assignment] of assignments) {
      this.send(sessionId, "wb_round_setup", this._setupPayload(rd, assignment));
    }

    // TVs (and phones without an assignment) get the shared view.
    this.broadcast("wb_round_go", this._goPayload(rd));

    this.room.state.roundDurationSecs = buildSecs;

    // ── 5. Wait for both teams done or timeout ────────────────────────────
    // G27-1: the timer belongs to THIS round only and is cleared as soon as
    // the wait ends, so a fast round can't leave a live timer behind to end
    // the next round early.
    await this._waitForStage(rd, roundDurationMs);
    if (this.isCancelled() || this.round !== rd) return;

    // ── 6. Reveal phase ──────────────────────────────────────────────────
    rd.stage = "confirm";
    this.broadcast("wb_round_reveal", this._revealPayload(rd));

    // ── 7. Judging phase ─────────────────────────────────────────────────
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
    if (!data || typeof data !== "object") return;
    const input = data as WordBuildInput;

    switch (input.action) {
      case "wb_done":
        this._handleDone(client);
        break;
      case "wb_confirm":
        this._handleConfirm(client, input.correct, input.teamId);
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
   *   build   → assignment (phones) / shared view (TVs, unassigned phones)
   *             + who already locked in
   *   confirm → … + the reveal and the judging state (verdicts so far)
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
    const assignment = isDisplay ? undefined : rd.assignments.get(client.sessionId);

    if (assignment) client.send("wb_round_setup", this._setupPayload(rd, assignment));
    else client.send("wb_round_go", this._goPayload(rd));

    for (const teamId of rd.teamDone.keys()) {
      client.send("wb_team_done", this._teamDonePayload(rd, teamId));
    }
    if (rd.stage === "build") return;

    client.send("wb_round_reveal", this._revealPayload(rd));

    if (rd.stage === "confirm") {
      if (rd.claims.size > 0) client.send("wb_judging", this._judgingPayload(rd));
      return;
    }

    client.send("wb_round_result", this._resultPayload(rd));
  }

  /**
   * A permanently-dropped player leaves their team. During the build stage
   * their letters are shared with the teammates either side of them in the
   * word (so the word can still be spelled), and if they held the Done button
   * it moves to a connected teammate. Everyone gets the new rosters; phones
   * whose letters or button changed get a fresh assignment.
   */
  override onPlayerDropped(sessionId: string): void {
    const rd = this.round;
    if (!rd || rd.stage === "results") return;

    const team = rd.teams.find((t) => t.playerIds.includes(sessionId));
    if (!team) return;

    const droppedName = this._playerName(sessionId);
    const dropped = rd.assignments.get(sessionId);
    rd.assignments.delete(sessionId);
    team.playerIds = team.playerIds.filter((id) => id !== sessionId);

    const changed = new Set<string>();
    const mates = team.playerIds
      .map((id) => rd.assignments.get(id))
      .filter((a): a is PlayerAssignment => a !== undefined);

    let lettersMoved = false;
    if (rd.stage === "build" && dropped && mates.length > 0) {
      const merged = mergeDroppedFragment(mates.map((m) => m.fragment), dropped.fragment);
      mates.forEach((m, i) => {
        if (merged[i].letters !== m.fragment.letters) {
          m.fragment = merged[i];
          changed.add(m.sessionId);
          lettersMoved = true;
        }
      });
    }

    if (dropped?.hasDoneButton && mates.length > 0) {
      const next = mates.find((m) => this._isConnected(m.sessionId)) ?? mates[0];
      next.hasDoneButton = true;
      changed.add(next.sessionId);
    }

    this.broadcast("wb_teams_update", {
      teams: this._teamsPayload(rd),
      teamId: team.teamId,
      droppedName,
      lettersMoved,
    });

    if (rd.stage === "build") {
      for (const id of changed) {
        const a = rd.assignments.get(id);
        if (a) this.send(id, "wb_round_setup", this._setupPayload(rd, a));
      }
      // A team that just emptied no longer holds the round up.
      this._maybeEndBuild(rd);
    } else if (rd.claims.size > 0) {
      // Judging: the judge team's lead may have changed.
      this.broadcast("wb_judging", this._judgingPayload(rd));
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  /** Any member of a team can lock it in ("We got it"). */
  private _handleDone(client: Client): void {
    const rd = this.round;
    if (!rd || rd.stage !== "build") return;

    const assignment = rd.assignments.get(client.sessionId);
    if (!assignment) return;

    // Already done? Re-send the status so a refreshed phone's UI unsticks.
    if (rd.teamDone.has(assignment.teamId)) {
      this.send(client.sessionId, "wb_team_done", this._teamDonePayload(rd, assignment.teamId));
      return;
    }

    rd.teamDone.set(assignment.teamId, Date.now());
    rd.teamDoneBy.set(assignment.teamId, this._playerName(client.sessionId));

    this.broadcast("wb_team_done", this._teamDonePayload(rd, assignment.teamId));
    this._maybeEndBuild(rd);
  }

  /**
   * A member of the judging team rules on a claim. The first verdict on a
   * claim stands; a repeat is re-acknowledged to the sender only.
   */
  private _handleConfirm(client: Client, correct: unknown, teamId: unknown): void {
    const rd = this.round;
    if (!rd || rd.stage !== "confirm") return;
    if (typeof correct !== "boolean") return;

    const assignment = rd.assignments.get(client.sessionId);
    if (!assignment) return;

    let claim: Claim | undefined;
    if (teamId !== undefined) {
      if (typeof teamId !== "string") return;
      claim = rd.claims.get(teamId);
      if (!claim || claim.judgeTeamId !== assignment.teamId) return;
    } else {
      // No target given: the one claim this player judges (the open one first).
      const mine = [...rd.claims.values()].filter((c) => c.judgeTeamId === assignment.teamId);
      claim = mine.find((c) => c.verdict === null) ?? mine[0];
    }
    if (!claim) return;

    if (claim.verdict === null) {
      claim.verdict = correct;
      claim.source = claim.selfJudge ? "self" : "judge";
      claim.byName = this._playerName(client.sessionId);
      this.broadcast("wb_verdict", this._claimPayload(rd, claim));
    } else {
      this.send(client.sessionId, "wb_verdict", this._claimPayload(rd, claim));
    }

    // Every claim has a verdict → end the judging stage now.
    if ([...rd.claims.values()].every((c) => c.verdict !== null)) {
      rd.resolveStage?.();
    }
  }

  /** End the build stage once every team that still has players is done. */
  private _maybeEndBuild(rd: RoundData): void {
    if (rd.stage !== "build") return;
    const live = rd.teams.filter((t) => t.playerIds.length > 0);
    if (live.length > 0 && live.every((t) => rd.teamDone.has(t.teamId))) {
      rd.resolveStage?.();
    }
  }

  // ── Judging phase ─────────────────────────────────────────────────────────

  private async _runConfirmPhase(rd: RoundData): Promise<void> {
    // G27-3: only teams that pressed Done have anything to judge. If no team
    // finished there is nothing to wait for.
    if (rd.teamDone.size === 0) return;

    for (const teamId of rd.teamDone.keys()) {
      // The other team walks over and judges. With nobody connected on the
      // other side, the team confirms itself (the TV shows its claim).
      const other = rd.teams.find((t) => t.teamId !== teamId);
      const otherCanJudge = !!other && other.playerIds.some((id) => this._isConnected(id));
      rd.claims.set(teamId, {
        teamId,
        judgeTeamId: otherCanJudge && other ? other.teamId : teamId,
        selfJudge: !otherCanJudge,
        verdict: null,
        source: null,
        byName: null,
      });
    }

    rd.confirmEndsAt = Date.now() + CONFIRM_DURATION_MS;
    this.broadcast("wb_judging", this._judgingPayload(rd));

    await this._waitForStage(rd, CONFIRM_DURATION_MS);
    rd.confirmEndsAt = 0;

    // Nobody objected in time: the claim stands, so a quiet judge can't
    // cost the other team its points.
    for (const claim of rd.claims.values()) {
      if (claim.verdict === null) {
        claim.verdict = true;
        claim.source = "unchallenged";
      }
    }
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
      judgedCorrect: rd.claims.get(team.teamId)?.verdict ?? null,
    }));

    rd.teamPoints = teamPointsFor(teamResults);
    rd.scores = scoreRoundResults(rd.teams, teamResults);
    rd.stage = "results";

    // Store for scoreRound() (BaseGame never calls it for the practice round).
    this.pendingScores.clear();
    for (const [id, pts] of rd.scores.entries()) {
      this.pendingScores.set(id, pts);
    }

    this.broadcast("wb_round_result", this._resultPayload(rd));
  }

  // ── Payload builders (shared by the live flow and the state sync) ────────

  private _holderId(rd: RoundData, teamId: string): string | null {
    for (const a of rd.assignments.values()) {
      if (a.teamId === teamId && a.hasDoneButton) return a.sessionId;
    }
    return null;
  }

  private _teamsPayload(rd: RoundData) {
    return rd.teams.map((t) => ({
      teamId: t.teamId,
      playerIds: [...t.playerIds],
      playerNames: t.playerIds.map((id) => this._playerName(id)),
      doneHolderId: this._holderId(rd, t.teamId),
    }));
  }

  private _remainingBuildMs(rd: RoundData): number {
    if (rd.stage !== "build") return 0;
    return Math.max(0, rd.roundDurationMs - (Date.now() - rd.roundStartMs));
  }

  /**
   * A phone's assignment. Deliberately carries no fragment position: the
   * team has to work out the order. `teamSize` gives the scale ("one of 4
   * pieces") without saying where this piece goes.
   */
  private _setupPayload(rd: RoundData, assignment: PlayerAssignment) {
    const team = rd.teams.find((t) => t.teamId === assignment.teamId);
    return {
      serverTimestamp: rd.roundStartMs,
      practice: rd.practice,
      teams: this._teamsPayload(rd),
      myTeamId: assignment.teamId,
      myFragment: assignment.fragment.letters,
      teamSize: team ? team.playerIds.length : 1,
      hasDoneButton: assignment.hasDoneButton,
      roundDurationMs: rd.roundDurationMs,
      remainingMs: this._remainingBuildMs(rd),
    };
  }

  private _goPayload(rd: RoundData) {
    return {
      serverTimestamp: rd.roundStartMs,
      practice: rd.practice,
      roundDurationMs: rd.roundDurationMs,
      remainingMs: this._remainingBuildMs(rd),
      teams: this._teamsPayload(rd),
    };
  }

  private _teamDonePayload(rd: RoundData, teamId: string) {
    const timestamp = rd.teamDone.get(teamId) ?? 0;
    return {
      teamId,
      timestamp,
      elapsedMs: Math.max(0, timestamp - rd.roundStartMs),
      byName: rd.teamDoneBy.get(teamId) ?? null,
    };
  }

  private _revealPayload(rd: RoundData) {
    return { correctWord: rd.word.word, validWords: rd.word.validArrangements };
  }

  private _claimPayload(rd: RoundData, claim: Claim) {
    const doneAt = rd.teamDone.get(claim.teamId) ?? rd.roundStartMs;
    const holderId = this._holderId(rd, claim.judgeTeamId);
    return {
      teamId: claim.teamId,
      judgeTeamId: claim.judgeTeamId,
      selfJudge: claim.selfJudge,
      elapsedMs: Math.max(0, doneAt - rd.roundStartMs),
      doneByName: rd.teamDoneBy.get(claim.teamId) ?? null,
      judgeHolderName: holderId ? this._playerName(holderId) : null,
      verdict: claim.verdict,
      source: claim.source,
      byName: claim.byName,
    };
  }

  private _judgingPayload(rd: RoundData) {
    return {
      claims: [...rd.claims.values()].map((c) => this._claimPayload(rd, c)),
      remainingMs: Math.max(0, rd.confirmEndsAt - Date.now()),
      totalMs: CONFIRM_DURATION_MS,
    };
  }

  /**
   * G27-3: `finished` says whether the team pressed Done; `verdict` is only
   * ever non-null for finished teams; `elapsedMs` is measured on the server
   * clock (clients used to subtract their own clock from a server timestamp).
   */
  private _resultPayload(rd: RoundData) {
    let winnerTeamId: string | null = null;
    for (const [teamId, pts] of rd.teamPoints) {
      if (pts === FIRST_CORRECT_POINTS) winnerTeamId = teamId;
    }
    return {
      teamResults: rd.teams.map((team) => {
        const doneAt = rd.teamDone.get(team.teamId);
        const finished = doneAt !== undefined;
        const claim = rd.claims.get(team.teamId);
        return {
          teamId: team.teamId,
          finished,
          completionTimeMs: finished ? doneAt : null,
          elapsedMs: finished ? Math.max(0, doneAt - rd.roundStartMs) : null,
          verdict: finished ? claim?.verdict ?? null : null,
          verdictSource: finished ? claim?.source ?? null : null,
          judgeTeamId: claim?.judgeTeamId ?? null,
          judgedBy: claim?.byName ?? null,
          points: rd.teamPoints.get(team.teamId) ?? 0,
          playerIds: [...team.playerIds],
          playerNames: team.playerIds.map((id) => this._playerName(id)),
        };
      }),
      winnerTeamId,
      scores: Object.fromEntries(rd.scores),
      correctWord: rd.word.word,
      validWords: rd.word.validArrangements,
      practice: rd.practice,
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

  private _isConnected(sessionId: string): boolean {
    return this.room.state.players.get(sessionId)?.isConnected === true;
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
