import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededRng, stringSeed } from "../../utils/rng";
import {
  buildCharacterAssignments,
  characterWindowSecs,
  computeOutlawPoints,
  computeRoundPoints,
  CREATOR_VOTE_POINTS,
  dealOutlaws,
  DEFAULT_TIME_LIMIT_SECS,
  haveAllExpectedPlayersResponded,
  MAX_BOUNTY_LENGTH,
  MIN_PLAYERS,
  normalizeBounty,
  normalizeCharacterDescription,
  normalizeCharacterName,
  normalizeCondition,
  normalizeReason,
  POSTER_REVEAL_MS,
  posterHasContent,
  posterWindowSecs,
  RESULTS_DISPLAY_MS,
  shuffleWithRng,
  tallyPosterVotes,
  type WantedCharacterAssignment,
  type WantedCharacterSubmission,
  type WantedPosterResult,
  type WantedPosterSubmission,
  votingWindowSecs,
} from "./wantedAdLogic";

const NO_ASSIGNMENT_REASON =
  "You didn't turn in an outlaw in time, so there's no poster for you to write this round. Sit tight for the reveal and the vote.";

/** Raw `game_input` payload — every field is untrusted until type-checked. */
interface WantedAdInput {
  action?: unknown;
  characterName?: unknown;
  characterDescription?: unknown;
  portraitDesign?: unknown;
  condition?: unknown;
  bounty?: unknown;
  reason?: unknown;
  targetAuthorId?: unknown;
}

/** Untrusted field → string ("" for anything that isn't one). */
function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

type RoundPhase = "character" | "poster" | "reveal" | "voting" | "result";

interface RoundData {
  characterAssignments: Map<string, WantedCharacterAssignment>;
  characters: Map<string, WantedCharacterSubmission>;
  posters: Map<string, WantedPosterSubmission>;
  characterSubmittedPlayers: Set<string>;
  posterSubmittedPlayers: Set<string>;
  votes: Map<string, string>;
  votedPlayers: Set<string>;
  results: WantedPosterResult[] | null;
  /** Current sub-phase — lets sendRoundStateSync replay the right broadcast. */
  phase: RoundPhase;
  /** Absolute wall-clock end of the current phase (for countdown recovery). */
  phaseEndsAt: number;
  /** Reveal loop cursor, so a mid-reveal reconnect resumes on the right poster. */
  revealIndex: number;
  revealTotal: number;
  currentRevealPoster: WantedPosterSubmission | null;
  /** Ballot exactly as broadcast in wa_voting_start (replayed by the sync). */
  votingPosters: WantedPosterSubmission[];
  /** Points earned this round, keyed by author id (migrated on reconnect). */
  roundScores: Map<string, number>;
  /** True when this round re-dealt the outlaw pool instead of creating outlaws. */
  redeal: boolean;
}

