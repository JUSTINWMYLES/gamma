/**
 * server/src/games/registry-20-odd-one-out/index.ts
 *
 * "Odd One Out" — social deduction with subtle micro-actions.
 *
 * Game Rules
 * ──────────
 * • Each round EVERY player gets a secret card. Most players are "normal" and
 *   share one action ("Touch your nose"); the odd one(s) out get a related but
 *   different action from the same family ("Touch your ear").
 * • Every phone shows the same screens (same card, same buttons, same vote
 *   list) so peeking at a neighbour's phone gives nothing away.
 * • In each 10-second observation window everyone does their action once and
 *   taps "I did it" (self-report — `did_action`).
 * • Between windows the TV replays the window that just ended: when each
 *   player tapped "I did it" (`window_replay`). Phones can open the same
 *   replay. No video — just the self-report timeline, for reference.
 * • Voting opens after window 1 (so nobody can bank a blind guess) and stays
 *   open until the final "last chance" window. Everyone votes — the odd ones
 *   vote too, as a decoy, so a phone that never votes isn't a tell.
 * • Pass / Skip (design: "optional Pass or Skip (penalized)"): instead of
 *   accusing anyone a player may pass. It costs PASS_PENALTY, and not voting
 *   at all counts as a pass ("auto-skip"), so idling is never cheaper than
 *   pressing Pass. A pass is an abstention: the odd ones are judged only by
 *   the normal players who accused someone.
 * • Scoring (both roles top out at 180 with 3 windows; the floor is -20):
 *     - everyone: +10 per window they confirmed doing their action;
 *     - a normal player who votes for an odd one: +100, plus a speed bonus by
 *       rank among the correct voters (+50 / +30 / +15);
 *     - an odd player: up to +150 for surviving, scaled by the share of
 *       accusing normal players who did NOT accuse them and by the share of
 *       windows they confirmed doing their odd action (do nothing, earn
 *       nothing — passes can't change that);
 *     - anyone who passes, or never votes while the vote waits on them: -20.
 *
 * Server Flow
 * ───────────
 *   onLoad()     — reset player state and the per-game accuracy tally
 *   runRound()   — deal cards → acknowledge → observation windows (voting opens
 *                  after window 1) → final voting window → results
 *   scoreRound() — apply the frozen results
 *   handleInput() — "acknowledge_prompt", "did_action", "vote", "pass"
 *
 * Privacy
 * ───────
 * Roles and prompts are sent via room.send() (private messages), never placed
 * in the public schema, to prevent leaking who is "odd". The anonymous vote
 * count counts every player (it used to count normals only, which leaked how
 * many odd players there were).
 *
 * Reveal integrity (G20-1)
 * ────────────────────────
 * Voting closes the moment results are computed; the revealed results are
 * frozen and are exactly what scoreRound applies.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededRng, seededShuffle, stringSeed } from "../../utils/rng";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Number of observation windows per round. */
export const OBSERVATION_WINDOWS = 3;

/** Duration of each observation window in milliseconds. */
export const WINDOW_DURATION_MS = 10_000;

/** Pause between windows: the TV replays the window that just ended (ms). */
export const INTER_WINDOW_PAUSE_MS = 3_000;

/** Time allowed for the final "last chance" vote (ms). */
export const VOTING_DURATION_MS = 30_000;

/** Time players get to peek at their card and tap "Got it" (ms). */
export const PROMPT_ACK_TIMEOUT_MS = 20_000;

/** Voting opens once this many observation windows have finished (E). */
export const VOTING_OPENS_AFTER_WINDOW = 1;

/** Base points awarded for a correct vote. */
export const CORRECT_VOTE_POINTS = 100;

/** Speed bonus by rank among correct voters (1st, 2nd, 3rd; later get 0). */
export const SPEED_BONUS_BY_RANK: readonly number[] = [50, 30, 15];

/** Points per observation window a player confirms doing their action. */
export const ACTION_POINTS = 10;

/** Most an odd player can earn for surviving (nobody accused them, every window done). */
export const ODD_SURVIVE_MAX = 150;

/**
 * Points lost for passing instead of accusing anyone — or for never voting
 * while the vote waited on you (that counts as a pass, so idling is never
 * cheaper than pressing Pass).
 */
export const PASS_PENALTY = 20;

/** Fewest players a round needs: with 2 the only voter always wins (D). */
export const MIN_PLAYERS_FOR_ROUND = 3;

