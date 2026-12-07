/**
 * server/src/games/registry-20-odd-one-out/index.ts
 *
 * "Odd One Out" — social deduction with subtle micro-actions.
 *
 * Game Rules
 * ──────────
 * • Each round, one or more players are secretly designated "odd".
 * • The "odd" players get a secret micro-action prompt (e.g., "Wink once
 *   every 10 seconds"). Normal players see NO action — just "You are normal".
 * • Players observe each other through repeated 10-second windows.
 * • Normal players can vote at ANY TIME during observation or the final
 *   voting phase. The odd player(s) do NOT vote — they earn points based
 *   on deception (incorrect guesses against them).
 * • Correct voters earn base points + a speed bonus. Incorrect voters get 0.
 * • The "odd" player(s) earn deception points for each incorrect vote.
 *
 * Server Flow
 * ───────────
 *   onLoad()    — reset player state
 *   runRound()  — assign roles → send prompts → observation windows (voting
 *                 open throughout) → final voting window → results
 *   scoreRound()— apply points
 *   handleInput()— handle "vote" and "acknowledge_prompt" messages
 *
 * Privacy
 * ───────
 * Roles and prompts are sent via room.send() (private messages), never placed
 * in the public schema, to prevent leaking who is "odd".
 *
 * Reveal integrity (G20-1)
 * ────────────────────────
 * Voting closes the moment results are computed; the revealed results are
 * frozen and are exactly what scoreRound applies (late votes used to change
 * the applied scores after the TV had already shown them).
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededRng, seededShuffle, stringSeed } from "../../utils/rng";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Number of 10-second observation windows per round. */
const OBSERVATION_WINDOWS = 3;

/** Duration of each observation window in milliseconds. */
const WINDOW_DURATION_MS = 10_000;

/** Pause between windows for players to refocus (ms). */
const INTER_WINDOW_PAUSE_MS = 2_000;

/** Time allowed for voting (ms). */
const VOTING_DURATION_MS = 20_000;

/** Base points awarded for a correct vote. */
const CORRECT_VOTE_POINTS = 100;

/** Maximum speed bonus (earned by the first voter). */
const MAX_SPEED_BONUS = 50;

/** Points awarded to each "odd" player per incorrect vote against a non-odd player. */
const ODD_DECEPTION_POINTS = 30;

/** Time to display results before moving on (ms). */
const RESULTS_DISPLAY_MS = 6_000;

// ── Prompt pool ───────────────────────────────────────────────────────────────

/**
 * Each round selects two prompts: one for "normal" players, one for "odd" players.
 * Prompts are designed to be subtle and hard to distinguish at a glance.
 */
const PROMPT_PAIRS: { normal: string; odd: string }[] = [
  { normal: "Try not to blink", odd: "Blink slowly once every 10 seconds" },
  { normal: "Breathe only through your nose", odd: "Breathe only through your mouth" },
  { normal: "Keep both feet flat on the floor", odd: "Cross your legs or ankles" },
  { normal: "Keep your hands completely still", odd: "Tap your thumb against your fingers once every 10 seconds" },
  { normal: "Look straight ahead", odd: "Glance briefly to your left once every 10 seconds" },
  { normal: "Sit perfectly still", odd: "Shift your weight subtly once every 10 seconds" },
  { normal: "Rest your hands on your lap", odd: "Touch or rub the inside of your left wrist once every 10 seconds" },
  { normal: "Keep a neutral expression", odd: "Wink once every 10 seconds" },
  { normal: "Sit with your back straight", odd: "Lean slightly forward once every 10 seconds" },
  { normal: "Keep your mouth closed", odd: "Clear your throat softly once every 10 seconds" },
];

// ── Per-round tracking (not in schema) ────────────────────────────────────────

interface RoundResults {
  oddPlayerIds: string[];
  votes: Record<string, string>;
  scores: Record<string, number>;
  promptPair: { normal: string; odd: string };
}

type OddSubPhase = "idle" | "prompt" | "observing" | "paused" | "voting_final" | "results" | "skipped";

