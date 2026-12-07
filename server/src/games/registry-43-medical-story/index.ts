/**
 * server/src/games/registry-43-medical-story/index.ts
 *
 * "Medical Story" — collaborative medical comedy game.
 *
 * Mechanic
 * ───────
 * A patient arrives by ambulance and the lobby votes to assign roles:
 * patient, doctor, and nurse. The remaining players are bystanders (purely
 * cosmetic — roles don't affect gameplay). The group then works through
 * four creative submission + voting phases:
 *
 *   1. Complaint  — describe the patient's primary complaint + select a body part
 *   2. Diagnosis  — invent a fake medical term + select a body part
 *   3. Procedure  — devise an emergency procedure name + pick an action
 *   4. Catchphrase — complete "That's why they call me ___." (matches the
 *      player prompt in MedicalStory.svelte; the design doc words it as
 *      "well that's why they call me the ___ doctor in the country").
 *
 * After each submission phase, all players vote for the funniest entry.
 * The winning author earns points.
 *
 * Server messages → clients:
 *   "ms_role_phase"         { playerList, durationMs, serverTimestamp }
 *   "ms_roles_assigned"     { roles }
 *   "ms_phase_preview"      { phase, durationMs, serverTimestamp, history }
 *   "ms_submission_phase"   { phase, durationMs, serverTimestamp, bodyParts?, actions?, tests?, history, promptExamples? }
 *   "ms_submit_ack"         { accepted, reason? }
 *   "ms_voting_phase"       { phase, submissions, durationMs, serverTimestamp, history }
 *   "ms_vote_ack"           {}
 *   "ms_results_pending"    { phase, history }
 *   "ms_phase_result"       { phase, results, phaseWinner, phaseWinners, points, history }
 *   "ms_role_vote_ack"      {}                 (resync only: role vote already cast)
 *   "ms_round_recap"        { phaseWinners, scores, history, recapTimeline }
 *   "round_skipped"         { reason }
 *
 * Client messages ← players:
 *   { action: "ms_role_vote", patient: string, doctor: string, nurse: string }
 *   { action: "ms_submit", text: string, bodyPart?: string, action?: string, tests?: string[] }
 *   { action: "ms_vote", targetPlayerId: string }
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import {
  tallyRoleVotes,
  assignRolesRandomly,
  normalizeSubmission,
  isValidBodyPart,
  isValidAction,
  normalizeFunnyTests,
  haveAllExpectedPlayersResponded,
  tallySubmissionVotes,
  computePhasePoints,
  BODY_PARTS,
  ACTIONS,
  FUNNY_TESTS,
  PHASES,
  ROLE_VOTE_DURATION_SECS,
  SUBMISSION_DURATION_SECS,
  PHASE_PREVIEW_SECS,
  VOTING_DURATION_SECS,
  RESULTS_PENDING_MS,
  RESULTS_DISPLAY_MS,
  RECAP_DISPLAY_MS,
  RECAP_STEP_MS,
  getPhaseVoteWeight,
  type Phase as GamePhase,
  type Role,
  type Submission,
  type VoteResult,
} from "./medicalStoryLogic";
import { seededRng, stringSeed } from "../../utils/rng";

// ── Input types ───────────────────────────────────────────────────────────────

/** Raw `game_input` payload — every field is untrusted (types unchecked). */
interface MedicalStoryInput {
  action?: unknown;
  // role vote
  patient?: unknown;
  doctor?: unknown;
  nurse?: unknown;
  // submission
  text?: unknown;
  bodyPart?: unknown;
  actionName?: unknown; // "action" conflicts with the action field
  tests?: unknown;
  // vote
  targetPlayerId?: unknown;
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Deep-copy JSON-like data, rewriting every string value/key equal to `oldId`. */
function replaceIdDeep<T>(value: T, oldId: string, newId: string): T {
  if (typeof value === "string") return (value === oldId ? newId : value) as T;
  if (Array.isArray(value)) return value.map((item) => replaceIdDeep(item, oldId, newId)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key === oldId ? newId : key] = replaceIdDeep(item, oldId, newId);
    }
    return out as T;
  }
  return value;
}

interface PhaseHistoryEntry {
  phase: GamePhase;
  winner: VoteResult | null;
}

interface RecapTimelineEntry {
  phase: GamePhase;
  revealAtMs: number;
  winner: VoteResult | null;
}

// ── Per-round tracking ────────────────────────────────────────────────────────

