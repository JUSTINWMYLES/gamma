/**
 * server/src/games/registry-43-medical-story/index.ts
 *
 * "Medical Story" — the room writes one patient's ER story together.
 *
 * Mechanic
 * ───────
 * An ambulance brings in a patient (a short intro) and the room votes on
 * roles: patient, doctor and nurse; everyone else is a bystander. Roles
 * matter: the patient's vote counts double in the complaint phase, the
 * nurse's in the diagnosis and the doctor's in the catchphrase
 * (`getPhaseVoteWeight`). Then four creative phases, each a submission
 * window followed by a vote:
 *
 *   1. Complaint   — what's wrong with the patient + a body part (required)
 *   2. Diagnosis   — a fake medical term + up to 3 optional funny tests
 *   3. Procedure   — an emergency procedure + a preset action (required)
 *   4. Catchphrase — the doctor's brag: "That's why they call me ___."
 *      (open-ended on purpose; the design doc's "the ___ doctor in the
 *      country" frame was dropped)
 *
 * Each phase's winning entry becomes canon: the next prompt builds on it,
 * phones and TV show the story so far, and the recap reads the four winners
 * as one story. With no votes at all the story takes a seeded pick from the
 * entries (`canon`) and nobody scores. Entries are voted on anonymously in a
 * seeded shuffle; authors are revealed with the result. A winner earns 100
 * (every tied winner gets the full 100); with 4+ players the runner-up(s) 25.
 *
 * Timing: the lobby "Time limit" is the submission window (clamped 20–90 s,
 * default 45 s), voting is about half of it, and both end early once everyone
 * is in. A vote can be changed until voting closes. The practice round
 * assigns roles at random and plays the complaint phase only.
 *
 * Server messages → clients. Every phase message carries `roles`
 * (playerId → role, empty before the vote), `history` (revealed phases only:
 * `{phase, winner, canon}`) and `phases` (this round's phase list):
 *   "ms_intro"              { durationMs, serverTimestamp, practice }
 *   "ms_role_phase"         { playerList, durationMs, serverTimestamp }
 *   "ms_role_vote_ack"      { accepted, reason?, playerList? }
 *   "ms_roles_assigned"     { practice, durationMs, serverTimestamp }
 *   "ms_phase_preview"      { phase, durationMs, serverTimestamp }
 *   "ms_submission_phase"   { phase, durationMs, serverTimestamp, bodyParts?, actions?, tests?, promptExamples? }
 *   "ms_submit_ack"         { accepted, reason? }
 *   "ms_voting_phase"       { phase, submissions (shuffled), durationMs, serverTimestamp }
 *   "ms_vote_ack"           { targetPlayerId, reason?, removedId? }  (a rejection keeps the current vote)
 *   "ms_entry_removed"      { phase, stage: "vote" | "pending", removedId, removedIds, entryCount, submissions? }
 *                           (an author left for good mid-vote or mid-drumroll: their card leaves
 *                           every ballot; `removedIds` is every id they had this round, `submissions`
 *                           the remaining ballot during the vote)
 *   "ms_progress"           { stage: "role" | "submit" | "vote", doneIds, expectedIds }
 *   "ms_results_pending"    { phase, entryCount, durationMs, serverTimestamp }  (never the winner)
 *   "ms_phase_result"       { phase, results, phaseWinner, phaseWinners, canon, points, roundScores }
 *   "ms_round_recap"        { phaseWinners, scores, recapTimeline, stepMs, durationMs, serverTimestamp }
 *   "round_skipped"         { reason }
 *
 * Client messages ← players:
 *   { action: "ms_role_vote", patient: string, doctor: string, nurse: string }
 *   { action: "ms_submit", text: string, bodyPart?: string, actionName?: string, tests?: string[] }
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
  submissionSecsFor,
  votingSecsFor,
  BODY_PARTS,
  ACTIONS,
  FUNNY_TESTS,
  PHASES,
  ROLE_VOTE_DURATION_SECS,
  SUBMISSION_DURATION_SECS,
  PHASE_PREVIEW_SECS,
  VOTING_DURATION_SECS,
  INTRO_MS,
  ROLES_REVEAL_MS,
  RESULTS_PENDING_MS,
  RESULTS_DISPLAY_MS,
  RECAP_DISPLAY_MS,
  RECAP_STEP_MS,
  ROUND_SKIPPED_HOLD_MS,
  getPhaseVoteWeight,
  type Phase as GamePhase,
  type Role,
  type Submission,
  type VoteResult,
} from "./medicalStoryLogic";
import { seededRng, seededShuffle, stringSeed } from "../../utils/rng";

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

/** Told to a voter whose pick was withdrawn mid-vote (its writer left). */
export const ENTRY_WITHDRAWN_REVOTE = "The entry you voted for was withdrawn: its writer left. Vote again.";

