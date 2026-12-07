/**
 * server/src/games/registry-11-tier-ranking/index.ts
 *
 * "S-Tier Ranking" — category-based tier list voting game.
 *
 * Mechanic
 * ───────
 * 1. One random player is selected to choose a category (30 s window).
 *    If they do not respond in time, the server picks a random suggestion.
 * 2. All players submit one unique entry for the category (30 s window).
 *    Duplicate entries are rejected.
 * 3. All submitted entries are shown. Each player has 90 s to assign every
 *    entry to a tier (S / A / B / C / D). Round ends early when all submit.
 * 4. The server tallies votes per entry (majority wins; ties → higher tier).
 *    Players who predicted the consensus tier earn points weighted by tier.
 *
 * Server messages → clients:
 *   "tr_category_phase"   { chooserId, chooserName, suggestions, durationMs, roundToken }
 *   "tr_category_chosen"  { category }
 *   "tr_entry_phase"      { category, durationMs, roundToken, currentEntryCount, expectedCount }
 *   "tr_entry_ack"        { accepted, reason?, currentEntryCount, entry? }   (submitter only)
 *   "tr_entry_progress"   { currentEntryCount, expectedCount }               (everyone — G11-2)
 *   "tr_ranking_phase"    { items, category, durationMs, roundToken }
 *   "tr_rankings_ack"     { rankings? }                                      (submitter only)
 *   "tr_round_result"     { finalTiers, scores, category, revealStepMs, elapsedMs? }
 *   "round_skipped"       { reason }
 *
 * Client messages ← players (`roundToken` is echoed from the phase payloads):
 *   { action: "tr_set_category", category: string }
 *   { action: "tr_submit_entry", entry: string, roundToken: number }
 *   { action: "tr_submit_rankings", rankings: { item: string; tier: string }[], roundToken: number }
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import {
  selectCategoryChooser,
  pickRandomSuggestion,
  normalizeEntry,
  isDuplicateEntry,
  haveAllExpectedPlayersResponded,
  aggregateVotes,
  getResultsDisplayMs,
  RESULT_REVEAL_STEP_MS,
  orderResultsForReveal,
  scoreRound,
  CATEGORY_SUGGESTIONS,
  CATEGORY_PICK_DURATION_SECS,
  ENTRY_SUBMIT_DURATION_SECS,
  TIER_RANK_DURATION_SECS,
  TIERS,
  MAX_CATEGORY_LENGTH,
  MAX_ENTRY_LENGTH,
  type Tier,
  type ItemResult,
} from "./tierRankingLogic";
import { seededRng, stringSeed } from "../../utils/rng";

// ── Input types ───────────────────────────────────────────────────────────────

/** Raw `game_input` payload — every field is untrusted (GX-01). */
interface TierRankingInput {
  action?: unknown;
  category?: unknown;
  entry?: unknown;
  rankings?: unknown;
  /** M4/S28 / G11-1: server-issued round token echoed back by the phone. */
  roundToken?: unknown;
}

// ── Per-round tracking ────────────────────────────────────────────────────────