interface RoundData {
  /** Assigned roles for this round. */
  roles: Map<string, Role>;
  /** Role votes: voterId → { patient, doctor, nurse } */
  roleVotes: Map<string, { patient: string; doctor: string; nurse: string }>;
  /** Current creative phase. */
  currentPhase: GamePhase | null;
  /** Submissions for the current phase. */
  submissions: Map<string, Submission>;
  /** Votes for the current phase: voterId → targetPlayerId */
  phaseVotes: Map<string, string>;
  /** Players who have submitted. */
  submittedPlayers: Set<string>;
  /** Players who have voted. */
  votedPlayers: Set<string>;
  /** Winners per phase. */
  phaseWinners: Map<GamePhase, VoteResult | null>;
  /** Ordered history of revealed phase winners for the round. */
  history: PhaseHistoryEntry[];
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class MedicalStoryGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override minPlayers = 3;
  static override maxPlayers = 12;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 6;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  private round: RoundData | null = null;
  private pendingScores: Map<string, number> = new Map();
  private _extraTimers: ReturnType<typeof setTimeout>[] = [];
  private roleVoteTimeout: ReturnType<typeof setTimeout> | null = null;
  private roleVoteInterval: ReturnType<typeof setInterval> | null = null;
  private submissionTimeout: ReturnType<typeof setTimeout> | null = null;
  private submissionInterval: ReturnType<typeof setInterval> | null = null;
  private votingTimeout: ReturnType<typeof setTimeout> | null = null;
  private votingInterval: ReturnType<typeof setInterval> | null = null;

  // Resolve callbacks for async phase waits
  private roleVoteResolve: (() => void) | null = null;
  private submissionResolve: (() => void) | null = null;
  private votingResolve: (() => void) | null = null;
  private expectedRoleVotePlayerIds: string[] = [];
  private expectedSubmissionPlayerIds: string[] = [];
  private expectedVotingPlayerIds: string[] = [];
  private roundPlayerIds: string[] = [];

  /**
   * M21 (theme #1): most recent one-shot phase broadcast (type + payload) so a
   * client that refreshed mid-round can be re-sent it via `sendRoundStateSync`.
   */
  private lastSync: { type: string; payload: unknown } | null = null;