/** Time to show the reveal before moving on (ms) — the TV unmask takes ~3 s. */
export const RESULTS_DISPLAY_MS = 8_000;

// ── Prompt pool ───────────────────────────────────────────────────────────────

/**
 * Each round picks one pair: the normal players all get `normal`, the odd
 * player(s) get `odd`. Both are done once in every observation window, come
 * from the same family (so the odd one blends in), are visible or audible
 * across a room, and are safe seated — no standing, no touching anyone else.
 * Keep the two texts about the same length: the card is the same size for
 * both roles.
 */
export const PROMPT_PAIRS: readonly { normal: string; odd: string }[] = [
  { normal: "Touch your nose", odd: "Touch your ear" },
  { normal: "Scratch your head", odd: "Scratch your chin" },
  { normal: "Nod your head once", odd: "Tilt your head once" },
  { normal: "Raise your eyebrows", odd: "Scrunch your nose" },
  { normal: "Shrug both shoulders", odd: "Roll one shoulder" },
  { normal: "Tap your knee twice", odd: "Tap your knee 3 times" },
  { normal: "Smile at someone", odd: "Squint at someone" },
  { normal: "Glance at the ceiling", odd: "Glance at the floor" },
  { normal: "Rub your hands together", odd: "Rub the back of your neck" },
  { normal: "Cough softly", odd: "Clear your throat" },
  { normal: "Give someone a thumbs-up", odd: "Give someone a peace sign" },
  { normal: "Say \"hmm\" out loud", odd: "Say \"huh\" out loud" },
  { normal: "Fix your hair", odd: "Tug your earlobe" },
  { normal: "Touch your nose, right hand", odd: "Touch your nose, left hand" },
  { normal: "Stretch your arms up", odd: "Stretch your neck" },
  { normal: "Sigh quietly", odd: "Yawn quietly" },
  { normal: "Clap once, softly", odd: "Snap your fingers once" },
  { normal: "Drum your fingers", odd: "Wiggle your fingers" },
  { normal: "Purse your lips", odd: "Puff out your cheeks" },
  { normal: "Rest your chin on a hand", odd: "Rest your cheek on a hand" },
];

// ── Per-round tracking (not in schema) ────────────────────────────────────────

type Role = "odd" | "normal";

/** One player's line in the reveal. */
export interface PlayerOutcome {
  role: Role;
  /** Who they accused (null: passed or no vote). Odd players' votes are decoys. */
  votedFor: string | null;
  /** Pressed Pass instead of accusing anyone. */
  passed: boolean;
  /** -PASS_PENALTY for a pass or a missing vote, else 0. */
  passPoints: number;
  /** Normal player who accused an odd one. */
  correct: boolean;
  /** Windows they confirmed doing their action. */
  windowsDone: number;
  actionPoints: number;
  votePoints: number;
  speedPoints: number;
  /** 1-based rank among the correct voters (0: not a correct voter). */
  speedRank: number;
  /** Odd players: how many normal players accused them. */
  spottedBy: number;
  survivePoints: number;
  total: number;
}

export interface RoundResults {
  oddPlayerIds: string[];
  /** voterId → suspectId, every player's vote (odd players' are decoys). */
  votes: Record<string, string>;
  /** Players who pressed Pass. */
  passes: string[];
  /** Round points per player (what scoreRound applies). */
  scores: Record<string, number>;
  promptPair: { normal: string; odd: string };
  /** Everyone dealt into the round, in seat order (names survive a drop). */
  players: { id: string; name: string }[];
  outcomes: Record<string, PlayerOutcome>;
  windowsPlayed: number;
  /** Normal players who accused someone — the odd ones are judged by them (passes abstain). */
  normalVoterCount: number;
  /** Per-game accuracy after this round: rounds played as a normal player, and how many they spotted. */
  accuracy: Record<string, { correct: number; rounds: number }>;
}

/** One observation window's "I did it" timeline (the replay). */
export interface WindowReplay {
  window: number;
  durationMs: number;
  /** Taps in order; atMs is from the window's start (over durationMs: tapped in the pause after it). */
  marks: { id: string; atMs: number }[];
  /** Players dealt in who never tapped for this window. */
  noReport: string[];
}

type OddSubPhase = "idle" | "prompt" | "observing" | "paused" | "voting_final" | "results" | "skipped";