interface RoundData {
  /** M4/S28: token the submission inputs must match, so a stale
   * `tr_submit_rankings` from a previous round can't lock a player out of the
   * next round with 0 points. G11-1: issued by the server and sent in every
   * phase payload (the phone used to echo `state.currentRound`, which is 0 in
   * the practice round while the server expected 1 → every entry rejected). */
  roundToken: number;
  /** The effective round number. */
  roundNum: number;
  /**
   * Seed key for this round's RNG draws. The practice round also runs as
   * runRound(1), so it gets its own key — otherwise round 1 repeated the
   * practice round's category chooser.
   */
  seedKey: string;
  /**
   * Players this round waits on. Kept on the round (not a local in runRound)
   * so a reconnect remaps it before the entry and ranking phases copy it.
   */
  playerIds: string[];
  chooserId: string;
  category: string | null;
  /** Accepted unique entries (original casing for display). */
  entries: string[];
  /** Players who have submitted an entry. */
  entryPlayersSubmitted: Set<string>;
  /** G11-4: each player's accepted entry, re-sent on a mid-round resync. */
  entryByPlayer: Map<string, string>;
  /** Per-player tier votes: Map<playerId, Map<item, Tier>> */
  playerVotes: Map<string, Map<string, Tier>>;
  /** Players who have submitted their rankings. */
  rankingsSubmitted: Set<string>;
  results: ItemResult[] | null;
  /** Per-player points for the results screen (also set in the practice round). */
  scores: Map<string, number>;
  /** When the results reveal started (TV resync skips already-revealed items). */
  resultsStartedAt: number;
  /** Set when the round was skipped, so a resync shows the same notice. */
  skipReason: string;
}

/** Upper bound on `rankings` entries processed per submission (untrusted input). */
const MAX_RANKINGS_PER_SUBMISSION = 64;

// ── Game class ────────────────────────────────────────────────────────────────