interface RoundData {
  /** Session IDs of the "odd" players this round. */
  oddPlayerIds: Set<string>;
  /** Map of voterId → suspectId. */
  votes: Map<string, string>;
  /** Map of voterId → epoch ms when vote was cast. */
  voteTimestamps: Map<string, number>;
  /** Epoch ms when voting phase started. */
  votingStartedAt: number;
  /** Which prompt pair index was used this round. */
  promptPairIndex: number;
  /** Vote targets announced in `voting_open` (re-sent on resync). */
  voteTargets: { id: string; name: string }[];
  /** G20-1: true once results are computed — later votes are rejected. */
  votingClosed: boolean;
  /** G20-1: the revealed results; scoreRound applies exactly these. */
  results: RoundResults | null;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class OddOneOutGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "private" as const;
  // S17: mirror GameMeta's 3–12 bounds so GammaRoom._startGame enforces them
  // (the design doc and GameMeta demand at least 3 for meaningful deduction).
  static override minPlayers = 3;
  static override maxPlayers = 12;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = true;

  private roundData: RoundData | null = null;
  private roundResolve: (() => void) | null = null;
  private usedPromptIndices: Set<number> = new Set();

  /** Current observation window (0 = not in observation) for round-state sync. */
  private currentWindow = 0;
  /** G20-2: current sub-phase + its absolute end time, for round-state sync. */
  private subPhase: OddSubPhase = "idle";
  private subPhaseEndsAt = 0;
  private skipReason = "";
  // S15: the final-voting-window poll interval + fallback timeout are not
  // self-guarded against teardown — register them so teardown clears them
  // instead of letting them tick against `roundData = null` forever.
  private _extraIntervals: ReturnType<typeof setInterval>[] = [];
  private _extraTimeouts: ReturnType<typeof setTimeout>[] = [];

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    this.usedPromptIndices.clear();
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
  }

  protected override async runRound(round: number): Promise<void> {
    // Null the previous round's results FIRST so a skipped round (players < 2)
    // can't re-apply the prior round's scores via scoreRound's _computeResults.
    // G20-2: also reset the window/sub-phase synchronously (before any await)
    // — a resync during the next round's prompt used to replay the previous
    // round's last `window_start`, skipping the "Got it!" acknowledgement.
    this.roundData = null;
    this.currentWindow = 0;
    this.subPhase = "idle";
    this.subPhaseEndsAt = 0;
    this.skipReason = "";
    this.roundResolve = null;
    this._clearExtraTimers();

    const players = this._activePlayers();
    if (players.length < 2) {
      // Need at least 2 players for any deduction
      this.subPhase = "skipped";
      this.skipReason = "Not enough players (need 2+)";
      this.broadcast("round_skipped", { reason: this.skipReason });
      return;
    }

    // 1. Assign roles
    const oddCount = this._oddCountForPlayerCount(players.length);
    const shuffled = seededShuffle(players, stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:roles`));
    const oddPlayerIds = new Set(shuffled.slice(0, oddCount).map((p) => p.id));

    // 2. Pick a prompt pair (avoid repeats across rounds)
    const promptPairIndex = this._pickPromptPairIndex(round);
    const promptPair = PROMPT_PAIRS[promptPairIndex];

    const rd: RoundData = {
      oddPlayerIds,
      votes: new Map(),
      voteTimestamps: new Map(),
      votingStartedAt: 0,
      promptPairIndex,
      voteTargets: players.map((p) => ({ id: p.id, name: p.name })),
      votingClosed: false,
      results: null,
    };
    this.roundData = rd;
    this.subPhase = "prompt";

    // 3. Send private prompts to each player
    //    Brief delay to ensure clients have mounted the in_round component
    //    after the phase state change (Colyseus patches at ~50ms intervals).
    await this.delay(200);
    if (this.isCancelled() || this.roundData !== rd) return;

    // Normal players: role "normal", NO prompt (just told they're normal)
    // Odd players: role "odd", get the odd prompt
    for (const player of players) {
      const isOdd = oddPlayerIds.has(player.id);
      this.send(player.id, "assign_prompt", {
        role: isOdd ? "odd" : "normal",
        prompt: isOdd ? promptPair.odd : "",
        windowCount: OBSERVATION_WINDOWS,
        windowDurationMs: WINDOW_DURATION_MS,
        acknowledged: false,
      });
    }

    // Reset ready flags for prompt acknowledgement
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
    }

    // 4. Wait for all players to acknowledge their prompt (with timeout)
    this.broadcast("phase_info", { subPhase: "prompt_acknowledge" });
    await this.waitForAllReady(15_000);
    if (this.isCancelled() || this.roundData !== rd) return;

    // 5. Open voting at the start of observation — players can vote ANY TIME
    //    from now until the final voting window closes.
    //    Odd players are excluded from voting — only normal players vote.
    const voters = players.filter((p) => !rd.oddPlayerIds.has(p.id));
    rd.votingStartedAt = Date.now();
    this.broadcast("voting_open", {
      serverTimestamp: Date.now(),
      // Send ALL player IDs as vote targets (so normals can vote for anyone
      // including other normals), but mark who the voters are
      playerIds: rd.voteTargets,
      voterCount: voters.length,
    });

    // 6. Run observation windows (voting is open throughout)
    for (let w = 1; w <= OBSERVATION_WINDOWS; w++) {
      // 2.10: `oddPrompt` used to be broadcast here, leaking the secret to the
      // TV and to normal players ("Look For This Action") and gutting the
      // deduction loop in both directions. The odd player already received it
      // privately via `assign_prompt`.
      this.currentWindow = w;
      this.subPhase = "observing";
      this.subPhaseEndsAt = Date.now() + WINDOW_DURATION_MS;
      this.broadcast("window_start", {
        windowNumber: w,
        totalWindows: OBSERVATION_WINDOWS,
        durationMs: WINDOW_DURATION_MS,
        serverTimestamp: Date.now(),
      });
      await this.delay(WINDOW_DURATION_MS);
      if (this.isCancelled() || this.roundData !== rd) return;

      // Check if all votes are already in — can skip remaining windows
      if (this._allVotesIn()) break;

      if (w < OBSERVATION_WINDOWS) {
        this.subPhase = "paused";
        this.subPhaseEndsAt = Date.now() + INTER_WINDOW_PAUSE_MS;
        this.broadcast("window_pause", {
          nextWindowIn: INTER_WINDOW_PAUSE_MS,
          serverTimestamp: Date.now(),
        });
        await this.delay(INTER_WINDOW_PAUSE_MS);
        if (this.isCancelled() || this.roundData !== rd) return;

        if (this._allVotesIn()) break;
      }
    }

    // 7. Final voting window — "last chance" for anyone who hasn't voted
    if (!this._allVotesIn()) {
      this.subPhase = "voting_final";
      this.subPhaseEndsAt = Date.now() + VOTING_DURATION_MS;
      this.broadcast("voting_final", {
        durationMs: VOTING_DURATION_MS,
        serverTimestamp: Date.now(),
        playerIds: rd.voteTargets,
      });

      // Wait for all votes or timeout
      await new Promise<void>((resolve) => {
        let settled = false;
        let checkVotes: ReturnType<typeof setInterval> | null = null;
        let votingTimeout: ReturnType<typeof setTimeout> | null = null;
        const finish = () => {
          if (settled) return;
          settled = true;
          if (checkVotes) clearInterval(checkVotes);
          if (votingTimeout) clearTimeout(votingTimeout);
          if (this.roundResolve === finish) this.roundResolve = null;
          resolve();
        };
        this.roundResolve = finish;

        checkVotes = setInterval(() => {
          if (this._allVotesIn()) finish();
        }, 200);
        this._extraIntervals.push(checkVotes);

        votingTimeout = setTimeout(finish, VOTING_DURATION_MS);
        this._extraTimeouts.push(votingTimeout);
      });
      if (this.isCancelled() || this.roundData !== rd) return;
    }

    // 8. Reveal results. G20-1: close voting and freeze what is revealed —
    // scoreRound applies exactly this snapshot.
    rd.votingClosed = true;
    const results = this._computeResults();
    rd.results = results;
    this.currentWindow = 0;
    this.subPhase = "results";
    this.subPhaseEndsAt = Date.now() + RESULTS_DISPLAY_MS;
    this.broadcast("round_result", results);
    await this.delay(RESULTS_DISPLAY_MS);
  }

  protected override scoreRound(_round: number): void {
    if (!this.roundData) return;

    // G20-1: apply the revealed (frozen) results, never a recomputation.
    const results = this.roundData.results ?? this._computeResults();

    // Apply scores
    for (const [playerId, points] of Object.entries(results.scores)) {
      const player = this.room.state.players.get(playerId);
      if (player) {
        player.score += points;
      }
    }
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const input = data as { action?: unknown; suspectId?: unknown };
    if (typeof input.action !== "string") return;

    switch (input.action) {
      case "acknowledge_prompt":
        this._handleAcknowledgePrompt(client);
        break;
      case "vote":
        this._handleVote(client, input.suspectId);
        break;
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearExtraTimers();
    this.roundData = null;
    this.roundResolve = null;
    this.currentWindow = 0;
    this.subPhase = "idle";
    this.subPhaseEndsAt = 0;
  }

  private _clearExtraTimers(): void {
    for (const i of this._extraIntervals) clearInterval(i);
    this._extraIntervals = [];
    for (const t of this._extraTimeouts) clearTimeout(t);
    this._extraTimeouts = [];
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    if (!this.roundData) return;

    if (this.roundData.oddPlayerIds.delete(oldId)) {
      this.roundData.oddPlayerIds.add(newId);
    }
    if (this.roundData.votes.has(oldId)) {
      const targetId = this.roundData.votes.get(oldId) ?? "";
      this.roundData.votes.delete(oldId);
      this.roundData.votes.set(newId, targetId === oldId ? newId : targetId);
    }
    if (this.roundData.voteTimestamps.has(oldId)) {
      const timestamp = this.roundData.voteTimestamps.get(oldId) ?? 0;
      this.roundData.voteTimestamps.delete(oldId);
      this.roundData.voteTimestamps.set(newId, timestamp);
    }
    for (const [voterId, targetId] of [...this.roundData.votes.entries()]) {
      if (targetId === oldId) {
        this.roundData.votes.set(voterId, newId);
      }
    }
    for (const target of this.roundData.voteTargets) {
      if (target.id === oldId) target.id = newId;
    }
    // GX-08: the frozen (revealed) results are what scoreRound applies — a
    // refresh during the results screen must not cost the player their points.
    const res = this.roundData.results;
    if (res) {
      res.oddPlayerIds = res.oddPlayerIds.map((id) => (id === oldId ? newId : id));
      const votes: Record<string, string> = {};
      for (const [voter, target] of Object.entries(res.votes)) {
        votes[voter === oldId ? newId : voter] = target === oldId ? newId : target;
      }
      res.votes = votes;
      if (oldId in res.scores) {
        res.scores[newId] = (res.scores[newId] ?? 0) + res.scores[oldId];
        delete res.scores[oldId];
      }
    }
  }

  /**
   * M21 (theme #1) / G20-2 / GX-02: re-send an idempotent snapshot of the
   * current sub-phase so a refreshed phone (or a TV that joined mid-round)
   * resumes where the room is — prompt acknowledgement, the current window
   * with its true remaining time, the final vote, or the frozen results.
   * Displays get only the shared messages (never a role/prompt).
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round") return;

    if (this.subPhase === "skipped") {
      client.send("round_skipped", { reason: this.skipReason });
      return;
    }

    const rd = this.roundData;
    if (!rd) return;

    const now = Date.now();
    const remainingMs = Math.max(0, this.subPhaseEndsAt - now);
    const isDisplay = this.isViewScreenClient(client);
    const player = isDisplay ? undefined : this.room.state.players.get(client.sessionId);

    if (this.subPhase === "results" && rd.results) {
      client.send("round_result", rd.results);
      return;
    }

    if (player) {
      const isOdd = rd.oddPlayerIds.has(client.sessionId);
      const promptPair = PROMPT_PAIRS[rd.promptPairIndex];
      client.send("assign_prompt", {
        role: isOdd ? "odd" : "normal",
        prompt: isOdd ? promptPair.odd : "",
        windowCount: OBSERVATION_WINDOWS,
        windowDurationMs: WINDOW_DURATION_MS,
        // G20-3: a phone that already tapped "Got it!" shows "waiting".
        acknowledged: this.subPhase === "prompt" && player.isReady,
      });
    }

    if (this.subPhase === "prompt") {
      client.send("phase_info", { subPhase: "prompt_acknowledge" });
      return;
    }

    // Voting has started (observation / pause / final): replay voting_open
    // first (it resets the client's vote state), then the current sub-phase,
    // then this player's own vote and the live count.
    if (rd.votingStartedAt > 0 && !rd.votingClosed) {
      client.send("voting_open", {
        serverTimestamp: now,
        playerIds: rd.voteTargets,
        voterCount: this._eligibleVoterCount(),
      });
    }

    if (this.subPhase === "observing" && this.currentWindow > 0) {
      client.send("window_start", {
        windowNumber: this.currentWindow,
        totalWindows: OBSERVATION_WINDOWS,
        durationMs: remainingMs,
        serverTimestamp: now,
      });
    } else if (this.subPhase === "paused") {
      client.send("window_pause", { nextWindowIn: remainingMs, serverTimestamp: now });
    } else if (this.subPhase === "voting_final") {
      client.send("voting_final", {
        durationMs: remainingMs,
        serverTimestamp: now,
        playerIds: rd.voteTargets,
      });
    }

    if (player) {
      const suspectId = rd.votes.get(client.sessionId);
      if (suspectId) client.send("vote_confirmed", { suspectId });
    }
    if (rd.votingStartedAt > 0) {
      client.send("vote_count_update", {
        votesIn: this._votesInCount(),
        totalVoters: this._eligibleVoterCount(),
      });
    }
  }

  override onPlayerDropped(sessionId: string): void {
    // G20-1: once results are revealed they are frozen — a drop can't edit them.
    if (!this.roundData || this.roundData.votingClosed) return;

    this.roundData.oddPlayerIds.delete(sessionId);
    this.roundData.votes.delete(sessionId);
    this.roundData.voteTimestamps.delete(sessionId);
    for (const [voterId, targetId] of [...this.roundData.votes.entries()]) {
      if (targetId === sessionId) {
        this.roundData.votes.delete(voterId);
        this.roundData.voteTimestamps.delete(voterId);
      }
    }

    // The dropped player was also a vote target/counter — push an updated
    // anonymous count so the clients' "x/y voted" doesn't go stale.
    this.broadcast("vote_count_update", {
      votesIn: this._votesInCount(),
      totalVoters: this._eligibleVoterCount(),
    });

    if (this._allVotesIn()) {
      this.roundResolve?.();
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleAcknowledgePrompt(client: Client): void {
    const player = this.room.state.players.get(client.sessionId);
    if (player) {
      player.isReady = true;
    }
  }

  private _handleVote(client: Client, suspectId: unknown): void {
    if (!this.roundData || typeof suspectId !== "string" || !suspectId) return;
    if (this.roundData.votingStartedAt === 0) return; // voting hasn't started
    // G20-1: voting closes when the results are computed/revealed.
    if (this.roundData.votingClosed) return;

    const voterId = client.sessionId;

    // Odd players cannot vote
    if (this.roundData.oddPlayerIds.has(voterId)) return;

    // Can't vote for yourself
    if (suspectId === voterId) return;

    // Can't vote twice
    if (this.roundData.votes.has(voterId)) return;

    // Suspect must be a valid player
    if (!this.room.state.players.has(suspectId)) return;

    this.roundData.votes.set(voterId, suspectId);
    this.roundData.voteTimestamps.set(voterId, Date.now());

    // Notify the voter their vote was recorded
    this.send(voterId, "vote_confirmed", { suspectId });

    // Broadcast anonymous vote count update — only normal players count as voters
    this.broadcast("vote_count_update", {
      votesIn: this._votesInCount(),
      totalVoters: this._eligibleVoterCount(),
    });
  }

  /** Normal (non-odd) players the vote currently waits on. */
  private _eligibleVoterCount(): number {
    const rd = this.roundData;
    if (!rd) return 0;
    return this._activePlayers().filter(
      (p) => this.isPlayerBlockingWait(p) && !rd.oddPlayerIds.has(p.id),
    ).length;
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** Return connected, non-eliminated players. */
  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /** Determine how many "odd" players for a given player count. */
  private _oddCountForPlayerCount(playerCount: number): number {
    if (playerCount <= 5) return 1;
    if (playerCount <= 8) return 2;
    return 3;
  }

  /** Pick a prompt pair index, avoiding repeats until all are used. */
  private _pickPromptPairIndex(round: number): number {
    if (this.usedPromptIndices.size >= PROMPT_PAIRS.length) {
      this.usedPromptIndices.clear();
    }
    const available = PROMPT_PAIRS.map((_, i) => i).filter(
      (i) => !this.usedPromptIndices.has(i),
    );
    const rng = seededRng(stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:prompt`));
    const idx = available[Math.floor(rng() * available.length)];
    this.usedPromptIndices.add(idx);
    return idx;
  }

  /** Check whether all normal (non-odd) players have voted. */
  private _allVotesIn(): boolean {
    if (!this.roundData) return true;
    const normalVoters = [...this.room.state.players.values()].filter(
      (p) => this.isPlayerBlockingWait(p) && !this.roundData!.oddPlayerIds.has(p.id),
    );
    return normalVoters.every((p) => this.roundData!.votes.has(p.id));
  }

  private _votesInCount(): number {
    if (!this.roundData) return 0;

    const eligibleVoterIds = new Set(
      [...this.room.state.players.values()]
        .filter((p) => !this.roundData!.oddPlayerIds.has(p.id))
        .filter((p) => this.isPlayerBlockingWait(p))
        .map((p) => p.id),
    );

    let votesIn = 0;
    for (const voterId of this.roundData.votes.keys()) {
      if (eligibleVoterIds.has(voterId)) votesIn += 1;
    }
    return votesIn;
  }

  /** Compute results and per-player scores for the current round. */
  private _computeResults(): RoundResults {
    if (!this.roundData) {
      return { oddPlayerIds: [], votes: {}, scores: {}, promptPair: PROMPT_PAIRS[0] };
    }

    const { oddPlayerIds, votes, voteTimestamps, votingStartedAt, promptPairIndex } = this.roundData;
    const promptPair = PROMPT_PAIRS[promptPairIndex];
    const scores: Record<string, number> = {};

    // Collect all vote timestamps for speed bonus calculation
    const correctVoteTimestamps: number[] = [];
    for (const [voterId, suspectId] of votes.entries()) {
      if (oddPlayerIds.has(suspectId)) {
        correctVoteTimestamps.push(voteTimestamps.get(voterId) ?? Infinity);
      }
    }
    correctVoteTimestamps.sort((a, b) => a - b);

    // Score voters (only normal players can vote)
    let incorrectVoteCount = 0;
    for (const [voterId, suspectId] of votes.entries()) {
      if (oddPlayerIds.has(suspectId)) {
        // Correct vote — base points + speed bonus
        const voteTime = voteTimestamps.get(voterId) ?? Infinity;
        const elapsedMs = Math.max(0, voteTime - votingStartedAt);
        // Speed bonus: faster voters get more. Linear decay over the total
        // observation + voting duration.
        const totalDurationMs = (OBSERVATION_WINDOWS * WINDOW_DURATION_MS) +
          ((OBSERVATION_WINDOWS - 1) * INTER_WINDOW_PAUSE_MS) + VOTING_DURATION_MS;
        const speedFraction = Math.max(0, 1 - elapsedMs / totalDurationMs);
        const speedBonus = Math.round(MAX_SPEED_BONUS * speedFraction);
        scores[voterId] = CORRECT_VOTE_POINTS + speedBonus;
      } else {
        // Wrong vote
        scores[voterId] = 0;
        incorrectVoteCount++;
      }
    }

    // Non-voters who are NORMAL get 0 (they should have voted)
    for (const p of this._activePlayers()) {
      if (!(p.id in scores) && !oddPlayerIds.has(p.id)) {
        scores[p.id] = 0;
        // Count non-voters as incorrect for deception purposes
        incorrectVoteCount++;
      }
    }

    // Odd players earn deception points for each incorrect/missing vote
    for (const oddId of oddPlayerIds) {
      scores[oddId] = incorrectVoteCount * ODD_DECEPTION_POINTS;
    }

    return {
      oddPlayerIds: [...oddPlayerIds],
      votes: Object.fromEntries(votes),
      scores,
      promptPair,
    };
  }
}