interface RoundData {
  /** Session IDs of the "odd" players this round. */
  oddPlayerIds: Set<string>;
  /** Map of voterId → suspectId. */
  votes: Map<string, string>;
  /** Map of voterId → epoch ms when the vote was cast. */
  voteTimestamps: Map<string, number>;
  /** Map of playerId → windows they confirmed doing their action. */
  actionsDone: Map<string, Set<number>>;
  /** Players who passed instead of accusing anyone. */
  passes: Set<string>;
  /** Server time each observation window started (window → epoch ms). */
  windowStartedAt: Map<number, number>;
  /** When each player tapped "I did it": playerId → window → ms after the window started. */
  actionAt: Map<string, Map<number, number>>;
  /** True once voting has opened (after window 1). */
  votingOpen: boolean;
  /** Which prompt pair index was used this round. */
  promptPairIndex: number;
  /** Everyone dealt into the round — the vote targets (re-sent on resync). */
  voteTargets: { id: string; name: string }[];
  /** Observation windows started so far. */
  windowsPlayed: number;
  /** Players whose slot was removed mid-round (they no longer count as voters). */
  departed: Set<string>;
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
  /** Per-game accuracy as a normal player (shown in the reveal). */
  private accuracy: Map<string, { correct: number; rounds: number }> = new Map();