export default class TierRankingGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 10;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  /** Mirror GameMeta bounds (2/16) so GammaRoom's S17 lobby gating enforces them. */
  static override minPlayers = 2;
  static override maxPlayers = 16;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  private round: RoundData | null = null;

  /** Current sub-phase — drives sendRoundStateSync re-sends on reconnect (M21). */
  private phase: "category" | "entry" | "ranking" | "results" | "skipped" | "idle" = "idle";

  /** G11-1: monotonically increasing token, one per runRound (practice included). */
  private roundSeq = 0;
  /** Absolute server timestamp (ms) when the current phase's window closes. */
  private phaseEndsAt = 0;

  /** Resolves when the category chooser submits (or timeout fires). */
  private categoryResolve: ((category: string) => void) | null = null;

  /** Resolves when entry submission phase ends. */
  private entryPhaseResolve: (() => void) | null = null;

  /** Resolves when all players have submitted rankings (or timeout fires). */
  private rankingResolve: (() => void) | null = null;

  private expectedEntryPlayerIds: string[] = [];
  private expectedRankingPlayerIds: string[] = [];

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
    // GX-03/GX-05: reset every per-round field synchronously, before the first
    // await, so a resync during this round never replays the previous round
    // (or the practice round) and practice points can't leak into round 1.
    this.round = null;
    this.phase = "idle";
    this.phaseEndsAt = 0;
    this.pendingScores.clear();
    this.expectedEntryPlayerIds = [];
    this.expectedRankingPlayerIds = [];
    this.categoryResolve = null;
    this.entryPhaseResolve = null;
    this.rankingResolve = null;
    this._clearExtraTimers();

    const roundToken = ++this.roundSeq;
    const players = this._activePlayers();
    const playerIds = players.map((p) => p.id);

    // ── 1. Select category chooser ─────────────────────────────────────────
    const seedKey = this.isPracticeRoundNow() ? "practice" : String(roundNum);
    const chooserRng = seededRng(stringSeed(`${this.room.state.roomCode}:${seedKey}:chooser`));
    const chooserId = playerIds.length > 0 ? selectCategoryChooser(playerIds, chooserRng) : "";
    const chooserName = this.room.state.players.get(chooserId)?.name ?? "Unknown";

    const rd: RoundData = {
      roundToken,
      roundNum,
      seedKey,
      playerIds: [...playerIds],
      chooserId,
      category: null,
      entries: [],
      entryPlayersSubmitted: new Set(),
      entryByPlayer: new Map(),
      playerVotes: new Map(),
      rankingsSubmitted: new Set(),
      results: null,
      scores: new Map(),
      resultsStartedAt: 0,
      skipReason: "",
    };
    this.round = rd;

    if (players.length < 2) {
      this._skipRound(rd, "Not enough connected players (need 2+)");
      return;
    }

    // Notify all players of the category-pick phase
    this.phase = "category";
    this.phaseEndsAt = Date.now() + CATEGORY_PICK_DURATION_SECS * 1000;
    this.broadcast("tr_category_phase", {
      chooserId,
      chooserName,
      suggestions: CATEGORY_SUGGESTIONS,
      durationMs: CATEGORY_PICK_DURATION_SECS * 1000,
      roundToken,
    });

    // ── 2. Wait for category choice (or timeout) ───────────────────────────
    const category = await this._waitForCategory(seedKey);
    if (this.isCancelled() || this.round !== rd) return;
    rd.category = category;

    this.broadcast("tr_category_chosen", { category });

    // ── 3. Entry submission phase ──────────────────────────────────────────
    this.phase = "entry";
    this.phaseEndsAt = Date.now() + ENTRY_SUBMIT_DURATION_SECS * 1000;
    this.expectedEntryPlayerIds = [...rd.playerIds];
    this.broadcast("tr_entry_phase", {
      category,
      durationMs: ENTRY_SUBMIT_DURATION_SECS * 1000,
      roundToken,
      currentEntryCount: 0,
      expectedCount: this.expectedEntryPlayerIds.length,
    });

    await this._waitForEntries(rd.playerIds);
    if (this.isCancelled() || this.round !== rd) return;

    const entries = rd.entries;

    if (entries.length < 1) {
      this._skipRound(rd, "No entries were submitted");
      return;
    }

    // ── 4. Tier ranking phase ──────────────────────────────────────────────
    this.phase = "ranking";
    this.phaseEndsAt = Date.now() + TIER_RANK_DURATION_SECS * 1000;
    this.expectedRankingPlayerIds = [...rd.playerIds];
    this.broadcast("tr_ranking_phase", {
      items: entries,
      category,
      durationMs: TIER_RANK_DURATION_SECS * 1000,
      roundToken,
    });

    this.room.state.roundDurationSecs = TIER_RANK_DURATION_SECS;

    await this._waitForRankings(rd.playerIds);
    if (this.isCancelled() || this.round !== rd) return;

    // ── 5. Aggregate results ───────────────────────────────────────────────
    const results = aggregateVotes(rd.playerVotes, entries);
    rd.results = results;

    const scores = scoreRound(rd.playerVotes, results);
    rd.scores = scores;

    // Store for scoreRound(). GX-05: the practice round is never scored, so
    // nothing is staged that could be applied to round 1.
    this.pendingScores.clear();
    if (!this.isPracticeRoundNow()) {
      for (const [id, pts] of scores.entries()) {
        this.pendingScores.set(id, pts);
      }
    }

    this.phase = "results";
    rd.resultsStartedAt = Date.now();
    this.phaseEndsAt = rd.resultsStartedAt + getResultsDisplayMs(results.length);
    this.broadcast("tr_round_result", this._resultPayload(rd));

    await this.delay(getResultsDisplayMs(results.length));
  }

  private _skipRound(rd: RoundData, reason: string): void {
    rd.skipReason = reason;
    this.phase = "skipped";
    this.phaseEndsAt = 0;
    this.broadcast("round_skipped", { reason });
  }

  private _resultPayload(rd: RoundData, elapsedMs = 0) {
    return {
      finalTiers: orderResultsForReveal(rd.results ?? []).map((r) => ({
        item: r.item,
        tier: r.tier,
        voteCounts: r.voteCounts,
      })),
      scores: Object.fromEntries(rd.scores),
      category: rd.category,
      revealStepMs: RESULT_REVEAL_STEP_MS,
      elapsedMs,
    };
  }

  // Counts submitters, not entries: a player who drops keeps their entry in
  // the pool to rank but leaves the expected count, and counting entries
  // could then show "3 / 2".
  private _entryProgressPayload(rd: RoundData) {
    return {
      currentEntryCount: rd.entryPlayersSubmitted.size,
      expectedCount: this.expectedEntryPlayerIds.length,
    };
  }

  private _clearExtraTimers(): void {
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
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
    const input = data as TierRankingInput;
    if (typeof input.action !== "string") return;

    switch (input.action) {
      case "tr_set_category":
        this._handleSetCategory(client, input.category);
        break;
      case "tr_submit_entry":
        this._handleSubmitEntry(client, input.entry, input.roundToken);
        break;
      case "tr_submit_rankings":
        this._handleSubmitRankings(client, input.rankings, input.roundToken);
        break;
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearExtraTimers();
    this.round = null;
    this.categoryResolve = null;
    this.entryPhaseResolve = null;
    this.rankingResolve = null;
    this.expectedEntryPlayerIds = [];
    this.expectedRankingPlayerIds = [];
    this.pendingScores.clear();
    this.phase = "idle";
    this.phaseEndsAt = 0;
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    // Migrate sessionId-keyed round state so a page refresh mid-round keeps the
    // player's pending score and submitted entry/votes (S27/S52). Without this,
    // pendingScores was keyed by the old id → scoreRound's players.get(oldId)
    // returned undefined and a player who refreshed during results got 0
    // despite correct predictions. The chooser id is also remapped so the
    // category phase doesn't reject the chooser's own submission.
    const remapSet = (set: Set<string>) => {
      if (set.delete(oldId)) set.add(newId);
    };
    const remapMap = <V>(map: Map<string, V>) => {
      if (!map.has(oldId)) return;
      const value = map.get(oldId)!;
      map.delete(oldId);
      map.set(newId, value);
    };
    if (this.round) {
      if (this.round.chooserId === oldId) this.round.chooserId = newId;
      const i = this.round.playerIds.indexOf(oldId);
      if (i >= 0) this.round.playerIds[i] = newId;
      remapSet(this.round.entryPlayersSubmitted);
      remapSet(this.round.rankingsSubmitted);
      remapMap(this.round.entryByPlayer);
      remapMap(this.round.playerVotes);
      remapMap(this.round.scores);
    }
    for (let i = 0; i < this.expectedEntryPlayerIds.length; i++) {
      if (this.expectedEntryPlayerIds[i] === oldId) this.expectedEntryPlayerIds[i] = newId;
    }
    for (let i = 0; i < this.expectedRankingPlayerIds.length; i++) {
      if (this.expectedRankingPlayerIds[i] === oldId) this.expectedRankingPlayerIds[i] = newId;
    }
    if (this.pendingScores.has(oldId)) {
      const score = this.pendingScores.get(oldId) ?? 0;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, (this.pendingScores.get(newId) ?? 0) + score);
    }
  }

  /**
   * M21 (theme #1): a page refresh mid-round missed the one-shot phase
   * broadcasts. Re-send the current phase's message with the true remaining
   * window so the reconnecting phone/TV resumes on the right screen with an
   * accurate countdown (clients start their timer at receipt time, so passing
   * `durationMs = remaining` is correct).
   */
  override sendRoundStateSync(client: Client): void {
    const rd = this.round;
    if (!rd) return;

    const remainingMs = Math.max(0, this.phaseEndsAt - Date.now());
    const chooserName = this.room.state.players.get(rd.chooserId)?.name ?? "Unknown";
    // GX-02: displays get the same shared snapshot; the per-player extras
    // below (own entry / own rankings) only apply to phones.
    const isPlayer = !this.isViewScreenClient(client) && this.room.state.players.has(client.sessionId);
    const sendOwnRankings = () => {
      if (!isPlayer || !rd.rankingsSubmitted.has(client.sessionId)) return;
      client.send("tr_rankings_ack", { rankings: this._rankingsFor(rd, client.sessionId) });
    };

    switch (this.phase) {
      case "category":
        client.send("tr_category_phase", {
          chooserId: rd.chooserId,
          chooserName,
          suggestions: CATEGORY_SUGGESTIONS,
          durationMs: remainingMs,
          roundToken: rd.roundToken,
        });
        break;
      case "entry":
        client.send("tr_category_chosen", { category: rd.category });
        client.send("tr_entry_phase", {
          category: rd.category,
          durationMs: remainingMs,
          roundToken: rd.roundToken,
          ...this._entryProgressPayload(rd),
        });
        // If this player already submitted, re-sync their accepted state so the
        // UI doesn't show a fresh (editable) input they can no longer use.
        // G11-4: include the accepted entry so the phone doesn't show "".
        if (isPlayer && rd.entryPlayersSubmitted.has(client.sessionId)) {
          client.send("tr_entry_ack", {
            accepted: true,
            currentEntryCount: rd.entryPlayersSubmitted.size,
            entry: rd.entryByPlayer.get(client.sessionId) ?? "",
          });
        }
        break;
      case "ranking":
        client.send("tr_category_chosen", { category: rd.category });
        client.send("tr_ranking_phase", {
          items: rd.entries,
          category: rd.category,
          durationMs: remainingMs,
          roundToken: rd.roundToken,
        });
        // G11-4: a phone that already submitted goes straight back to the
        // "Rankings submitted" screen instead of an editable (dead) form.
        sendOwnRankings();
        break;
      case "results":
        // Own rankings first so the phone can mark its ✓/✕ per item.
        sendOwnRankings();
        client.send(
          "tr_round_result",
          this._resultPayload(rd, Math.max(0, Date.now() - rd.resultsStartedAt)),
        );
        break;
      case "skipped":
        client.send("round_skipped", { reason: rd.skipReason });
        break;
      default:
        break;
    }
  }

  private _rankingsFor(rd: RoundData, sessionId: string): { item: string; tier: Tier }[] {
    const votes = rd.playerVotes.get(sessionId);
    if (!votes) return [];
    return [...votes.entries()].map(([item, tier]) => ({ item, tier }));
  }

  /**
   * Drop cleanup: don't let a permanently-disconnected player stall a phase or
   * skew aggregation.
   */
  override onPlayerDropped(sessionId: string): void {
    // If the chooser drops mid-category-pick, resolve immediately with a seeded
    // fallback instead of making everyone wait out the full timeout.
    if (this.round?.chooserId === sessionId && this.categoryResolve) {
      const suggestionRng = seededRng(stringSeed(`${this.room.state.roomCode}:${this.round.seedKey}:suggestion`));
      this.categoryResolve(pickRandomSuggestion(suggestionRng));
    }
    const entryCountBefore = this.expectedEntryPlayerIds.length;

    // Trim expected-responder lists so `.every()` completion checks no longer
    // wait on a player who will never respond.
    const removeId = (arr: string[]) => {
      const i = arr.indexOf(sessionId);
      if (i >= 0) arr.splice(i, 1);
    };
    removeId(this.expectedEntryPlayerIds);
    removeId(this.expectedRankingPlayerIds);
    if (this.round) removeId(this.round.playerIds);

    // Their partial votes shouldn't count once they're gone.
    if (this.round) {
      this.round.playerVotes.delete(sessionId);
      this.round.rankingsSubmitted.delete(sessionId);
      this.round.entryPlayersSubmitted.delete(sessionId);
      if (this.phase === "entry" && this.expectedEntryPlayerIds.length !== entryCountBefore) {
        this.broadcast("tr_entry_progress", this._entryProgressPayload(this.round));
      }
      this._checkEntryPhaseComplete(this.expectedEntryPlayerIds);
      this._checkRankingPhaseComplete(this.expectedRankingPlayerIds);
    }
  }

  // ── Phase wait helpers ────────────────────────────────────────────────────

  /**
   * Phase-wait helper. The returned `finish` both resolves the promise and
   * cancels its own timeout. Previously an early-resolved phase left its
   * timeout armed; when it fired during a LATER round's same phase it nulled
   * that round's resolver, so every entry/ranking/category of the new round
   * was silently ignored until its own timeout.
   */
  private _armPhaseTimeout<T>(
    resolve: (value: T) => void,
    ms: number,
    onTimeout: (finish: (value: T) => void) => void,
    clearSlot: (finish: (value: T) => void) => void,
  ): (value: T) => void {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const finish = (value: T) => {
      if (done) return;
      done = true;
      if (timeout) {
        clearTimeout(timeout);
        const i = this._extraTimers.indexOf(timeout);
        if (i !== -1) this._extraTimers.splice(i, 1);
      }
      clearSlot(finish);
      resolve(value);
    };
    timeout = setTimeout(() => onTimeout(finish), ms);
    this._extraTimers.push(timeout);
    return finish;
  }

  private _waitForCategory(seedKey: string): Promise<string> {
    return new Promise<string>((resolve) => {
      const finish = this._armPhaseTimeout<string>(
        resolve,
        CATEGORY_PICK_DURATION_SECS * 1000,
        (done) => {
          const suggestionRng = seededRng(stringSeed(`${this.room.state.roomCode}:${seedKey}:suggestion`));
          done(pickRandomSuggestion(suggestionRng));
        },
        (done) => {
          if (this.categoryResolve === done) this.categoryResolve = null;
        },
      );
      this.categoryResolve = finish;
    });
  }

  private _waitForEntries(playerIds: string[]): Promise<void> {
    return new Promise<void>((resolve) => {
      this.expectedEntryPlayerIds = [...playerIds];
      const finish = this._armPhaseTimeout<void>(
        resolve,
        ENTRY_SUBMIT_DURATION_SECS * 1000,
        (done) => done(),
        (done) => {
          if (this.entryPhaseResolve === done) this.entryPhaseResolve = null;
        },
      );
      this.entryPhaseResolve = finish;

      // Also check immediately in case all players already submitted
      // (unlikely at this point, but safe to check)
      this._checkEntryPhaseComplete(this.expectedEntryPlayerIds);
    });
  }

  private _checkEntryPhaseComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.entryPhaseResolve) return;

    if (haveAllExpectedPlayersResponded(playerIds, rd.entryPlayersSubmitted)) {
      this.entryPhaseResolve();
    }
  }

  private _waitForRankings(playerIds: string[]): Promise<void> {
    return new Promise<void>((resolve) => {
      this.expectedRankingPlayerIds = [...playerIds];
      const finish = this._armPhaseTimeout<void>(
        resolve,
        TIER_RANK_DURATION_SECS * 1000,
        (done) => done(),
        (done) => {
          if (this.rankingResolve === done) this.rankingResolve = null;
        },
      );
      this.rankingResolve = finish;

      // Check immediately in case all players have already submitted
      this._checkRankingPhaseComplete(this.expectedRankingPlayerIds);
    });
  }

  private _checkRankingPhaseComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.rankingResolve) return;

    if (haveAllExpectedPlayersResponded(playerIds, rd.rankingsSubmitted)) {
      this.rankingResolve();
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleSetCategory(client: Client, category: unknown): void {
    const rd = this.round;
    if (!rd || !this.categoryResolve) return;
    if (client.sessionId !== rd.chooserId) return;
    if (typeof category !== "string") return;

    const normalized = category.trim();
    if (normalized.length === 0) return;
    // S26: hard server-side cap. A raw-WS client can bypass the UI maxlength.
    if (normalized.length > MAX_CATEGORY_LENGTH) {
      this.send(client.sessionId, "tr_entry_ack", {
        accepted: false,
        reason: `Category is too long (max ${MAX_CATEGORY_LENGTH} characters).`,
      });
      return;
    }

    this.categoryResolve(normalized);
  }

  private _handleSubmitEntry(client: Client, entry: unknown, roundToken: unknown): void {
    const rd = this.round;
    if (!rd || !this.entryPhaseResolve) return;

    // M4/S28: reject a submission for a stale/different round.
    if (roundToken !== rd.roundToken) return;
    if (typeof entry !== "string") return;

    if (rd.entryPlayersSubmitted.has(client.sessionId)) {
      this.send(client.sessionId, "tr_entry_ack", {
        accepted: false,
        reason: "You already submitted an entry for this round.",
        currentEntryCount: rd.entryPlayersSubmitted.size,
      });
      return;
    }

    const normalized = normalizeEntry(entry);
    if (!normalized) {
      this.send(client.sessionId, "tr_entry_ack", {
        accepted: false,
        reason: "Entry cannot be empty.",
        currentEntryCount: rd.entryPlayersSubmitted.size,
      });
      return;
    }

    // S26: hard server-side cap on entry length (client maxlength=60 can be
    // bypassed via raw WS; oversized strings get replicated to all players).
    if (entry.length > MAX_ENTRY_LENGTH) {
      this.send(client.sessionId, "tr_entry_ack", {
        accepted: false,
        reason: `Entry is too long (max ${MAX_ENTRY_LENGTH} characters).`,
        currentEntryCount: rd.entryPlayersSubmitted.size,
      });
      return;
    }

    if (isDuplicateEntry(normalized, rd.entries)) {
      this.send(client.sessionId, "tr_entry_ack", {
        accepted: false,
        reason: "That entry has already been submitted. Try something else!",
        currentEntryCount: rd.entryPlayersSubmitted.size,
      });
      return;
    }

    // Accept the entry (store original casing for display)
    const accepted = entry.trim();
    rd.entries.push(accepted);
    rd.entryPlayersSubmitted.add(client.sessionId);
    rd.entryByPlayer.set(client.sessionId, accepted);

    this.send(client.sessionId, "tr_entry_ack", {
      accepted: true,
      currentEntryCount: rd.entryPlayersSubmitted.size,
      entry: accepted,
    });
    // G11-2: the ack only reaches the submitter, so the TV's "N / M entries"
    // counter never moved. Everyone gets the progress count.
    this.broadcast("tr_entry_progress", this._entryProgressPayload(rd));

    // Check if all connected players have submitted
    this._checkEntryPhaseComplete(this.expectedEntryPlayerIds);
  }

  private _handleSubmitRankings(client: Client, rankings: unknown, roundToken: unknown): void {
    const rd = this.round;
    if (!rd || !this.rankingResolve) return;
    if (!Array.isArray(rankings)) return;
    // M4/S28: reject a submission for a stale/different round.
    if (roundToken !== rd.roundToken) return;

    // Already submitted — re-ack (with the stored votes) so a phone that lost
    // its ack still lands on the "submitted" screen.
    if (rd.rankingsSubmitted.has(client.sessionId)) {
      this.send(client.sessionId, "tr_rankings_ack", { rankings: this._rankingsFor(rd, client.sessionId) });
      return;
    }

    const votes = new Map<string, Tier>();
    for (const ranking of rankings.slice(0, MAX_RANKINGS_PER_SUBMISSION)) {
      if (!ranking || typeof ranking !== "object") continue;
      const { item, tier } = ranking as { item?: unknown; tier?: unknown };
      if (typeof item !== "string" || typeof tier !== "string") continue;
      if ((TIERS as readonly string[]).includes(tier) && rd.entries.includes(item)) {
        votes.set(item, tier as Tier);
      }
    }

    rd.playerVotes.set(client.sessionId, votes);
    rd.rankingsSubmitted.add(client.sessionId);

    this.send(client.sessionId, "tr_rankings_ack", { rankings: this._rankingsFor(rd, client.sessionId) });

    // Check if all connected players have submitted
    this._checkRankingPhaseComplete(this.expectedRankingPlayerIds);
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }
}