export default class WantedAdGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 6;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  /** The poster window; outlaw creation gets a third more (wantedAdLogic). */
  static override defaultTimeLimitSecs = DEFAULT_TIME_LIMIT_SECS;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;
  // Mirror GameMeta bounds (2/12) so GammaRoom's S17 lobby gating enforces them.
  static override minPlayers = 2;
  static override maxPlayers = 12;

  private round: RoundData | null = null;
  /**
   * Outlaws invented in the creation round, keyed by creator id. Players
   * invent outlaws once per game; later rounds re-deal this pool.
   */
  private characterPool: Map<string, WantedCharacterSubmission> = new Map();
  /** Author id → creator ids of the outlaws they have written up (avoid repeats). */
  private pairHistory: Map<string, Set<string>> = new Map();
  /** Reason the current round was skipped (replayed by the state sync). */
  private skipReason: string | null = null;
  private pendingScores: Map<string, number> = new Map();
  // Maps a dropped/reconnected session id to its replacement so a vote that
  // referenced the pre-reconnect poster id still resolves (see onPlayerReconnected).
  private posterIdAliases: Map<string, string> = new Map();
  private characterResolve: (() => void) | null = null;
  private posterResolve: (() => void) | null = null;
  private votingResolve: (() => void) | null = null;
  private expectedCharacterPlayerIds: string[] = [];
  private expectedPosterPlayerIds: string[] = [];
  private expectedVotingPlayerIds: string[] = [];
  private extraTimers: ReturnType<typeof setTimeout>[] = [];

  protected override async onLoad(): Promise<void> {
    // GX-06: never reset `score` here — GammaRoom keeps cumulative scores
    // across a playlist and resets them itself for a fresh session.
    for (const player of this.room.state.players.values()) {
      player.isReady = false;
      player.isEliminated = false;
    }
    this.characterPool = new Map();
    this.pairHistory = new Map();
  }

  protected override async runRound(roundNum: number): Promise<void> {
    // GX-03 / GX-05: reset all per-round state synchronously (before the first
    // await) so a skipped round, the practice round or the previous round can
    // never leak results, unscored points, aliases or waits into this one.
    this.resetRoundState();

    const players = this.activePlayers();
    if (players.length < MIN_PLAYERS) {
      this.skipRound(`Not enough connected players (need ${MIN_PLAYERS}+)`);
      return;
    }

    const playerIds = players.map((player) => player.id);
    const redeal = this.characterPool.size >= MIN_PLAYERS;
    this.round = {
      characterAssignments: new Map(),
      characters: new Map(),
      posters: new Map(),
      characterSubmittedPlayers: new Set(),
      posterSubmittedPlayers: new Set(),
      votes: new Map(),
      votedPlayers: new Set(),
      results: null,
      phase: redeal ? "poster" : "character",
      phaseEndsAt: 0,
      revealIndex: 0,
      revealTotal: 0,
      currentRevealPoster: null,
      votingPosters: [],
      roundScores: new Map(),
      redeal,
    };

    // M35: seed the deal so it's deterministic per (room run, round) instead
    // of Math.random (AGENTS.md ban). The practice round gets its own seed so
    // it doesn't preview round 1's pairings.
    const seedRound = this.roundSeedKey(roundNum);
    const assignmentRng = seededRng(stringSeed(`${this.seedPrefix}:${seedRound}:wa-assign`));

    if (!redeal) {
      // Outlaws are invented once per game, in the first round that runs.
      await this.runCharacterCreationPhase(playerIds);
      if (this.isCancelled() || !this.round) return;

      const createdCharacters = [...this.round.characters.values()].sort((a, b) => a.submittedAt - b.submittedAt);
      if (createdCharacters.length < MIN_PLAYERS) {
        this.skipRound("Not enough outlaw characters were submitted");
        return;
      }
      this.characterPool = new Map(createdCharacters.map((character) => [character.creatorId, character]));
      this.round.characterAssignments = buildCharacterAssignments(createdCharacters, assignmentRng);
    } else {
      // Later rounds: the same outlaws, a fresh seeded deal to everyone
      // here — nobody gets their own outlaw or (where possible) a repeat.
      const pool = [...this.characterPool.values()].sort((a, b) => a.submittedAt - b.submittedAt);
      this.round.characterAssignments = dealOutlaws(playerIds, pool, this.pairHistory, assignmentRng);
    }

    for (const [authorId, assignment] of this.round.characterAssignments) {
      const seen = this.pairHistory.get(authorId) ?? new Set<string>();
      seen.add(assignment.creatorId);
      this.pairHistory.set(authorId, seen);
    }

    const posterAuthorIds = [...this.round.characterAssignments.keys()];
    await this.runPosterCreationPhase(posterAuthorIds);
    if (this.isCancelled() || !this.round) return;

    const submitted = [...this.round.posters.values()].sort((a, b) => a.submittedAt - b.submittedAt);
    if (submitted.length === 0) {
      this.skipRound("No wanted posters were submitted");
      return;
    }
    // A seeded wall order (not submit order, which the TV's "turned in"
    // tiles would give away). Numbers are shared by the reveal and the ballot.
    const revealRng = seededRng(stringSeed(`${this.seedPrefix}:${seedRound}:wa-reveal`));
    const posters = shuffleWithRng(submitted, revealRng);
    posters.forEach((poster, index) => {
      poster.number = index + 1;
    });

    this.round.phase = "reveal";
    this.round.revealTotal = posters.length;
    this.broadcast("wa_reveal_start", {
      totalPosters: posters.length,
      displayMs: POSTER_REVEAL_MS,
    });

    for (let index = 0; index < posters.length; index++) {
      this.round.revealIndex = index;
      this.round.currentRevealPoster = posters[index];
      this.round.phaseEndsAt = Date.now() + POSTER_REVEAL_MS;
      this.broadcast("wa_reveal_poster", {
        poster: posters[index],
        index,
        totalPosters: posters.length,
        displayMs: POSTER_REVEAL_MS,
        serverTimestamp: Date.now(),
      });
      await this.delay(POSTER_REVEAL_MS);
      if (this.isCancelled()) return;
    }

    let results: WantedPosterResult[];
    if (posters.length === 1) {
      results = [{ ...posters[0], voteCount: 0, isWinner: true }];
    } else {
      // The `.some(...)` filter resolves to "every active player" whenever more
      // than one poster exists (any poster not authored by `playerId`); the
      // no-self-vote rule is enforced per-vote in handleVote. Kept as-is so a
      // poster author who dropped still leaves the rest able to vote.
      // RES: read who is here now, not the round-start list: a player who
      // reclaimed their slot under a new session id since then would be
      // turned away, and one who dropped would hold the vote open.
      const voterPool = this.activePlayers().map((player) => player.id);
      const eligibleVoterIds = voterPool.filter((playerId) => posters.some((poster) => poster.authorId !== playerId));
      const votingMs = this.scaleTimerMs(votingWindowSecs(posters.length) * 1000);

      this.round.phase = "voting";
      this.round.phaseEndsAt = Date.now() + votingMs;
      this.round.votingPosters = posters;
      this.broadcast("wa_voting_start", {
        posters,
        durationMs: votingMs,
        serverTimestamp: Date.now(),
        totalVoters: eligibleVoterIds.length,
      });

      await this.waitForVotes(eligibleVoterIds, votingMs);
      if (this.isCancelled() || !this.round) return;
      results = tallyPosterVotes(posters, this.round.votes);
    }

    this.round.phase = "result";
    this.round.results = results;
    this.round.roundScores = computeRoundPoints(results);
    this.pendingScores = new Map(this.round.roundScores);

    this.broadcast("wa_round_result", this.resultPayload(this.round));

    await this.delay(RESULTS_DISPLAY_MS);
  }

  protected override scoreRound(_round: number): void {
    for (const [playerId, points] of this.pendingScores.entries()) {
      const player = this.room.state.players.get(playerId);
      if (player) player.score += points;
    }
    this.pendingScores.clear();
  }

  override handleInput(client: Client, data: unknown): void {
    const input = data as WantedAdInput;
    if (!input || typeof input.action !== "string" || !this.round) return;

    switch (input.action) {
      case "wa_submit_character":
        this.handleCharacterSubmission(client, input);
        break;
      case "wa_submit_poster":
        this.handlePosterSubmission(client, input);
        break;
      case "wa_vote":
        this.handleVote(client, str(input.targetAuthorId));
        break;
    }
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    if (this.round) {
      if (this.round.characterAssignments.has(oldId)) {
        const assignment = this.round.characterAssignments.get(oldId)!;
        this.round.characterAssignments.delete(oldId);
        this.round.characterAssignments.set(newId, assignment.creatorId === oldId
          ? { ...assignment, creatorId: newId }
          : assignment);
      }

      for (const [authorId, assignment] of [...this.round.characterAssignments.entries()]) {
        if (assignment.creatorId === oldId) {
          this.round.characterAssignments.set(authorId, { ...assignment, creatorId: newId });
        }
      }

      if (this.round.characters.has(oldId)) {
        const character = this.round.characters.get(oldId)!;
        this.round.characters.delete(oldId);
        character.creatorId = newId;
        this.round.characters.set(newId, character);
      }

      if (this.round.posters.has(oldId)) {
        const poster = this.round.posters.get(oldId)!;
        this.round.posters.delete(oldId);
        poster.authorId = newId;
        this.round.posters.set(newId, poster);
        // Remember the old id so a vote already queued against it (from a
        // client that received wa_voting_start before the reconnect) still
        // resolves to the poster instead of "no longer available".
        this.posterIdAliases.set(oldId, newId);
      }

      for (const poster of this.round.posters.values()) {
        if (poster.characterCreatorId === oldId) poster.characterCreatorId = newId;
      }

      if (this.round.characterSubmittedPlayers.delete(oldId)) this.round.characterSubmittedPlayers.add(newId);
      if (this.round.posterSubmittedPlayers.delete(oldId)) this.round.posterSubmittedPlayers.add(newId);
      if (this.round.votedPlayers.delete(oldId)) this.round.votedPlayers.add(newId);

      if (this.round.votes.has(oldId)) {
        const target = this.round.votes.get(oldId)!;
        this.round.votes.delete(oldId);
        this.round.votes.set(newId, target === oldId ? newId : target);
      }
      for (const [voterId, targetAuthorId] of [...this.round.votes.entries()]) {
        if (targetAuthorId === oldId) this.round.votes.set(voterId, newId);
      }

      if (this.round.results) {
        this.round.results = this.round.results.map((result) => ({
          ...result,
          authorId: result.authorId === oldId ? newId : result.authorId,
          characterCreatorId: result.characterCreatorId === oldId ? newId : result.characterCreatorId,
        }));
      }

      if (this.round.roundScores.has(oldId)) {
        const pts = this.round.roundScores.get(oldId)!;
        this.round.roundScores.delete(oldId);
        this.round.roundScores.set(newId, pts);
      }
    }

    // The game-wide outlaw pool and deal history are keyed by session id too.
    const pooled = this.characterPool.get(oldId);
    if (pooled) {
      this.characterPool.delete(oldId);
      pooled.creatorId = newId;
      this.characterPool.set(newId, pooled);
    }
    const history = this.pairHistory.get(oldId);
    if (history) {
      this.pairHistory.delete(oldId);
      this.pairHistory.set(newId, history);
    }
    for (const seen of this.pairHistory.values()) {
      if (seen.delete(oldId)) seen.add(newId);
    }

    this.expectedCharacterPlayerIds = this.expectedCharacterPlayerIds.map((id) => id === oldId ? newId : id);
    this.expectedPosterPlayerIds = this.expectedPosterPlayerIds.map((id) => id === oldId ? newId : id);
    this.expectedVotingPlayerIds = this.expectedVotingPlayerIds.map((id) => id === oldId ? newId : id);

    if (this.pendingScores.has(oldId)) {
      const score = this.pendingScores.get(oldId)!;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, score);
    }

    // The TV marks who has turned in by id: re-send the progress with the
    // remapped id so a refreshed player doesn't show as still working.
    const rd = this.round;
    if (rd?.phase === "character" && this.expectedCharacterPlayerIds.length > 0) {
      this.broadcast("wa_character_progress", this.characterProgressPayload(rd));
    }
    if (rd?.phase === "poster" && this.expectedPosterPlayerIds.length > 0) {
      this.broadcast("wa_submission_progress", this.posterProgressPayload(rd));
    }
  }

  /**
   * S52 / G28-1 / GX-02: a phone or TV that refreshed mid-round missed the
   * one-shot wa_* broadcast that opened the current sub-phase. Replay it —
   * targeted to the reconnecting client — with the ACTUAL remaining time, the
   * live progress counts, and (phones) the player's own submission / vote
   * status, so a refreshed phone shows "submitted" instead of an empty form
   * that the server then rejects as "already turned in".
   */
  override sendRoundStateSync(client: Client): void {
    if (this.skipReason) {
      client.send("round_skipped", { reason: this.skipReason });
      return;
    }
    const rd = this.round;
    if (!rd) return;

    const id = client.sessionId;
    const isPlayer = !this.isViewScreenClient(client) && this.room.state.players.has(id);
    const remainingMs = Math.max(0, rd.phaseEndsAt - Date.now());
    const now = Date.now();

    switch (rd.phase) {
      case "character": {
        client.send("wa_character_creation_start", {
          totalPlayers: this.expectedCharacterPlayerIds.length,
          expectedIds: [...this.expectedCharacterPlayerIds],
          durationMs: remainingMs,
          serverTimestamp: now,
        });
        client.send("wa_character_progress", this.characterProgressPayload(rd));
        const character = isPlayer ? rd.characters.get(id) : undefined;
        if (character) {
          client.send("wa_character_ack", { accepted: true, character, alreadySubmitted: true });
        }
        break;
      }

      case "poster": {
        client.send("wa_submission_start", {
          totalPlayers: this.expectedPosterPlayerIds.length,
          expectedIds: [...this.expectedPosterPlayerIds],
          redeal: rd.redeal,
          durationMs: remainingMs,
          serverTimestamp: now,
          maxBountyLength: MAX_BOUNTY_LENGTH,
        });
        client.send("wa_submission_progress", this.posterProgressPayload(rd));
        if (!isPlayer) break;
        const assignment = rd.characterAssignments.get(id);
        if (!assignment) {
          client.send("wa_no_assignment", { reason: NO_ASSIGNMENT_REASON });
          break;
        }
        client.send("wa_assignment", {
          character: assignment,
          durationMs: remainingMs,
          serverTimestamp: now,
          maxBountyLength: MAX_BOUNTY_LENGTH,
        });
        const poster = rd.posters.get(id);
        if (poster) {
          client.send("wa_submit_ack", { accepted: true, poster, alreadySubmitted: true });
        }
        break;
      }

      case "reveal":
        client.send("wa_reveal_start", {
          totalPosters: rd.revealTotal,
          displayMs: POSTER_REVEAL_MS,
        });
        if (rd.currentRevealPoster) {
          client.send("wa_reveal_poster", {
            poster: rd.currentRevealPoster,
            index: rd.revealIndex,
            totalPosters: rd.revealTotal,
            displayMs: remainingMs,
            serverTimestamp: now,
          });
        }
        break;

      case "voting": {
        client.send("wa_voting_start", {
          posters: rd.votingPosters,
          durationMs: remainingMs,
          serverTimestamp: now,
          totalVoters: this.expectedVotingPlayerIds.length,
        });
        client.send("wa_vote_update", {
          votesIn: rd.votedPlayers.size,
          totalVoters: this.expectedVotingPlayerIds.length,
        });
        const target = isPlayer ? rd.votes.get(id) : undefined;
        if (target !== undefined) {
          client.send("wa_vote_ack", { accepted: true, targetAuthorId: target, alreadyVoted: true });
        }
        break;
      }

      case "result":
        if (rd.results) client.send("wa_round_result", this.resultPayload(rd));
        break;
    }
  }

  /**
   * A permanently-dropped player can never respond again, so remove them from
   * every phase's expected list and re-check whether everyone remaining has
   * responded — otherwise a drop mid-phase stalls to the full timeout. Their
   * poster stays on the wall (it's already part of reveal/voting).
   */
  override onPlayerDropped(sessionId: string): void {
    this.expectedCharacterPlayerIds = this.expectedCharacterPlayerIds.filter((id) => id !== sessionId);
    this.expectedPosterPlayerIds = this.expectedPosterPlayerIds.filter((id) => id !== sessionId);
    this.expectedVotingPlayerIds = this.expectedVotingPlayerIds.filter((id) => id !== sessionId);

    // Their outlaw leaves the pool for later rounds (a poster already
    // written about it stays on this round's wall).
    this.characterPool.delete(sessionId);
    this.pairHistory.delete(sessionId);

    const rd = this.round;
    if (rd) {
      rd.characterAssignments.delete(sessionId);
      rd.characters.delete(sessionId);
      rd.characterSubmittedPlayers.delete(sessionId);
      rd.posterSubmittedPlayers.delete(sessionId);
      rd.votedPlayers.delete(sessionId);
      rd.votes.delete(sessionId);
    }

    // Re-broadcast honest progress counts so phones/TVs don't show stale
    // totals — for the phase that's running (both expected lists stay set
    // across phases, and a late character count would overwrite the poster
    // count on the TV).
    if (rd?.phase === "character" && this.expectedCharacterPlayerIds.length > 0) {
      this.broadcast("wa_character_progress", this.characterProgressPayload(rd));
    }
    if (rd?.phase === "poster" && this.expectedPosterPlayerIds.length > 0) {
      this.broadcast("wa_submission_progress", this.posterProgressPayload(rd));
    }
    if (this.expectedVotingPlayerIds.length > 0) {
      this.broadcast("wa_vote_update", {
        votesIn: rd?.votedPlayers.size ?? 0,
        totalVoters: this.expectedVotingPlayerIds.length,
      });
    }

    // If everyone left has responded, resolve the current phase's wait early.
    // `.every([])` is true, so an emptied expected list also resolves.
    if (this.characterResolve &&
        haveAllExpectedPlayersResponded(rd?.characterSubmittedPlayers ?? new Set(), this.expectedCharacterPlayerIds)) {
      this.characterResolve();
    }
    if (this.posterResolve &&
        haveAllExpectedPlayersResponded(rd?.posterSubmittedPlayers ?? new Set(), this.expectedPosterPlayerIds)) {
      this.posterResolve();
    }
    if (this.votingResolve &&
        haveAllExpectedPlayersResponded(rd?.votedPlayers ?? new Set(), this.expectedVotingPlayerIds)) {
      this.votingResolve();
    }
  }

  override teardown(): void {
    super.teardown();
    this.resetRoundState();
  }

  private resetRoundState(): void {
    for (const timer of this.extraTimers) clearTimeout(timer);
    this.extraTimers = [];
    this.round = null;
    this.skipReason = null;
    this.pendingScores.clear();
    this.posterIdAliases.clear();
    this.characterResolve = null;
    this.posterResolve = null;
    this.votingResolve = null;
    this.expectedCharacterPlayerIds = [];
    this.expectedPosterPlayerIds = [];
    this.expectedVotingPlayerIds = [];
  }

  private skipRound(reason: string): void {
    this.skipReason = reason;
    this.broadcast("round_skipped", { reason });
  }

  private resultPayload(rd: RoundData) {
    const results = rd.results ?? [];
    return {
      posters: results,
      winnerAuthorIds: results.filter((result) => result.isWinner).map((result) => result.authorId),
      scores: Object.fromEntries(rd.roundScores),
      /** The outlaw-inventor share of `scores` (CREATOR_VOTE_POINTS per vote). */
      outlawPoints: Object.fromEntries(computeOutlawPoints(results)),
      creatorVotePoints: CREATOR_VOTE_POINTS,
      totalVotes: rd.votes.size,
    };
  }

  /** Progress for the TV tiles and phones; `expectedIds` lets the TV mark who is sitting out. */
  private characterProgressPayload(rd: RoundData) {
    return {
      submittedCount: rd.characterSubmittedPlayers.size,
      submittedIds: [...rd.characterSubmittedPlayers],
      totalPlayers: this.expectedCharacterPlayerIds.length,
      expectedIds: [...this.expectedCharacterPlayerIds],
    };
  }

  private posterProgressPayload(rd: RoundData) {
    return {
      submittedCount: rd.posterSubmittedPlayers.size,
      submittedIds: [...rd.posterSubmittedPlayers],
      totalPlayers: this.expectedPosterPlayerIds.length,
      expectedIds: [...this.expectedPosterPlayerIds],
    };
  }

  private activePlayers() {
    return [...this.room.state.players.values()].filter((player) => this.isPlayerActive(player));
  }

  private async runCharacterCreationPhase(playerIds: string[]) {
    const durationMs = this.scaleTimerMs(characterWindowSecs(this.room.state.gameConfig.timeLimitSecs) * 1000);
    const serverTimestamp = Date.now();

    if (this.round) {
      this.round.phase = "character";
      this.round.phaseEndsAt = serverTimestamp + durationMs;
    }

    this.broadcast("wa_character_creation_start", {
      totalPlayers: playerIds.length,
      expectedIds: [...playerIds],
      durationMs,
      serverTimestamp,
    });

    await this.waitForCharacters(playerIds, durationMs);
  }

  private async runPosterCreationPhase(playerIds: string[]) {
    const durationMs = this.scaleTimerMs(posterWindowSecs(this.room.state.gameConfig.timeLimitSecs) * 1000);
    const serverTimestamp = Date.now();

    if (this.round) {
      this.round.phase = "poster";
      this.round.phaseEndsAt = serverTimestamp + durationMs;
    }

    this.broadcast("wa_submission_start", {
      totalPlayers: playerIds.length,
      expectedIds: [...playerIds],
      redeal: this.round?.redeal ?? false,
      durationMs,
      serverTimestamp,
      maxBountyLength: MAX_BOUNTY_LENGTH,
    });

    const assignments = this.round!.characterAssignments;
    for (const [authorId, character] of assignments.entries()) {
      this.send(authorId, "wa_assignment", {
        character,
        durationMs,
        serverTimestamp,
        maxBountyLength: MAX_BOUNTY_LENGTH,
      });
    }
    // G28-2: players who didn't turn in an outlaw have no poster to write —
    // tell them so instead of leaving them on "waiting for an assignment".
    for (const player of this.activePlayers()) {
      if (!assignments.has(player.id)) {
        this.send(player.id, "wa_no_assignment", { reason: NO_ASSIGNMENT_REASON });
      }
    }

    await this.waitForPosters(playerIds, durationMs);
  }

  private waitForCharacters(playerIds: string[], durationMs: number): Promise<void> {
    this.expectedCharacterPlayerIds = [...playerIds];
    if (playerIds.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        this.characterResolve = null;
        resolve();
      };

      this.characterResolve = () => finish();

      const timeout = setTimeout(() => finish(), durationMs);
      this.extraTimers.push(timeout);
    });
  }

  private waitForPosters(playerIds: string[], durationMs: number): Promise<void> {
    this.expectedPosterPlayerIds = [...playerIds];
    if (playerIds.length === 0) return Promise.resolve();
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        this.posterResolve = null;
        resolve();
      };

      this.posterResolve = () => finish();

      const timeout = setTimeout(() => finish(), durationMs);
      this.extraTimers.push(timeout);
    });
  }

  private waitForVotes(playerIds: string[], durationMs: number): Promise<void> {
    this.expectedVotingPlayerIds = [...playerIds];
    if (playerIds.length === 0) return Promise.resolve();

    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timeout);
        this.votingResolve = null;
        resolve();
      };

      this.votingResolve = () => finish();

      const timeout = setTimeout(() => finish(), durationMs);
      this.extraTimers.push(timeout);
    });
  }

  private handleCharacterSubmission(client: Client, input: WantedAdInput): void {
    if (!this.round || !this.characterResolve) return;
    if (this.round.characterSubmittedPlayers.has(client.sessionId)) {
      // G28-1: a repeat (e.g. after a refresh) re-confirms the stored
      // character instead of bouncing the player back to an empty form.
      const existing = this.round.characters.get(client.sessionId);
      this.send(client.sessionId, "wa_character_ack", existing
        ? { accepted: true, character: existing, alreadySubmitted: true }
        : { accepted: false, reason: "You already turned in your outlaw character." });
      return;
    }

    const name = normalizeCharacterName(str(input.characterName));
    const description = normalizeCharacterDescription(str(input.characterDescription));
    const portraitDesign = str(input.portraitDesign).slice(0, 20_000);

    if (!name || !portraitDesign) {
      this.send(client.sessionId, "wa_character_ack", {
        accepted: false,
        reason: "Add a character name and drawing before submitting.",
      });
      return;
    }

    const character: WantedCharacterSubmission = {
      creatorId: client.sessionId,
      name,
      description,
      portraitDesign,
      submittedAt: Date.now(),
    };

    this.round.characters.set(client.sessionId, character);
    this.round.characterSubmittedPlayers.add(client.sessionId);

    this.send(client.sessionId, "wa_character_ack", {
      accepted: true,
      character,
    });
    this.broadcast("wa_character_progress", this.characterProgressPayload(this.round));

    if (haveAllExpectedPlayersResponded(this.round.characterSubmittedPlayers, this.expectedCharacterPlayerIds)) {
      this.characterResolve?.();
    }
  }

  private handlePosterSubmission(client: Client, input: WantedAdInput): void {
    if (!this.round || !this.posterResolve) return;
    if (this.round.posterSubmittedPlayers.has(client.sessionId)) {
      // G28-1: idempotent repeat — re-confirm the stored poster.
      const existing = this.round.posters.get(client.sessionId);
      this.send(client.sessionId, "wa_submit_ack", existing
        ? { accepted: true, poster: existing, alreadySubmitted: true }
        : { accepted: false, reason: "You already turned in your poster for this round." });
      return;
    }

    const character = this.round.characterAssignments.get(client.sessionId);
    if (!character) {
      this.send(client.sessionId, "wa_no_assignment", { reason: NO_ASSIGNMENT_REASON });
      return;
    }

    const poster: WantedPosterSubmission = {
      authorId: client.sessionId,
      characterCreatorId: character.creatorId,
      characterName: character.name,
      characterDescription: character.description,
      portraitDesign: character.portraitDesign,
      condition: normalizeCondition(str(input.condition)),
      bounty: normalizeBounty(typeof input.bounty === "number" && Number.isFinite(input.bounty) ? input.bounty : str(input.bounty)),
      reason: normalizeReason(str(input.reason)),
      submittedAt: Date.now(),
    };
    // Every line is optional, but a poster with none of them is blank.
    if (!posterHasContent(poster)) {
      this.send(client.sessionId, "wa_submit_ack", {
        accepted: false,
        reason: "Fill in at least one line: the condition, the bounty or why they're wanted.",
      });
      return;
    }

    this.round.posters.set(client.sessionId, poster);
    this.round.posterSubmittedPlayers.add(client.sessionId);

    this.send(client.sessionId, "wa_submit_ack", {
      accepted: true,
      poster,
    });
    this.broadcast("wa_submission_progress", this.posterProgressPayload(this.round));

    if (haveAllExpectedPlayersResponded(this.round.posterSubmittedPlayers, this.expectedPosterPlayerIds)) {
      this.posterResolve?.();
    }
  }

  private handleVote(client: Client, targetAuthorId: string): void {
    if (!this.round || !this.votingResolve || !targetAuthorId) return;
    if (!this.expectedVotingPlayerIds.includes(client.sessionId)) {
      this.send(client.sessionId, "wa_vote_ack", { accepted: false, reason: "You'll vote in the next round." });
      return;
    }
    if (this.round.votedPlayers.has(client.sessionId)) {
      // G28-1: idempotent repeat — re-confirm the recorded vote.
      const existing = this.round.votes.get(client.sessionId);
      this.send(client.sessionId, "wa_vote_ack", existing !== undefined
        ? { accepted: true, targetAuthorId: existing, alreadyVoted: true }
        : { accepted: false, reason: "Vote already locked in." });
      return;
    }

    // Resolve through reconnect aliases: a client that received wa_voting_start
    // before a poster's author reconnected may still hold the old author id.
    let resolvedTarget = targetAuthorId;
    let hops = 0;
    while (this.posterIdAliases.has(resolvedTarget) && hops < 16) {
      resolvedTarget = this.posterIdAliases.get(resolvedTarget)!;
      hops++;
    }

    if (resolvedTarget === client.sessionId) {
      this.send(client.sessionId, "wa_vote_ack", {
        accepted: false,
        reason: "You can't vote for your own poster.",
      });
      return;
    }
    if (!this.round.posters.has(resolvedTarget)) {
      this.send(client.sessionId, "wa_vote_ack", {
        accepted: false,
        reason: "That poster is no longer available.",
      });
      return;
    }

    this.round.votes.set(client.sessionId, resolvedTarget);
    this.round.votedPlayers.add(client.sessionId);

    this.send(client.sessionId, "wa_vote_ack", { accepted: true, targetAuthorId: resolvedTarget });
    this.broadcast("wa_vote_update", {
      votesIn: this.round.votedPlayers.size,
      totalVoters: this.expectedVotingPlayerIds.length,
    });

    if (haveAllExpectedPlayersResponded(this.round.votedPlayers, this.expectedVotingPlayerIds)) {
      this.votingResolve?.();
    }
  }
}