  /**
   * GX-08: oldSessionId → newSessionId for players who refreshed this round.
   * Other phones still hold the old id from earlier broadcasts (role-vote
   * player list, voting submissions), so votes naming it are re-targeted.
   */
  private idAliases = new Map<string, string>();

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // GX-06: never reset `score` here — the room keeps cumulative playlist
    // scores and resets them itself when a fresh session starts.
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
  }

  protected override async runRound(roundNum: number): Promise<void> {
    // GX-03/GX-05: reset per-round state synchronously, before any await —
    // practice-round points must not be added to round 1, and a sync must
    // never replay the previous round.
    this.pendingScores.clear();
    this.round = null;
    this.lastSync = null;
    this.idAliases.clear();

    const players = this._activePlayers();

    if (players.length < 3) {
      const payload = { reason: "Not enough connected players (need 3+)" };
      this.lastSync = { type: "round_skipped", payload };
      this.broadcast("round_skipped", payload);
      return;
    }

    this.roundPlayerIds = players.map((p) => p.id);

    this.round = {
      roles: new Map(),
      roleVotes: new Map(),
      currentPhase: null,
      submissions: new Map(),
      phaseVotes: new Map(),
      submittedPlayers: new Set(),
      votedPlayers: new Set(),
      phaseWinners: new Map(),
      history: [],
    };

    // ── 1. Role voting ──────────────────────────────────────────────────────

    const playerList = players.map((p) => ({ id: p.id, name: p.name }));

    this.lastSync = {
      type: "ms_role_phase",
      payload: {
        playerList,
        durationMs: ROLE_VOTE_DURATION_SECS * 1000,
        serverTimestamp: Date.now(),
      },
    };
    this.broadcast("ms_role_phase", this.lastSync.payload);

    await this._waitForRoleVotes(this._currentRoundPlayerIds());

    // Tally or assign randomly if not enough votes
    let roles: Map<string, Role>;
    const roleVotePlayerIds = this._currentRoundPlayerIds();
    const rolesRng = seededRng(stringSeed(`${this.seedPrefix}:${this.roundSeedKey(roundNum)}:roles`));
    if (this.round.roleVotes.size > 0) {
      roles = tallyRoleVotes(this.round.roleVotes, roleVotePlayerIds, rolesRng);
    } else {
      roles = assignRolesRandomly(roleVotePlayerIds, rolesRng);
    }
    this.round.roles = roles;

    // Broadcast assigned roles
    const rolesObj: Record<string, Role> = {};
    for (const [id, role] of roles.entries()) {
      rolesObj[id] = role;
    }
    this.lastSync = { type: "ms_roles_assigned", payload: { roles: rolesObj } };
    this.broadcast("ms_roles_assigned", this.lastSync.payload);
    await this.delay(3000);

    // ── 2–5. Creative phases ────────────────────────────────────────────────

    for (const phase of PHASES) {
      this.round.currentPhase = phase;
      this.round.submissions.clear();
      this.round.phaseVotes.clear();
      this.round.submittedPlayers.clear();
      this.round.votedPlayers.clear();

      // ── Phase preview (10-second info screen before countdown) ────────
      this.lastSync = {
        type: "ms_phase_preview",
        payload: {
          phase,
          durationMs: PHASE_PREVIEW_SECS * 1000,
          serverTimestamp: Date.now(),
          history: this._getPhaseHistory(),
        },
      };
      this.broadcast("ms_phase_preview", this.lastSync.payload);
      await this.delay(PHASE_PREVIEW_SECS * 1000);

      // ── Submission phase ──────────────────────────────────────────────
      this.lastSync = {
        type: "ms_submission_phase",
        payload: {
          phase,
          durationMs: SUBMISSION_DURATION_SECS * 1000,
          serverTimestamp: Date.now(),
          bodyParts: phase === "complaint" ? [...BODY_PARTS] : undefined,
          actions: phase === "procedure" ? [...ACTIONS] : undefined,
          tests: phase === "diagnosis" ? [...FUNNY_TESTS] : undefined,
          promptExamples: phase === "catchphrase"
            ? [
                "the coupon surgeon",
                "Dr. Oops-But-It-Worked",
                "the allergic-to-bad-vibes specialist",
              ]
            : undefined,
          history: this._getPhaseHistory(),
          // 3D scene placeholder: body part selector, action animation viewer
          scene3dPlaceholder: this._get3DPlaceholder(phase, "submission"),
        },
      };
      this.broadcast("ms_submission_phase", this.lastSync.payload);

      const phasePlayerIds = this._currentRoundPlayerIds();
      await this._waitForSubmissions(phasePlayerIds);

      const phasePlayerIdsAfterSubmission = this._currentRoundPlayerIds();
      const submissions = [...this.round.submissions.values()];

      if (submissions.length === 0) {
        // Skip voting if no submissions
        this.round.phaseWinners.set(phase, null);
        this.round.history.push({ phase, winner: null });
        continue;
      }

      // ── Voting phase ──────────────────────────────────────────────────
      const submissionList = submissions.map((s) => ({
        playerId: s.playerId,
        text: s.text,
        bodyPart: s.bodyPart,
        action: s.action,
        tests: s.tests,
      }));

      const expectedVoterIds = phasePlayerIdsAfterSubmission.filter((playerId) => submissions.some((submission) => submission.playerId !== playerId));

      this.lastSync = {
        type: "ms_voting_phase",
        payload: {
          phase,
          submissions: submissionList,
          durationMs: VOTING_DURATION_SECS * 1000,
          serverTimestamp: Date.now(),
          history: this._getPhaseHistory(),
          // 3D scene placeholder: action preview animations
          scene3dPlaceholder: this._get3DPlaceholder(phase, "voting"),
        },
      };
      this.broadcast("ms_voting_phase", this.lastSync.payload);

      await this._waitForVotes(expectedVoterIds);

      const finalSubmissions = [...this.round.submissions.values()];
      if (finalSubmissions.length === 0) {
        this.round.phaseWinners.set(phase, null);
        this.round.history.push({ phase, winner: null });
        continue;
      }

      // ── Tally and score ───────────────────────────────────────────────
      const results = tallySubmissionVotes(finalSubmissions, this.round.phaseVotes, this._getVoteWeights(phase));
      const points = computePhasePoints(results, phasePlayerIdsAfterSubmission.length);

      // Accumulate pending scores
      for (const [id, pts] of points.entries()) {
        this.pendingScores.set(id, (this.pendingScores.get(id) ?? 0) + pts);
      }

      // S48 / G43-1: computePhasePoints awards all tied first-place players,
      // so clients render the full tied-winner set (phaseWinners); phaseWinner
      // stays as a deterministic representative for the story recap. With no
      // votes at all there is no winner — results[0] used to be shown as a
      // zero-vote "winner".
      const maxVotes = results.length > 0 ? results[0].voteCount : 0;
      const tiedWinners = maxVotes > 0 ? results.filter((r) => r.voteCount === maxVotes) : [];
      const winner = tiedWinners[0] ?? null;
      this.round.phaseWinners.set(phase, winner);
      this.round.history.push({ phase, winner });

       this.lastSync = {
         type: "ms_results_pending",
         payload: {
           phase,
           history: this._getPhaseHistory(),
         },
       };
       this.broadcast("ms_results_pending", this.lastSync.payload);

       await this.delay(RESULTS_PENDING_MS);

       this.lastSync = {
         type: "ms_phase_result",
         payload: {
           phase,
           results,
           phaseWinner: winner,
          phaseWinners: tiedWinners,
          points: Object.fromEntries(points),
          history: this._getPhaseHistory(),
          // 3D scene placeholder: winner celebration animation
          scene3dPlaceholder: this._get3DPlaceholder(phase, "result"),
        },
      };
       this.broadcast("ms_phase_result", this.lastSync.payload);

      await this.delay(RESULTS_DISPLAY_MS);
    }

    // ── Round recap ─────────────────────────────────────────────────────────

    const phaseWinnersObj: Record<string, VoteResult | null> = {};
    for (const [phase, winner] of this.round.phaseWinners.entries()) {
      phaseWinnersObj[phase] = winner;
    }

    this.lastSync = {
      type: "ms_round_recap",
      payload: {
        phaseWinners: phaseWinnersObj,
        scores: Object.fromEntries(this.pendingScores),
        roles: rolesObj,
        history: this._getPhaseHistory(),
        recapTimeline: this._getRecapTimeline(),
      },
    };
    this.broadcast("ms_round_recap", this.lastSync.payload);

    await this.delay(RECAP_DISPLAY_MS);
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
    const input = data as MedicalStoryInput;
    if (!input || typeof input.action !== "string") return;

    switch (input.action) {
      case "ms_role_vote":
        this._handleRoleVote(client, input);
        break;
      case "ms_submit":
        this._handleSubmission(client, input);
        break;
      case "ms_vote":
        this._handleVote(client, input);
        break;
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearRoleVoteTimeout();
    this._clearSubmissionTimeout();
    this._clearVotingTimeout();
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
    this.round = null;
    this.roleVoteResolve = null;
    this.submissionResolve = null;
    this.votingResolve = null;
    this.expectedRoleVotePlayerIds = [];
    this.expectedSubmissionPlayerIds = [];
    this.expectedVotingPlayerIds = [];
    this.roundPlayerIds = [];
    this.pendingScores.clear();
    this.lastSync = null;
    this.idAliases.clear();
  }

  /**
   * M21 / GX-02: re-send the most recent phase broadcast (an idempotent,
   * display-safe snapshot with absolute timers) so a phone or TV that
   * refreshed mid-round resumes the right phase. Phones additionally get
   * their own "already voted / submitted" acknowledgements so a refresh
   * doesn't invite a rejected second attempt.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || !this.lastSync) return;
    client.send(this.lastSync.type, this.lastSync.payload);
    if (this.isViewScreenClient(client)) return;

    const rd = this.round;
    if (!rd) return;
    const id = client.sessionId;
    switch (this.lastSync.type) {
      case "ms_role_phase":
        if (rd.roleVotes.has(id)) client.send("ms_role_vote_ack", {});
        break;
      case "ms_submission_phase":
        if (rd.submittedPlayers.has(id)) client.send("ms_submit_ack", { accepted: true });
        break;
      case "ms_voting_phase":
        if (rd.votedPlayers.has(id)) client.send("ms_vote_ack", { targetPlayerId: rd.phaseVotes.get(id) ?? null });
        break;
      default:
        break;
    }
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    // GX-08: keep cached broadcast payloads and vote targets pointing at the
    // live session id (they still carried the pre-refresh one).
    for (const [from, to] of this.idAliases) {
      if (to === oldId) this.idAliases.set(from, newId);
    }
    this.idAliases.set(oldId, newId);
    if (this.lastSync) this.lastSync = replaceIdDeep(this.lastSync, oldId, newId);

    this.roundPlayerIds = this._replacePlayerId(this.roundPlayerIds, oldId, newId);
    this.expectedRoleVotePlayerIds = this._replacePlayerId(this.expectedRoleVotePlayerIds, oldId, newId);
    this.expectedSubmissionPlayerIds = this._replacePlayerId(this.expectedSubmissionPlayerIds, oldId, newId);
    this.expectedVotingPlayerIds = this._replacePlayerId(this.expectedVotingPlayerIds, oldId, newId);

    if (this.pendingScores.has(oldId)) {
      const points = this.pendingScores.get(oldId) ?? 0;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, (this.pendingScores.get(newId) ?? 0) + points);
    }

    const rd = this.round;
    if (!rd) return;

    rd.roles = this._moveMapKey(rd.roles, oldId, newId);
    rd.roleVotes = new Map(
      [...rd.roleVotes.entries()].map(([voterId, vote]) => [
        voterId === oldId ? newId : voterId,
        {
          patient: vote.patient === oldId ? newId : vote.patient,
          doctor: vote.doctor === oldId ? newId : vote.doctor,
          nurse: vote.nurse === oldId ? newId : vote.nurse,
        },
      ]),
    );
    rd.submissions = new Map(
      [...rd.submissions.entries()].map(([playerId, submission]) => [
        playerId === oldId ? newId : playerId,
        {
          ...submission,
          playerId: submission.playerId === oldId ? newId : submission.playerId,
        },
      ]),
    );
    rd.phaseVotes = this._retargetMap(this._moveMapKey(rd.phaseVotes, oldId, newId), oldId, newId);
    rd.submittedPlayers = this._moveSetValue(rd.submittedPlayers, oldId, newId);
    rd.votedPlayers = this._moveSetValue(rd.votedPlayers, oldId, newId);
    rd.phaseWinners = new Map(
      [...rd.phaseWinners.entries()].map(([phase, winner]) => [
        phase,
        winner && winner.playerId === oldId ? { ...winner, playerId: newId } : winner,
      ]),
    );
    rd.history = rd.history.map((entry) => ({
      ...entry,
      winner: entry.winner && entry.winner.playerId === oldId
        ? { ...entry.winner, playerId: newId }
        : entry.winner,
    }));
  }

  override onPlayerDropped(sessionId: string): void {
    this.roundPlayerIds = this.roundPlayerIds.filter((playerId) => playerId !== sessionId);
    this.expectedRoleVotePlayerIds = this.expectedRoleVotePlayerIds.filter((playerId) => playerId !== sessionId);
    this.expectedSubmissionPlayerIds = this.expectedSubmissionPlayerIds.filter((playerId) => playerId !== sessionId);
    this.expectedVotingPlayerIds = this.expectedVotingPlayerIds.filter((playerId) => playerId !== sessionId);
    this.pendingScores.delete(sessionId);

    const rd = this.round;
    if (!rd) return;

    rd.roles.delete(sessionId);
    rd.roleVotes = new Map(
      [...rd.roleVotes.entries()].filter(([
        voterId,
        vote,
      ]) => voterId !== sessionId && vote.patient !== sessionId && vote.doctor !== sessionId && vote.nurse !== sessionId),
    );
    rd.submissions.delete(sessionId);
    rd.phaseVotes = new Map(
      [...rd.phaseVotes.entries()].filter(([voterId, targetId]) => voterId !== sessionId && targetId !== sessionId),
    );
    rd.submittedPlayers.delete(sessionId);
    rd.votedPlayers.delete(sessionId);
    rd.phaseWinners = new Map(
      [...rd.phaseWinners.entries()].map(([phase, winner]) => [
        phase,
        winner && winner.playerId === sessionId ? null : winner,
      ]),
    );
    rd.history = rd.history.map((entry) => ({
      ...entry,
      winner: entry.winner && entry.winner.playerId === sessionId ? null : entry.winner,
    }));

    this._checkRoleVotesComplete(this.expectedRoleVotePlayerIds);
    this._checkSubmissionsComplete(this.expectedSubmissionPlayerIds);
    this._checkVotesComplete(this.expectedVotingPlayerIds);
  }

  // ── Phase wait helpers ────────────────────────────────────────────────────

  private _clearRoleVoteTimeout(): void {
    if (!this.roleVoteTimeout) return;
    clearTimeout(this.roleVoteTimeout);
    this.roleVoteTimeout = null;
    if (this.roleVoteInterval) {
      clearInterval(this.roleVoteInterval);
      this.roleVoteInterval = null;
    }
  }

  private _clearSubmissionTimeout(): void {
    if (!this.submissionTimeout) return;
    clearTimeout(this.submissionTimeout);
    this.submissionTimeout = null;
    if (this.submissionInterval) {
      clearInterval(this.submissionInterval);
      this.submissionInterval = null;
    }
  }

  private _clearVotingTimeout(): void {
    if (!this.votingTimeout) return;
    clearTimeout(this.votingTimeout);
    this.votingTimeout = null;
    if (this.votingInterval) {
      clearInterval(this.votingInterval);
      this.votingInterval = null;
    }
  }

  private _waitForRoleVotes(playerIds: string[]): Promise<void> {
    return new Promise<void>((resolve) => {
      this.expectedRoleVotePlayerIds = [...playerIds];
      this._clearRoleVoteTimeout();

      const finish = () => {
        this._clearRoleVoteTimeout();
        this.roleVoteResolve = null;
        resolve();
      };

      this.roleVoteResolve = finish;

      const interval = setInterval(() => {
        this._checkRoleVotesComplete(this.expectedRoleVotePlayerIds);
      }, 200);
      this.roleVoteInterval = interval;
      this._extraTimers.push(interval as unknown as ReturnType<typeof setTimeout>);

      const timeout = setTimeout(finish, ROLE_VOTE_DURATION_SECS * 1000);

      this.roleVoteTimeout = timeout;
      this._extraTimers.push(timeout);
      this._checkRoleVotesComplete(playerIds);
    });
  }

  private _checkRoleVotesComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.roleVoteResolve) return;

    if (haveAllExpectedPlayersResponded(this._waitBlockingPlayerIds(playerIds), rd.roleVotes.keys())) {
      this.roleVoteResolve();
    }
  }

  private _waitForSubmissions(playerIds: string[]): Promise<void> {
    return new Promise<void>((resolve) => {
      this.expectedSubmissionPlayerIds = [...playerIds];
      this._clearSubmissionTimeout();

      const finish = () => {
        this._clearSubmissionTimeout();
        this.submissionResolve = null;
        resolve();
      };

      this.submissionResolve = finish;

      const interval = setInterval(() => {
        this._checkSubmissionsComplete(this.expectedSubmissionPlayerIds);
      }, 200);
      this.submissionInterval = interval;
      this._extraTimers.push(interval as unknown as ReturnType<typeof setTimeout>);

      const timeout = setTimeout(finish, SUBMISSION_DURATION_SECS * 1000);

      this.submissionTimeout = timeout;
      this._extraTimers.push(timeout);
      this._checkSubmissionsComplete(playerIds);
    });
  }

  private _checkSubmissionsComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.submissionResolve) return;

    if (haveAllExpectedPlayersResponded(this._waitBlockingPlayerIds(playerIds), rd.submittedPlayers)) {
      this.submissionResolve();
    }
  }

  private _waitForVotes(playerIds: string[]): Promise<void> {
    return new Promise<void>((resolve) => {
      this.expectedVotingPlayerIds = [...playerIds];
      this._clearVotingTimeout();

      const finish = () => {
        this._clearVotingTimeout();
        this.votingResolve = null;
        resolve();
      };

      this.votingResolve = finish;

      const interval = setInterval(() => {
        this._checkVotesComplete(this.expectedVotingPlayerIds);
      }, 200);
      this.votingInterval = interval;
      this._extraTimers.push(interval as unknown as ReturnType<typeof setTimeout>);

      const timeout = setTimeout(finish, VOTING_DURATION_SECS * 1000);

      this.votingTimeout = timeout;
      this._extraTimers.push(timeout);
      this._checkVotesComplete(playerIds);
    });
  }

  private _checkVotesComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.votingResolve) return;

    if (haveAllExpectedPlayersResponded(this._currentVotingEligiblePlayerIds(playerIds), rd.votedPlayers)) {
      this.votingResolve();
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleRoleVote(client: Client, input: MedicalStoryInput): void {
    const rd = this.round;
    if (!rd || !this.roleVoteResolve) return;
    // GX-08: the voter's player list may predate another player's refresh.
    const patient = this._resolveId(asString(input.patient));
    const doctor = this._resolveId(asString(input.doctor));
    const nurse = this._resolveId(asString(input.nurse));
    if (!patient || !doctor || !nurse) return;

    // Validate that voted players exist
    if (!this.expectedRoleVotePlayerIds.includes(patient)) return;
    if (!this.expectedRoleVotePlayerIds.includes(doctor)) return;
    if (!this.expectedRoleVotePlayerIds.includes(nurse)) return;

    // All three must be different
    if (patient === doctor || patient === nurse || doctor === nurse) return;

    rd.roleVotes.set(client.sessionId, { patient, doctor, nurse });

    this._checkRoleVotesComplete(this.expectedRoleVotePlayerIds);
  }

  private _handleSubmission(client: Client, input: MedicalStoryInput): void {
    const rd = this.round;
    if (!rd || !rd.currentPhase) return;

    // Timer already expired — reject gracefully so client doesn't stay stuck
    if (!this.submissionResolve) {
      this.send(client.sessionId, "ms_submit_ack", {
        accepted: false,
        reason: "Time's up! Submission window has closed.",
      });
      return;
    }

    // Already submitted
    if (rd.submittedPlayers.has(client.sessionId)) {
      this.send(client.sessionId, "ms_submit_ack", {
        accepted: false,
        reason: "You already submitted for this phase.",
      });
      return;
    }

    const text = normalizeSubmission(asString(input.text) ?? "");
    if (!text) {
      this.send(client.sessionId, "ms_submit_ack", {
        accepted: false,
        reason: "Submission cannot be empty.",
      });
      return;
    }

    const submission: Submission = { playerId: client.sessionId, text };

    // Validate body part for complaint phase
    const bodyPart = asString(input.bodyPart);
    if (rd.currentPhase === "complaint") {
      if (!bodyPart || !isValidBodyPart(bodyPart)) {
        this.send(client.sessionId, "ms_submit_ack", {
          accepted: false,
          reason: "Choose a valid body part before submitting.",
        });
        return;
      }
      submission.bodyPart = bodyPart;
    }

    if (rd.currentPhase === "diagnosis") {
      const tests = Array.isArray(input.tests)
        ? input.tests.filter((test): test is string => typeof test === "string")
        : [];
      submission.tests = normalizeFunnyTests(tests);
    }

    // Validate action for procedure phase
    const actionName = asString(input.actionName);
    if (rd.currentPhase === "procedure") {
      if (!actionName || !isValidAction(actionName)) {
        this.send(client.sessionId, "ms_submit_ack", {
          accepted: false,
          reason: "Choose a valid action before submitting.",
        });
        return;
      }
      submission.action = actionName;
    }

    rd.submissions.set(client.sessionId, submission);
    rd.submittedPlayers.add(client.sessionId);

    this.send(client.sessionId, "ms_submit_ack", { accepted: true });

    this._checkSubmissionsComplete(this.expectedSubmissionPlayerIds);
  }

  private _handleVote(client: Client, input: MedicalStoryInput): void {
    const rd = this.round;
    if (!rd || !this.votingResolve) return;

    // Already voted
    if (rd.votedPlayers.has(client.sessionId)) return;

    // GX-08: the voting list may predate the author's refresh.
    const targetId = this._resolveId(asString(input.targetPlayerId));
    if (!targetId) return;

    // Can't vote for yourself
    if (targetId === client.sessionId) return;

    // Must be a valid submission author
    if (!rd.submissions.has(targetId)) return;

    rd.phaseVotes.set(client.sessionId, targetId);
    rd.votedPlayers.add(client.sessionId);

    this.send(client.sessionId, "ms_vote_ack", { targetPlayerId: targetId });

    this._checkVotesComplete(this.expectedVotingPlayerIds);
  }

  // ── 3D Placeholder ────────────────────────────────────────────────────────

  /**
   * Returns placeholder metadata for future Three.js 3D scenes.
   * These will be replaced with actual 3D scene configurations later.
   */
  private _get3DPlaceholder(
    phase: GamePhase,
    subPhase: "submission" | "voting" | "result",
  ): { type: string; description: string } {
    const placeholders: Record<string, Record<string, { type: string; description: string }>> = {
      complaint: {
        submission: {
          type: "body_selector_3d",
          description: "3D body model for selecting the affected area. Players tap on body parts to choose the primary complaint location.",
        },
        voting: {
          type: "body_highlight_3d",
          description: "3D body model highlighting each submission's selected body part during voting.",
        },
        result: {
          type: "complaint_reveal_3d",
          description: "3D animation showing the winning complaint with body part highlighted.",
        },
      },
      diagnosis: {
        submission: {
          type: "diagnosis_lab_3d",
          description: "Comedy lab station showing the fake diagnosis and optional funny tests players ran before deciding.",
        },
        voting: {
          type: "diagnosis_cards_3d",
          description: "3D floating medical charts showing each diagnosis for voting.",
        },
        result: {
          type: "diagnosis_reveal_3d",
          description: "3D animation revealing the winning fake diagnosis with dramatic effect.",
        },
      },
      procedure: {
        submission: {
          type: "action_preview_3d",
          description: "3D character performing preview of each action (Punch, Slap, Shock, etc.) for player to choose from.",
        },
        voting: {
          type: "action_playback_3d",
          description: "3D animations of each procedure action playing alongside submission text during voting.",
        },
        result: {
          type: "procedure_reveal_3d",
          description: "3D surgery/action scene animation for the winning procedure.",
        },
      },
      catchphrase: {
        submission: {
          type: "doctor_avatar_3d",
          description: '3D doctor character with speech bubble for a more open-ended boast: "That\'s why they call me ___."',
        },
        voting: {
          type: "catchphrase_display_3d",
          description: "3D podium with each catchphrase displayed for voting.",
        },
        result: {
          type: "catchphrase_celebration_3d",
          description: "3D doctor character celebrating with the winning catchphrase.",
        },
      },
    };

    return placeholders[phase]?.[subPhase] ?? {
      type: "placeholder",
      description: "3D scene placeholder — to be implemented with Three.js",
    };
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /** Map a possibly stale (pre-refresh) session id to the live one. */
  private _resolveId(id: string | undefined): string | undefined {
    if (!id) return undefined;
    let current = id;
    for (let hops = 0; hops < 8 && this.idAliases.has(current); hops++) {
      current = this.idAliases.get(current)!;
    }
    return current;
  }

  private _waitBlockingPlayerIds(playerIds: Iterable<string>): string[] {
    const waitBlockingIds = new Set(this.getWaitBlockingPlayers().map((player) => player.id));
    const result: string[] = [];
    for (const playerId of playerIds) {
      if (waitBlockingIds.has(playerId)) result.push(playerId);
    }
    return result;
  }

  private _currentRoundPlayerIds(): string[] {
    return [...this.roundPlayerIds];
  }

  private _currentVotingEligiblePlayerIds(playerIds: Iterable<string>): string[] {
    const submissions = new Set(this.round?.submissions.keys() ?? []);
    return this._waitBlockingPlayerIds(playerIds).filter((playerId) => {
      for (const submissionAuthorId of submissions.values()) {
        if (submissionAuthorId !== playerId) return true;
      }
      return false;
    });
  }

  private _replacePlayerId(playerIds: string[], oldId: string, newId: string): string[] {
    return playerIds.map((playerId) => playerId === oldId ? newId : playerId);
  }

  private _moveMapKey<T>(map: Map<string, T>, oldId: string, newId: string): Map<string, T> {
    return new Map(
      [...map.entries()].map(([playerId, value]) => [playerId === oldId ? newId : playerId, value]),
    );
  }

  private _retargetMap(map: Map<string, string>, oldId: string, newId: string): Map<string, string> {
    return new Map(
      [...map.entries()].map(([playerId, targetId]) => [playerId, targetId === oldId ? newId : targetId]),
    );
  }

  private _moveSetValue(set: Set<string>, oldId: string, newId: string): Set<string> {
    const next = new Set<string>();
    for (const value of set.values()) {
      next.add(value === oldId ? newId : value);
    }
    return next;
  }

  private _getVoteWeights(phase: GamePhase): Map<string, number> {
    const weights = new Map<string, number>();
    if (!this.round) return weights;

    for (const [playerId, role] of this.round.roles.entries()) {
      weights.set(playerId, getPhaseVoteWeight(role, phase));
    }

    return weights;
  }

  private _getPhaseHistory(): PhaseHistoryEntry[] {
    return this.round ? this.round.history.map((entry) => ({ ...entry })) : [];
  }

  private _getRecapTimeline(): RecapTimelineEntry[] {
    return PHASES.map((phase, index) => ({
      phase,
      revealAtMs: index * RECAP_STEP_MS,
      winner: this.round?.phaseWinners.get(phase) ?? null,
    }));
  }
}