/** Catchphrase examples shown under the prompt. */
const CATCHPHRASE_EXAMPLES = [
  "the coupon surgeon",
  "Dr. Oops-But-It-Worked",
  "the allergic-to-bad-vibes specialist",
];

interface PhaseHistoryEntry {
  phase: GamePhase;
  /** The top-voted entry; null when nobody voted (or its author left). */
  winner: VoteResult | null;
  /**
   * The entry the story uses: the winner, or — when nobody voted — a seeded
   * pick from the entries (it scores nothing). Null only with no entries.
   */
  canon: VoteResult | null;
}

interface RecapTimelineEntry {
  phase: GamePhase;
  revealAtMs: number;
  winner: VoteResult | null;
  canon: VoteResult | null;
}

/** Which "who's in" list `ms_progress` is reporting. */
type ProgressStage = "role" | "submit" | "vote";

/** The phase broadcast each progress stage belongs to (for resyncs). */
const PROGRESS_SYNC_TYPE: Record<ProgressStage, string> = {
  role: "ms_role_phase",
  submit: "ms_submission_phase",
  vote: "ms_voting_phase",
};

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
  /** Ordered history of revealed phases for the round (the story so far). */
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
  /** The lobby "Time limit" is the submission window (clamped 20–90 s). */
  static override defaultTimeLimitSecs = SUBMISSION_DURATION_SECS;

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

  /** M4: this round's windows, from the lobby time limit. */
  private submissionSecs = SUBMISSION_DURATION_SECS;
  private votingSecs = VOTING_DURATION_SECS;
  /** M13: the phases this round plays (the practice round: complaint only). */
  private roundPhases: GamePhase[] = [...PHASES];
  /** M3: the wait `ms_progress` currently reports, if any. */
  private progressStage: ProgressStage | null = null;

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
    this.progressStage = null;

    const practice = this.isPracticeRoundNow();
    this.roundPhases = practice ? ["complaint"] : [...PHASES];
    this.submissionSecs = this.scaleTimerSecs(submissionSecsFor(this.room.state.gameConfig?.timeLimitSecs));
    this.votingSecs = this.scaleTimerSecs(VOTING_DURATION_SECS);

    const players = this._activePlayers();

    if (players.length < 3) {
      this._publish("round_skipped", { reason: "Not enough connected players (need 3+)" });
      // M14: hold the message long enough to read before round_end replaces it.
      await this.delay(ROUND_SKIPPED_HOLD_MS);
      return;
    }

    this.roundPlayerIds = players.map((p) => p.id);

    const rd: RoundData = {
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
    this.round = rd;

    // ── 0. The ambulance arrives (M6 / V3) ──────────────────────────────────
    this._publish("ms_intro", {
      durationMs: INTRO_MS,
      serverTimestamp: Date.now(),
      practice,
      ...this._storyPayload(),
    });
    await this.delay(INTRO_MS);
    if (this.round !== rd) return;

    // ── 1. Roles ────────────────────────────────────────────────────────────
    await this._assignRoles(roundNum, practice);
    if (this.round !== rd) return;

    // ── 2–5. Creative phases ────────────────────────────────────────────────
    for (const phase of this.roundPhases) {
      await this._runPhase(roundNum, phase);
      if (this.round !== rd) return;
    }

    // ── Round recap: the whole story (the practice round ends on its result) ─
    if (practice) return;

    this._publish("ms_round_recap", {
      phaseWinners: Object.fromEntries(rd.phaseWinners),
      scores: Object.fromEntries(this.pendingScores),
      recapTimeline: this._getRecapTimeline(),
      stepMs: RECAP_STEP_MS,
      durationMs: RECAP_DISPLAY_MS,
      serverTimestamp: Date.now(),
      ...this._storyPayload(),
    });

    await this.delay(RECAP_DISPLAY_MS);
  }

  /** Role vote (scored rounds) or a seeded draw (practice), then the reveal. */
  private async _assignRoles(roundNum: number, practice: boolean): Promise<void> {
    const rd = this.round;
    if (!rd) return;

    if (!practice) {
      const roleVoteDurationMs = this.scaleTimerMs(ROLE_VOTE_DURATION_SECS * 1000);
      this._publish("ms_role_phase", {
        playerList: this._rolePlayerList(),
        durationMs: roleVoteDurationMs,
        serverTimestamp: Date.now(),
        ...this._storyPayload(),
      });
      await this._waitForRoleVotes(this._currentRoundPlayerIds(), roleVoteDurationMs);
      if (this.round !== rd) return;
    }

    const playerIds = this._currentRoundPlayerIds();
    const rolesRng = seededRng(stringSeed(`${this.seedPrefix}:${this.roundSeedKey(roundNum)}:roles`));
    rd.roles = !practice && rd.roleVotes.size > 0
      ? tallyRoleVotes(rd.roleVotes, playerIds, rolesRng)
      : assignRolesRandomly(playerIds, rolesRng);

    this._publish("ms_roles_assigned", {
      practice,
      durationMs: ROLES_REVEAL_MS,
      serverTimestamp: Date.now(),
      ...this._storyPayload(),
    });
    await this.delay(ROLES_REVEAL_MS);
  }

  /** One creative phase: preview → submissions → vote → drumroll → result. */
  private async _runPhase(roundNum: number, phase: GamePhase): Promise<void> {
    const rd = this.round;
    if (!rd) return;

    rd.currentPhase = phase;
    rd.submissions.clear();
    rd.phaseVotes.clear();
    rd.submittedPlayers.clear();
    rd.votedPlayers.clear();

    // ── Preview: the prompt and the story so far, before typing opens ─────
    this._publish("ms_phase_preview", {
      phase,
      durationMs: PHASE_PREVIEW_SECS * 1000,
      serverTimestamp: Date.now(),
      ...this._storyPayload(),
    });
    await this.delay(PHASE_PREVIEW_SECS * 1000);
    if (this.round !== rd) return;

    // ── Submissions ───────────────────────────────────────────────────────
    this._publish("ms_submission_phase", {
      phase,
      durationMs: this.submissionSecs * 1000,
      serverTimestamp: Date.now(),
      bodyParts: phase === "complaint" ? [...BODY_PARTS] : undefined,
      actions: phase === "procedure" ? [...ACTIONS] : undefined,
      tests: phase === "diagnosis" ? [...FUNNY_TESTS] : undefined,
      promptExamples: phase === "catchphrase" ? [...CATCHPHRASE_EXAMPLES] : undefined,
      ...this._storyPayload(),
    });
    await this._waitForSubmissions(this._currentRoundPlayerIds());
    if (this.round !== rd) return;

    const voterPool = this._currentRoundPlayerIds();
    const submissions = [...rd.submissions.values()];

    if (submissions.length === 0) {
      // Nothing to vote on: the story moves on without this part.
      rd.phaseWinners.set(phase, null);
      rd.history.push({ phase, winner: null, canon: null });
      return;
    }

    // ── Voting: anonymous, in a seeded shuffle (M2) ─────────────────────
    this.votingSecs = this.scaleTimerSecs(votingSecsFor(submissions.length));
    const seedBase = `${this.seedPrefix}:${this.roundSeedKey(roundNum)}:${phase}`;
    const submissionList = seededShuffle(submissions, stringSeed(`${seedBase}:order`)).map((s) => ({
      playerId: s.playerId,
      text: s.text,
      bodyPart: s.bodyPart,
      action: s.action,
      tests: s.tests,
    }));
    const expectedVoterIds = voterPool.filter((playerId) => submissions.some((submission) => submission.playerId !== playerId));

    this._publish("ms_voting_phase", {
      phase,
      submissions: submissionList,
      durationMs: this.votingSecs * 1000,
      serverTimestamp: Date.now(),
      ...this._storyPayload(),
    });
    await this._waitForVotes(expectedVoterIds);
    if (this.round !== rd) return;

    // ── Drumroll (M16: nothing about the winner is sent or stored yet) ────
    this._publish("ms_results_pending", {
      phase,
      entryCount: rd.submissions.size,
      durationMs: RESULTS_PENDING_MS,
      serverTimestamp: Date.now(),
      ...this._storyPayload(),
    });
    await this.delay(RESULTS_PENDING_MS);
    if (this.round !== rd) return;

    // ── Tally (after the drumroll, so drops and refreshes during it count) ─
    // Ties keep a seeded order: the story's canon line among tied winners is
    // a fair pick rather than the fastest typist.
    const finalSubmissions = seededShuffle([...rd.submissions.values()], stringSeed(`${seedBase}:ties`));
    if (finalSubmissions.length === 0) {
      rd.phaseWinners.set(phase, null);
      rd.history.push({ phase, winner: null, canon: null });
      return;
    }

    const results = tallySubmissionVotes(finalSubmissions, rd.phaseVotes, this._getVoteWeights(phase));
    const points = computePhasePoints(results, voterPool.length);
    for (const [id, pts] of points.entries()) {
      this.pendingScores.set(id, (this.pendingScores.get(id) ?? 0) + pts);
    }

    // S48 / G43-1: every tied first-place entry scores, so clients render the
    // full tied set (phaseWinners); phaseWinner is the seeded representative
    // the story uses. With no votes there is no winner, but the story still
    // needs a line: canon falls back to the first entry in seeded order.
    const maxVotes = results.length > 0 ? results[0].voteCount : 0;
    const tiedWinners = maxVotes > 0 ? results.filter((r) => r.voteCount === maxVotes) : [];
    const winner = tiedWinners[0] ?? null;
    const canon = winner ?? results[0] ?? null;
    rd.phaseWinners.set(phase, winner);
    rd.history.push({ phase, winner, canon });

    this._publish("ms_phase_result", {
      phase,
      results,
      phaseWinner: winner,
      phaseWinners: tiedWinners,
      canon,
      points: Object.fromEntries(points),
      roundScores: Object.fromEntries(this.pendingScores),
      ...this._storyPayload(),
    });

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
    this.progressStage = null;
  }

  /**
   * M21 / GX-02: re-send the most recent phase broadcast (an idempotent,
   * display-safe snapshot with absolute timers) so a phone or TV that
   * refreshed mid-round resumes the right phase, followed by the live "who's
   * in" list for that phase (M3). Phones additionally get their own "already
   * voted / submitted" acknowledgements so a refresh doesn't invite a
   * rejected second attempt.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || !this.lastSync) return;
    client.send(this.lastSync.type, this.lastSync.payload);
    const progress = this._progressPayload();
    if (progress && PROGRESS_SYNC_TYPE[progress.stage] === this.lastSync.type) {
      client.send("ms_progress", progress);
    }
    if (this.isViewScreenClient(client)) return;

    const rd = this.round;
    if (!rd) return;
    const id = client.sessionId;
    switch (this.lastSync.type) {
      case "ms_role_phase":
        if (rd.roleVotes.has(id)) client.send("ms_role_vote_ack", { accepted: true });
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
      canon: entry.canon && entry.canon.playerId === oldId
        ? { ...entry.canon, playerId: newId }
        : entry.canon,
    }));

    // The TV's "who's in" stickers are keyed by session id.
    this._broadcastProgress();
  }

  /**
   * The player is gone for good: they left, or the reconnect grace ran out.
   * (A refresh or a short network drop never gets here; it arrives as
   * `onPlayerReconnected` and keeps everything, including their entry.)
   *
   * Mid-vote their entry is withdrawn from every ballot at once:
   * `ms_entry_removed` goes to every phone and the TV, the cached ballot
   * for resyncs loses it, and anyone who had voted for it is told to vote
   * again. A dropped player can't rejoin mid-game, so a withdrawn entry
   * never comes back.
   */
  override onPlayerDropped(sessionId: string): void {
    // Every id the departing player had this round: other phones may still
    // hold a pre-refresh id on their ballot (GX-08).
    const knownIds = this._idsOf(sessionId);

    this.roundPlayerIds = this.roundPlayerIds.filter((playerId) => playerId !== sessionId);
    this.expectedRoleVotePlayerIds = this.expectedRoleVotePlayerIds.filter((playerId) => playerId !== sessionId);
    this.expectedSubmissionPlayerIds = this.expectedSubmissionPlayerIds.filter((playerId) => playerId !== sessionId);
    this.expectedVotingPlayerIds = this.expectedVotingPlayerIds.filter((playerId) => playerId !== sessionId);
    this.pendingScores.delete(sessionId);

    const rd = this.round;
    if (!rd) return;
    const hadEntry = rd.submissions.has(sessionId);

    // Voters whose pick just left must vote again: their vote is dropped and
    // they are told why (otherwise the phone keeps showing "Vote in!").
    const roleRevoters = [...rd.roleVotes.entries()]
      .filter(([voterId, vote]) => voterId !== sessionId && [vote.patient, vote.doctor, vote.nurse].includes(sessionId))
      .map(([voterId]) => voterId);
    const phaseRevoters = [...rd.phaseVotes.entries()]
      .filter(([voterId, targetId]) => voterId !== sessionId && targetId === sessionId)
      .map(([voterId]) => voterId);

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
    for (const voterId of phaseRevoters) rd.votedPlayers.delete(voterId);

    // Everyone first (the cards leave every ballot), then the re-vote asks.
    if (hadEntry) this._withdrawEntry(sessionId, knownIds);

    if (this.roleVoteResolve) {
      for (const voterId of roleRevoters) {
        this.send(voterId, "ms_role_vote_ack", {
          accepted: false,
          reason: "Someone you picked has left. Pick again.",
          playerList: this._rolePlayerList(),
        });
      }
    }
    if (this.votingResolve) {
      for (const voterId of phaseRevoters) {
        this.send(voterId, "ms_vote_ack", {
          targetPlayerId: null,
          removedId: sessionId,
          reason: ENTRY_WITHDRAWN_REVOTE,
        });
      }
    }
    rd.phaseWinners = new Map(
      [...rd.phaseWinners.entries()].map(([phase, winner]) => [
        phase,
        winner && winner.playerId === sessionId ? null : winner,
      ]),
    );
    // A winner who left scores nothing, but their line stays in the story.
    rd.history = rd.history.map((entry) => ({
      ...entry,
      winner: entry.winner && entry.winner.playerId === sessionId ? null : entry.winner,
    }));

    this._broadcastProgress();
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

  private _waitForRoleVotes(playerIds: string[], durationMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.expectedRoleVotePlayerIds = [...playerIds];
      this._clearRoleVoteTimeout();

      const finish = () => {
        this._clearRoleVoteTimeout();
        this.roleVoteResolve = null;
        if (this.progressStage === "role") this.progressStage = null;
        resolve();
      };

      this.roleVoteResolve = finish;
      this.progressStage = "role";
      this._broadcastProgress();

      const interval = setInterval(() => {
        this._checkRoleVotesComplete(this.expectedRoleVotePlayerIds);
      }, 200);
      this.roleVoteInterval = interval;
      this._extraTimers.push(interval as unknown as ReturnType<typeof setTimeout>);

      const timeout = setTimeout(finish, durationMs);

      this.roleVoteTimeout = timeout;
      this._extraTimers.push(timeout);
      this._checkRoleVotesComplete(playerIds);
    });
  }

  private _checkRoleVotesComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.roleVoteResolve) return;

    // RES-03: nobody reachable (a room-wide Wi-Fi blip) is not "everyone
    // answered": let the phase timer run instead of fast-forwarding.
    const blocking = this._waitBlockingPlayerIds(playerIds);
    if (blocking.length === 0) return;
    if (haveAllExpectedPlayersResponded(blocking, rd.roleVotes.keys())) {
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
        if (this.progressStage === "submit") this.progressStage = null;
        resolve();
      };

      this.submissionResolve = finish;
      this.progressStage = "submit";
      this._broadcastProgress();

      const interval = setInterval(() => {
        this._checkSubmissionsComplete(this.expectedSubmissionPlayerIds);
      }, 200);
      this.submissionInterval = interval;
      this._extraTimers.push(interval as unknown as ReturnType<typeof setTimeout>);

      const timeout = setTimeout(finish, this.submissionSecs * 1000);

      this.submissionTimeout = timeout;
      this._extraTimers.push(timeout);
      this._checkSubmissionsComplete(playerIds);
    });
  }

  private _checkSubmissionsComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.submissionResolve) return;

    const blocking = this._waitBlockingPlayerIds(playerIds);
    if (blocking.length === 0) return; // RES-03: see _checkRoleVotesComplete
    if (haveAllExpectedPlayersResponded(blocking, rd.submittedPlayers)) {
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
        if (this.progressStage === "vote") this.progressStage = null;
        resolve();
      };

      this.votingResolve = finish;
      this.progressStage = "vote";
      this._broadcastProgress();

      const interval = setInterval(() => {
        this._checkVotesComplete(this.expectedVotingPlayerIds);
      }, 200);
      this.votingInterval = interval;
      this._extraTimers.push(interval as unknown as ReturnType<typeof setTimeout>);

      const timeout = setTimeout(finish, this.votingSecs * 1000);

      this.votingTimeout = timeout;
      this._extraTimers.push(timeout);
      this._checkVotesComplete(playerIds);
    });
  }

  private _checkVotesComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.votingResolve) return;

    // RES-03: see _checkRoleVotesComplete (only when nobody is reachable at
    // all; an empty list because every voter wrote the lone entry still ends).
    if (this._waitBlockingPlayerIds(playerIds).length === 0) return;
    if (haveAllExpectedPlayersResponded(this._currentVotingEligiblePlayerIds(playerIds), rd.votedPlayers)) {
      this.votingResolve();
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleRoleVote(client: Client, input: MedicalStoryInput): void {
    const rd = this.round;
    if (!rd) return;
    // M10: every role vote gets an answer, so a phone never shows "Vote
    // submitted" for a vote the server dropped.
    const reject = (reason: string, withPlayerList = false) => {
      this.send(client.sessionId, "ms_role_vote_ack", {
        accepted: false,
        reason,
        ...(withPlayerList ? { playerList: this._rolePlayerList() } : {}),
      });
    };
    if (!this.roleVoteResolve) {
      reject("The roles have already been decided.");
      return;
    }

    // GX-08: the voter's player list may predate another player's refresh.
    const patient = this._resolveId(asString(input.patient));
    const doctor = this._resolveId(asString(input.doctor));
    const nurse = this._resolveId(asString(input.nurse));
    if (!patient || !doctor || !nurse) {
      reject("Pick a player for each role.");
      return;
    }

    // Every pick must still be in the round (the reply carries the fresh list).
    if (![patient, doctor, nurse].every((id) => this.expectedRoleVotePlayerIds.includes(id))) {
      reject("Someone you picked has left. Pick again.", true);
      return;
    }

    // All three must be different
    if (patient === doctor || patient === nurse || doctor === nurse) {
      reject("Pick three different players.");
      return;
    }

    rd.roleVotes.set(client.sessionId, { patient, doctor, nurse });
    this.send(client.sessionId, "ms_role_vote_ack", { accepted: true });
    this._broadcastProgress();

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
    this._broadcastProgress();

    this._checkSubmissionsComplete(this.expectedSubmissionPlayerIds);
  }

  private _handleVote(client: Client, input: MedicalStoryInput): void {
    const rd = this.round;
    if (!rd || !this.votingResolve) return;

    // Every vote gets an answer, so a phone never sits on "Sending…". A
    // rejection keeps the voter's current vote (if any).
    const reject = (reason: string, removedId?: string) => {
      this.send(client.sessionId, "ms_vote_ack", {
        targetPlayerId: rd.phaseVotes.get(client.sessionId) ?? null,
        reason,
        ...(removedId ? { removedId } : {}),
      });
    };

    // GX-08: the voting list may predate the author's refresh.
    const targetId = this._resolveId(asString(input.targetPlayerId));
    if (!targetId) {
      reject("Pick an entry to vote for.");
      return;
    }

    // Can't vote for yourself
    if (targetId === client.sessionId) {
      reject("You can't vote for your own entry.");
      return;
    }

    // Must be a valid submission author (its author may have left)
    if (!rd.submissions.has(targetId)) {
      reject("That entry is no longer in the vote.", targetId);
      return;
    }

    // M8: a vote may be changed until voting closes (everyone in, or time).
    const isChange = rd.votedPlayers.has(client.sessionId);
    rd.phaseVotes.set(client.sessionId, targetId);
    rd.votedPlayers.add(client.sessionId);

    this.send(client.sessionId, "ms_vote_ack", { targetPlayerId: targetId });

    if (!isChange) this._broadcastProgress();
    this._checkVotesComplete(this.expectedVotingPlayerIds);
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /** Every id a player has had this round (a refresh changes it), live id first. */
  private _idsOf(id: string): string[] {
    const ids = [id];
    for (const from of this.idAliases.keys()) {
      if (from !== id && this._resolveId(from) === id) ids.push(from);
    }
    return ids;
  }

  /**
   * An author left for good while their entry is on screen (the vote or the
   * drumroll): take it off every ballot. The cached snapshot loses it too,
   * so a phone or TV that resyncs never sees it again.
   */
  private _withdrawEntry(removedId: string, removedIds: string[]): void {
    const rd = this.round;
    const sync = this.lastSync;
    if (!rd || !rd.currentPhase || !sync) return;
    const payload = sync.payload as Record<string, unknown>;
    if (payload.phase !== rd.currentPhase) return;
    const gone = new Set(removedIds);

    if (sync.type === "ms_voting_phase") {
      const ballot = Array.isArray(payload.submissions) ? (payload.submissions as { playerId: string }[]) : [];
      const submissions = ballot.filter((entry) => !gone.has(entry.playerId));
      if (submissions.length === ballot.length) return;
      this.lastSync = { type: sync.type, payload: { ...payload, submissions } };
      this.broadcast("ms_entry_removed", {
        phase: rd.currentPhase,
        stage: "vote",
        removedId,
        removedIds,
        entryCount: submissions.length,
        submissions,
      });
    } else if (sync.type === "ms_results_pending") {
      const entryCount = rd.submissions.size;
      this.lastSync = { type: sync.type, payload: { ...payload, entryCount } };
      this.broadcast("ms_entry_removed", {
        phase: rd.currentPhase,
        stage: "pending",
        removedId,
        removedIds,
        entryCount,
      });
    }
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
    return this.roundPhases.map((phase, index) => {
      const entry = this.round?.history.find((item) => item.phase === phase);
      return {
        phase,
        revealAtMs: index * RECAP_STEP_MS,
        winner: entry?.winner ?? null,
        canon: entry?.canon ?? null,
      };
    });
  }

  /** playerId → role for this round (empty until the roles are assigned). */
  private _rolesObject(): Record<string, Role> {
    return this.round ? Object.fromEntries(this.round.roles) : {};
  }

  /** M1/M11: the story context every phase message carries. */
  private _storyPayload(): { roles: Record<string, Role>; history: PhaseHistoryEntry[]; phases: GamePhase[] } {
    return { roles: this._rolesObject(), history: this._getPhaseHistory(), phases: [...this.roundPhases] };
  }

  /** Cache the broadcast for resyncs (M21), then send it to everyone. */
  private _publish(type: string, payload: Record<string, unknown>): void {
    this.lastSync = { type, payload };
    this.broadcast(type, payload);
  }

  /** The players a role can go to (names for the phones' chips). */
  private _rolePlayerList(): { id: string; name: string }[] {
    return this.roundPlayerIds.map((id) => ({ id, name: this.room.state.players.get(id)?.name ?? "Player" }));
  }

  /** M3: who is in for the current wait (role vote, submissions or votes). */
  private _progressPayload(): { stage: ProgressStage; doneIds: string[]; expectedIds: string[] } | null {
    const rd = this.round;
    const stage = this.progressStage;
    if (!rd || !stage) return null;

    let expectedIds: string[];
    let done: Set<string>;
    if (stage === "role") {
      expectedIds = [...this.expectedRoleVotePlayerIds];
      done = new Set(rd.roleVotes.keys());
    } else if (stage === "submit") {
      expectedIds = [...this.expectedSubmissionPlayerIds];
      done = new Set(rd.submittedPlayers);
    } else {
      // Only players with someone else's entry to vote for.
      const authors = [...rd.submissions.keys()];
      expectedIds = this.expectedVotingPlayerIds.filter((id) => authors.some((authorId) => authorId !== id));
      done = new Set(rd.votedPlayers);
    }
    return { stage, doneIds: expectedIds.filter((id) => done.has(id)), expectedIds };
  }

  private _broadcastProgress(): void {
    const payload = this._progressPayload();
    if (payload) this.broadcast("ms_progress", payload);
  }
}