  /** Current observation window (0 = not started) for round-state sync. */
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
    this.accuracy.clear();
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
  }

  protected override async runRound(round: number): Promise<void> {
    // Null the previous round's results FIRST so a skipped round can't
    // re-apply the prior round's scores via scoreRound.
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
    if (players.length < MIN_PLAYERS_FOR_ROUND) {
      // D: with 2 players the only voter has exactly one choice — a free win.
      this.subPhase = "skipped";
      this.skipReason = `Need ${MIN_PLAYERS_FOR_ROUND}+ players — round skipped`;
      this.broadcast("round_skipped", { reason: this.skipReason });
      return;
    }

    // M: clear the ready flags now (not after the prompt delay) so the TV's
    // "Ready / Reading…" tiles never flash the previous phase's "Ready".
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
    }

    // 1. Assign roles
    const oddCount = this._oddCountForPlayerCount(players.length);
    const shuffled = seededShuffle(players, stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:roles`));
    const oddPlayerIds = new Set(shuffled.slice(0, oddCount).map((p) => p.id));

    // 2. Pick a prompt pair (avoid repeats across rounds)
    const promptPairIndex = this._pickPromptPairIndex(round);

    const rd: RoundData = {
      oddPlayerIds,
      votes: new Map(),
      voteTimestamps: new Map(),
      actionsDone: new Map(),
      passes: new Set(),
      windowStartedAt: new Map(),
      actionAt: new Map(),
      votingOpen: false,
      promptPairIndex,
      voteTargets: players.map((p) => ({ id: p.id, name: p.name })),
      windowsPlayed: 0,
      departed: new Set(),
      votingClosed: false,
      results: null,
    };
    this.roundData = rd;
    this.subPhase = "prompt";

    // 3. Deal the secret cards. Brief delay so clients have mounted the
    //    in_round component after the phase change (patches go out ~50 ms).
    await this.delay(200);
    if (this.isCancelled() || this.roundData !== rd) return;

    this.broadcast("round_setup", this._roundSetupPayload(rd));
    for (const player of players) {
      this.send(player.id, "assign_prompt", this._promptPayload(rd, player.id, false));
    }

    // 4. Wait for everyone to peek and acknowledge (with timeout)
    this.broadcast("phase_info", { subPhase: "prompt_acknowledge" });
    await this.waitForAllReady(this.scaleTimerMs(PROMPT_ACK_TIMEOUT_MS));
    if (this.isCancelled() || this.roundData !== rd) return;

    // 5. Observation windows. Voting opens after window 1 and stays open.
    for (let w = 1; w <= OBSERVATION_WINDOWS; w++) {
      // 2.10: the odd prompt is never broadcast (it leaked the secret).
      this.currentWindow = w;
      rd.windowsPlayed = w;
      this.subPhase = "observing";
      this.subPhaseEndsAt = Date.now() + WINDOW_DURATION_MS;
      rd.windowStartedAt.set(w, Date.now());
      this.broadcast("window_start", {
        windowNumber: w,
        totalWindows: OBSERVATION_WINDOWS,
        durationMs: WINDOW_DURATION_MS,
        totalMs: WINDOW_DURATION_MS,
        serverTimestamp: Date.now(),
        votingOpen: rd.votingOpen,
      });
      await this.delay(WINDOW_DURATION_MS);
      if (this.isCancelled() || this.roundData !== rd) return;

      // The replay of the window that just ended: the TV plays it in the
      // pause (and loops it in the last-chance vote); phones can open it.
      this.broadcast("window_replay", this._replayPayload(rd, w));

      if (!rd.votingOpen && w >= VOTING_OPENS_AFTER_WINDOW) {
        this._openVoting(rd);
      }

      // Everyone has voted — skip the remaining windows.
      if (rd.votingOpen && this._allVotesIn()) break;

      if (w < OBSERVATION_WINDOWS) {
        this.subPhase = "paused";
        this.subPhaseEndsAt = Date.now() + INTER_WINDOW_PAUSE_MS;
        this.broadcast("window_pause", {
          nextWindowIn: INTER_WINDOW_PAUSE_MS,
          totalMs: INTER_WINDOW_PAUSE_MS,
          serverTimestamp: Date.now(),
          windowNumber: w,
        });
        await this.delay(INTER_WINDOW_PAUSE_MS);
        if (this.isCancelled() || this.roundData !== rd) return;

        if (rd.votingOpen && this._allVotesIn()) break;
      }
    }

    // 6. Final voting window — "last chance" for anyone who hasn't voted
    if (!rd.votingOpen) this._openVoting(rd);
    if (!this._allVotesIn()) {
      const votingDurationMs = this.scaleTimerMs(VOTING_DURATION_MS);
      this.subPhase = "voting_final";
      this.subPhaseEndsAt = Date.now() + votingDurationMs;
      this.broadcast("voting_final", {
        durationMs: votingDurationMs,
        totalMs: votingDurationMs,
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

        votingTimeout = setTimeout(finish, votingDurationMs);
        this._extraTimeouts.push(votingTimeout);
      });
      if (this.isCancelled() || this.roundData !== rd) return;
    }

    // 7. Reveal results. G20-1: close voting and freeze what is revealed —
    // scoreRound applies exactly this snapshot.
    rd.votingClosed = true;
    this._recordAccuracy(rd);
    const results = this._computeResults();
    rd.results = results;
    this.subPhase = "results";
    this.subPhaseEndsAt = Date.now() + RESULTS_DISPLAY_MS;
    this.broadcast("round_result", results);
    await this.delay(RESULTS_DISPLAY_MS);
  }

  protected override scoreRound(_round: number): void {
    if (!this.roundData) return;

    // G20-1: apply the revealed (frozen) results, never a recomputation.
    const results = this.roundData.results ?? this._computeResults();

    for (const [playerId, points] of Object.entries(results.scores)) {
      const player = this.room.state.players.get(playerId);
      if (player) {
        player.score += points;
      }
    }
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const input = data as { action?: unknown; suspectId?: unknown; window?: unknown };
    if (typeof input.action !== "string") return;

    switch (input.action) {
      case "acknowledge_prompt":
        this._handleAcknowledgePrompt(client);
        break;
      case "did_action":
        this._handleDidAction(client, input.window);
        break;
      case "vote":
        this._handleVote(client, input.suspectId);
        break;
      case "pass":
        this._handlePass(client);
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
    const swap = (id: string) => (id === oldId ? newId : id);

    const acc = this.accuracy.get(oldId);
    if (acc) {
      this.accuracy.delete(oldId);
      this.accuracy.set(newId, acc);
    }

    const rd = this.roundData;
    if (!rd) return;

    if (rd.oddPlayerIds.delete(oldId)) rd.oddPlayerIds.add(newId);
    if (rd.departed.delete(oldId)) rd.departed.add(newId);
    if (rd.passes?.delete(oldId)) rd.passes.add(newId);

    const votes = new Map<string, string>();
    for (const [voter, target] of rd.votes) votes.set(swap(voter), swap(target));
    rd.votes = votes;

    const stamps = new Map<string, number>();
    for (const [voter, at] of rd.voteTimestamps) stamps.set(swap(voter), at);
    rd.voteTimestamps = stamps;

    const done = rd.actionsDone.get(oldId);
    if (done) {
      rd.actionsDone.delete(oldId);
      rd.actionsDone.set(newId, done);
    }
    const tapTimes = rd.actionAt?.get(oldId);
    if (tapTimes) {
      rd.actionAt.delete(oldId);
      rd.actionAt.set(newId, tapTimes);
    }

    for (const target of rd.voteTargets) target.id = swap(target.id);

    // GX-08: the frozen (revealed) results are what scoreRound applies — a
    // refresh during the results screen must not cost the player their points.
    const res = rd.results;
    if (res) {
      res.oddPlayerIds = res.oddPlayerIds.map(swap);
      const resVotes: Record<string, string> = {};
      for (const [voter, target] of Object.entries(res.votes)) resVotes[swap(voter)] = swap(target);
      res.votes = resVotes;
      res.passes = res.passes.map(swap);
      if (Object.prototype.hasOwnProperty.call(res.scores, oldId)) {
        res.scores[newId] = (res.scores[newId] ?? 0) + res.scores[oldId];
        delete res.scores[oldId];
      }
      if (Object.prototype.hasOwnProperty.call(res.outcomes, oldId)) {
        const o = res.outcomes[oldId];
        delete res.outcomes[oldId];
        res.outcomes[newId] = o;
      }
      for (const o of Object.values(res.outcomes)) {
        if (o.votedFor) o.votedFor = swap(o.votedFor);
      }
      if (Object.prototype.hasOwnProperty.call(res.accuracy, oldId)) {
        res.accuracy[newId] = res.accuracy[oldId];
        delete res.accuracy[oldId];
      }
      // res.players shares its objects with rd.voteTargets (already swapped).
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
    const dealtIn = !!player && rd.voteTargets.some((t) => t.id === client.sessionId);

    if (this.subPhase === "results" && rd.results) {
      client.send("round_result", rd.results);
      return;
    }

    client.send("round_setup", this._roundSetupPayload(rd));

    if (player && dealtIn) {
      // G20-3: a phone that already tapped "Got it!" shows "waiting".
      client.send("assign_prompt", this._promptPayload(rd, client.sessionId, this.subPhase === "prompt" && player.isReady));
    }

    if (this.subPhase === "prompt") {
      client.send("phase_info", { subPhase: "prompt_acknowledge" });
      return;
    }

    // Voting has started (observation / pause / final): replay voting_open
    // first (it resets the client's vote state), then the current sub-phase,
    // then this player's own vote, their confirmed windows and the count.
    if (rd.votingOpen && !rd.votingClosed) {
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
        totalMs: WINDOW_DURATION_MS,
        serverTimestamp: now,
        votingOpen: rd.votingOpen,
      });
    } else if (this.subPhase === "paused") {
      client.send("window_pause", {
        nextWindowIn: remainingMs,
        totalMs: INTER_WINDOW_PAUSE_MS,
        serverTimestamp: now,
        windowNumber: this.currentWindow,
      });
    } else if (this.subPhase === "voting_final") {
      client.send("voting_final", {
        durationMs: remainingMs,
        totalMs: this.scaleTimerMs(VOTING_DURATION_MS),
        serverTimestamp: now,
        playerIds: rd.voteTargets,
      });
    }

    // The replays of every window that has ended (TV and phones).
    for (const w of this._finishedWindows(rd)) {
      client.send("window_replay", this._replayPayload(rd, w));
    }

    if (player && dealtIn) {
      const suspectId = rd.votes.get(client.sessionId);
      if (suspectId) client.send("vote_confirmed", { suspectId });
      else if (rd.passes.has(client.sessionId)) client.send("vote_confirmed", { suspectId: null, passed: true });
      const done = rd.actionsDone.get(client.sessionId);
      if (done && done.size > 0) {
        client.send("action_confirmed", { window: this.currentWindow, done: [...done].sort((a, b) => a - b) });
      }
    }
    client.send("vote_count_update", {
      votesIn: this._votesInCount(),
      totalVoters: this._eligibleVoterCount(),
    });
  }

  override onPlayerDropped(sessionId: string): void {
    // G20-1: once results are revealed they are frozen — a drop can't edit them.
    const rd = this.roundData;
    if (!rd || rd.votingClosed) return;

    // The leaver stops counting as a voter and their own vote goes (it must
    // not take a speed-bonus rank from someone still playing). Their role and
    // the votes AGAINST them stay: a correct accusation of an odd player who
    // then left still counts, and a wrong one stays wrong.
    rd.departed.add(sessionId);
    rd.votes.delete(sessionId);
    rd.voteTimestamps.delete(sessionId);
    rd.passes?.delete(sessionId);

    this.broadcast("vote_count_update", {
      votesIn: this._votesInCount(),
      totalVoters: this._eligibleVoterCount(),
    });

    if (rd.votingOpen && this._allVotesIn()) {
      this.roundResolve?.();
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleAcknowledgePrompt(client: Client): void {
    if (!this.roundData) return;
    const player = this.room.state.players.get(client.sessionId);
    if (player) {
      player.isReady = true;
    }
  }

  /** C: self-reported "I did my action" for the current window. */
  private _handleDidAction(client: Client, windowNumber: unknown): void {
    const rd = this.roundData;
    if (!rd || rd.votingClosed) return;
    if (typeof windowNumber !== "number" || !Number.isInteger(windowNumber)) return;
    if (windowNumber < 1 || windowNumber !== this.currentWindow) return;
    // During the window, or in the pause / final vote right after it (a
    // player who acted in the last second taps a beat later).
    if (this.subPhase !== "observing" && this.subPhase !== "paused" && this.subPhase !== "voting_final") return;

    const playerId = client.sessionId;
    if (!rd.voteTargets.some((t) => t.id === playerId)) return;

    let done = rd.actionsDone.get(playerId);
    if (!done) {
      done = new Set();
      rd.actionsDone.set(playerId, done);
    }
    if (!done.has(windowNumber)) {
      done.add(windowNumber);
      // Replay timeline: the first tap per window, from the window's start.
      const startedAt = rd.windowStartedAt.get(windowNumber);
      if (startedAt !== undefined) {
        let times = rd.actionAt.get(playerId);
        if (!times) {
          times = new Map();
          rd.actionAt.set(playerId, times);
        }
        times.set(windowNumber, Math.max(0, Date.now() - startedAt));
      }
      // A late tap (the pause / final vote after the window) updates the
      // replay that has already gone out for that window.
      if (this.subPhase !== "observing") {
        this.broadcast("window_replay", this._replayPayload(rd, windowNumber));
      }
    }
    this.send(playerId, "action_confirmed", { window: windowNumber, done: [...done].sort((a, b) => a - b) });
  }

  /** The round, if a vote or pass from `voterId` may be recorded now. */
  private _openBallot(voterId: string): RoundData | null {
    const rd = this.roundData;
    if (!rd) return null;
    if (!rd.votingOpen) return null; // E: voting opens after window 1
    // G20-1: voting closes when the results are computed/revealed.
    if (rd.votingClosed) return null;
    // Only players dealt into this round vote (odd players too — decoys).
    if (!rd.voteTargets.some((t) => t.id === voterId)) return null;
    // One ballot each: a vote or a pass, never both, never twice.
    if (this._hasBallot(rd, voterId)) return null;
    return rd;
  }

  private _handleVote(client: Client, suspectId: unknown): void {
    if (typeof suspectId !== "string" || !suspectId) return;
    const voterId = client.sessionId;
    const rd = this._openBallot(voterId);
    if (!rd) return;

    // Can't vote for yourself
    if (suspectId === voterId) return;

    // Suspect must have been dealt into the round
    if (!rd.voteTargets.some((t) => t.id === suspectId)) return;

    rd.votes.set(voterId, suspectId);
    rd.voteTimestamps.set(voterId, Date.now());

    // Notify the voter their vote was recorded
    this.send(voterId, "vote_confirmed", { suspectId });
    this._afterBallot();
  }

  /** Pass / Skip: abstain from accusing anyone (costs PASS_PENALTY). */
  private _handlePass(client: Client): void {
    const voterId = client.sessionId;
    const rd = this._openBallot(voterId);
    if (!rd) return;

    rd.passes.add(voterId);
    this.send(voterId, "vote_confirmed", { suspectId: null, passed: true });
    this._afterBallot();
  }

  private _afterBallot(): void {
    // L: anonymous count over EVERY player (a normals-only total leaked the
    // number of odd players). Passes count as "in" — the count can't tell.
    this.broadcast("vote_count_update", {
      votesIn: this._votesInCount(),
      totalVoters: this._eligibleVoterCount(),
    });

    if (this.subPhase === "voting_final" && this._allVotesIn()) {
      this.roundResolve?.();
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private _openVoting(rd: RoundData): void {
    rd.votingOpen = true;
    this.broadcast("voting_open", {
      serverTimestamp: Date.now(),
      playerIds: rd.voteTargets,
      voterCount: this._eligibleVoterCount(),
    });
  }

  /** Windows that have ended (their replay is final or still taking late taps). */
  private _finishedWindows(rd: RoundData): number[] {
    const last = this.subPhase === "observing" ? this.currentWindow - 1 : this.currentWindow;
    const out: number[] = [];
    for (let w = 1; w <= last; w++) {
      if (rd.windowStartedAt.has(w)) out.push(w);
    }
    return out;
  }

  /** The "I did it" timeline of one window, for the TV / phone replay. */
  private _replayPayload(rd: RoundData, w: number): WindowReplay {
    const marks: { id: string; atMs: number }[] = [];
    const noReport: string[] = [];
    for (const { id } of rd.voteTargets) {
      if (rd.departed.has(id)) continue;
      const at = rd.actionAt.get(id)?.get(w);
      if (at === undefined) noReport.push(id);
      else marks.push({ id, atMs: at });
    }
    marks.sort((a, b) => a.atMs - b.atMs);
    return { window: w, durationMs: WINDOW_DURATION_MS, marks, noReport };
  }

  private _roundSetupPayload(rd: RoundData) {
    return {
      players: rd.voteTargets,
      totalWindows: OBSERVATION_WINDOWS,
      windowDurationMs: WINDOW_DURATION_MS,
      votingOpensAfterWindow: VOTING_OPENS_AFTER_WINDOW,
      passPenalty: PASS_PENALTY,
    };
  }

  private _promptPayload(rd: RoundData, playerId: string, acknowledged: boolean) {
    const pair = PROMPT_PAIRS[rd.promptPairIndex];
    const isOdd = rd.oddPlayerIds.has(playerId);
    return {
      role: isOdd ? "odd" : "normal",
      // A: every player gets an action — the odd ones a related, different one.
      prompt: isOdd ? pair.odd : pair.normal,
      windowCount: OBSERVATION_WINDOWS,
      windowDurationMs: WINDOW_DURATION_MS,
      acknowledged,
    };
  }

  /** Return connected (or in-grace), non-eliminated players. */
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

  /** Players dealt into the round whom a vote should still wait for. */
  private _eligibleVoterIds(): Set<string> {
    const rd = this.roundData;
    const ids = new Set<string>();
    if (!rd) return ids;
    for (const t of rd.voteTargets) {
      if (rd.departed.has(t.id)) continue;
      const p = this.room.state.players.get(t.id);
      if (p && this.isPlayerBlockingWait(p)) ids.add(t.id);
    }
    return ids;
  }

  private _eligibleVoterCount(): number {
    return this._eligibleVoterIds().size;
  }

  /** A vote or a pass is in for this player. */
  private _hasBallot(rd: RoundData, id: string): boolean {
    return rd.votes.has(id) || !!rd.passes?.has(id);
  }

  /** Check whether every player the vote waits on has voted (or passed). */
  private _allVotesIn(): boolean {
    const rd = this.roundData;
    if (!rd) return true;
    for (const id of this._eligibleVoterIds()) {
      if (!this._hasBallot(rd, id)) return false;
    }
    return true;
  }

  private _votesInCount(): number {
    const rd = this.roundData;
    if (!rd) return 0;
    let votesIn = 0;
    for (const id of this._eligibleVoterIds()) {
      if (this._hasBallot(rd, id)) votesIn += 1;
    }
    return votesIn;
  }

  /** Normal players whose round counts for accuracy: they voted, passed, or are still here. */
  private _countedNormalIds(rd: RoundData): string[] {
    return rd.voteTargets
      .map((t) => t.id)
      .filter((id) => !rd.oddPlayerIds.has(id))
      .filter((id) => {
        if (this._hasBallot(rd, id)) return true;
        if (rd.departed.has(id)) return false;
        return this.isPlayerActive(this.room.state.players.get(id));
      });
  }

  /**
   * Normal players who accused someone. The odd ones are judged by them:
   * a pass (or a missing vote) is an abstention, not a player fooled.
   * A leaver's vote is removed on drop, so they drop out of this too.
   */
  private _accusingNormalIds(rd: RoundData): string[] {
    return rd.voteTargets
      .map((t) => t.id)
      .filter((id) => !rd.oddPlayerIds.has(id) && rd.votes.has(id));
  }

  /** Tally per-game accuracy for the normal players (scored rounds only). */
  private _recordAccuracy(rd: RoundData): void {
    if (this.isPracticeRoundNow()) return;
    for (const id of this._countedNormalIds(rd)) {
      const acc = this.accuracy.get(id) ?? { correct: 0, rounds: 0 };
      acc.rounds += 1;
      const target = rd.votes.get(id);
      if (target && rd.oddPlayerIds.has(target)) acc.correct += 1;
      this.accuracy.set(id, acc);
    }
  }

  /** Compute results and per-player scores for the current round. */
  private _computeResults(): RoundResults {
    const rd = this.roundData;
    if (!rd) {
      return {
        oddPlayerIds: [],
        votes: {},
        passes: [],
        scores: {},
        promptPair: PROMPT_PAIRS[0],
        players: [],
        outcomes: {},
        windowsPlayed: 0,
        normalVoterCount: 0,
        accuracy: {},
      };
    }

    const { oddPlayerIds, votes, voteTimestamps, actionsDone, promptPairIndex, passes } = rd;
    const windowsPlayed = Math.max(1, rd.windowsPlayed);
    const accusers = this._accusingNormalIds(rd);
    const normalVoterCount = accusers.length;
    // A missing vote counts as a pass for everyone the vote was still waiting
    // on (a phone that dropped out past the wait tolerance isn't charged).
    const waitedOn = this._eligibleVoterIds();

    // Speed bonus by rank among the correct normal voters (E).
    const correctVoters = accusers
      .filter((id) => {
        const target = votes.get(id);
        return !!target && oddPlayerIds.has(target);
      })
      .sort((a, b) => (voteTimestamps.get(a) ?? Infinity) - (voteTimestamps.get(b) ?? Infinity));
    const speedRank = new Map<string, number>();
    correctVoters.forEach((id, i) => speedRank.set(id, i + 1));

    const outcomes: Record<string, PlayerOutcome> = {};
    const scores: Record<string, number> = {};

    for (const { id } of rd.voteTargets) {
      // A player who left mid-round gets no line (and no points).
      const present = !rd.departed.has(id) && this.room.state.players.has(id);
      const isOdd = oddPlayerIds.has(id);
      const votedFor = votes.get(id) ?? null;
      const passed = passes.has(id);
      const passPoints = passed || (!votedFor && waitedOn.has(id)) ? -PASS_PENALTY : 0;
      const windowsDone = Math.min(windowsPlayed, actionsDone.get(id)?.size ?? 0);
      const actionPoints = windowsDone * ACTION_POINTS;

      let correct = false;
      let votePoints = 0;
      let speedPoints = 0;
      let rank = 0;
      let spottedBy = 0;
      let survivePoints = 0;

      if (isOdd) {
        // F: scale survival by the share of accusing normal players fooled
        // and by the share of windows the odd player actually did their
        // action (C). Nobody accusing anyone (all passed) = nobody spotted
        // them; the windows factor still pays a do-nothing odd one zero.
        spottedBy = accusers.filter((n) => votes.get(n) === id).length;
        const fooledShare = normalVoterCount > 0 ? (normalVoterCount - spottedBy) / normalVoterCount : 1;
        survivePoints = Math.round(ODD_SURVIVE_MAX * fooledShare * (windowsDone / windowsPlayed));
      } else {
        correct = !!votedFor && oddPlayerIds.has(votedFor);
        if (correct) {
          votePoints = CORRECT_VOTE_POINTS;
          rank = speedRank.get(id) ?? 0;
          speedPoints = rank > 0 ? (SPEED_BONUS_BY_RANK[rank - 1] ?? 0) : 0;
        }
      }

      const total = actionPoints + votePoints + speedPoints + survivePoints + passPoints;
      outcomes[id] = {
        role: isOdd ? "odd" : "normal",
        votedFor,
        passed,
        passPoints,
        correct,
        windowsDone,
        actionPoints,
        votePoints,
        speedPoints,
        speedRank: rank,
        spottedBy,
        survivePoints,
        total,
      };
      if (present) scores[id] = total;
    }

    const accuracy: Record<string, { correct: number; rounds: number }> = {};
    for (const [id, acc] of this.accuracy) accuracy[id] = { ...acc };

    return {
      oddPlayerIds: [...oddPlayerIds],
      votes: Object.fromEntries(votes),
      passes: rd.voteTargets.map((t) => t.id).filter((id) => passes.has(id)),
      scores,
      promptPair: { ...PROMPT_PAIRS[promptPairIndex] },
      players: rd.voteTargets,
      outcomes,
      windowsPlayed: rd.windowsPlayed,
      normalVoterCount,
      accuracy,
    };
  }
}
