/**
 * server/src/games/registry-11-tier-ranking/index.ts
 *
 * "S-Tier Ranking" — category-based tier list voting game.
 *
 * Mechanic
 * ───────
 * 1. A chooser picks a category (30 s window). Choosers are dealt like a
 *    seeded shuffle — everyone chooses once before anyone chooses twice — and
 *    the 8 suggestions leave out categories this game has already played. If
 *    the chooser runs out of time, the server picks one of those suggestions.
 * 2. All players submit one unique entry for the category (30 s window).
 *    Duplicate entries are rejected. Fewer than 2 entries skips the round.
 * 3. All submitted entries are shown. Each player tiers every entry
 *    (S / A / B / C / D) before the ranking clock (the lobby time limit,
 *    90 s by default) runs out. Phones send a draft as the player works, so
 *    picks placed before 0 s count even without pressing Submit. The phase
 *    ends early once everyone has submitted.
 * 4. Each entry's consensus is every tier tied for the most votes, if that's
 *    at least 2 votes (`consensusTiers`). A pick in the consensus scores
 *    TIER_POINTS[pick]. The reveal runs on a schedule the server sends, so
 *    the TV and phones step through the same item together.
 *
 * Server messages → clients:
 *   "tr_category_phase"    { chooserId, chooserName, suggestions, durationMs, roundToken }
 *   "tr_category_rejected" { reason }                                         (chooser only)
 *   "tr_category_chosen"   { category, chooserId, auto }
 *   "tr_entry_phase"       { category, durationMs, roundToken, ...entry progress }
 *   "tr_entry_ack"         { accepted, reason?, currentEntryCount, entry? }    (submitter only)
 *   "tr_entry_progress"    { currentEntryCount, expectedCount, submittedIds, expectedIds }
 *   "tr_ranking_phase"     { items, category, durationMs, roundToken, draft? } (draft: resync only)
 *   "tr_ranking_progress"  { submittedIds, expectedIds }
 *   "tr_rankings_ack"      { rankings }                                        (submitter only)
 *   "tr_round_result"      see `_resultPayload`
 *   "round_skipped"        { reason }
 *
 * Client messages ← players (`roundToken` is echoed from the phase payloads):
 *   { action: "tr_set_category", category: string }
 *   { action: "tr_submit_entry", entry: string, roundToken: number }
 *   { action: "tr_ranking_draft", rankings: { item, tier }[], roundToken: number }
 *   { action: "tr_submit_rankings", rankings: { item, tier }[], roundToken: number }
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import {
  nextCategoryChooser,
  roundSuggestions,
  pickRandomSuggestion,
  normalizeCategory,
  normalizeEntry,
  isDuplicateEntry,
  isTier,
  haveAllExpectedPlayersResponded,
  aggregateVotes,
  buildRevealSchedule,
  orderResultsForReveal,
  scoreRound,
  rankingDurationSecs,
  CATEGORY_PICK_DURATION_SECS,
  ENTRY_SUBMIT_DURATION_SECS,
  TIER_RANK_DURATION_SECS,
  MIN_ENTRIES,
  MAX_CATEGORY_LENGTH,
  MAX_ENTRY_LENGTH,
  type Tier,
  type ItemResult,
  type RevealSchedule,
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
  /** The suggestions the chooser was shown (the auto-pick draws from these). */
  suggestions: string[];
  category: string | null;
  /** True when the server picked the category because the chooser didn't. */
  categoryAuto: boolean;
  /** Accepted unique entries (original casing for display). */
  entries: string[];
  /** Players who have submitted an entry. */
  entryPlayersSubmitted: Set<string>;
  /** G11-4: each player's accepted entry, re-sent on a mid-round resync. */
  entryByPlayer: Map<string, string>;
  /** Counted tier votes: Map<playerId, Map<item, Tier>> (submissions, then drafts at 0 s). */
  playerVotes: Map<string, Map<string, Tier>>;
  /** P2: each player's latest unsubmitted picks, used if the clock runs out. */
  drafts: Map<string, Map<string, Tier>>;
  /** Players who have submitted their rankings. */
  rankingsSubmitted: Set<string>;
  /** The ranking window for this round (ms). */
  rankingDurationMs: number;
  /** True when everyone submitted before the clock ran out. */
  rankingEndedEarly: boolean;
  /** Results in reveal order. */
  results: ItemResult[] | null;
  schedule: RevealSchedule | null;
  /** Per-player points for the results screen (also set in the practice round). */
  scores: Map<string, number>;
  /** When the results reveal started (resync resumes the reveal clock). */
  resultsStartedAt: number;
  /** Set when the round was skipped, so a resync shows the same notice. */
  skipReason: string;
}

/** Upper bound on `rankings` entries processed per submission (untrusted input). */
const MAX_RANKINGS_PER_SUBMISSION = 64;

/**
 * While a phase is open, how often it re-checks who it is still waiting for.
 * Nothing fires when a silent player crosses the 15 s wait tolerance, so
 * without this the phase waited for the 30 s drop or its own timer.
 */
const WAIT_RECHECK_MS = 1_000;

// ── Game class ────────────────────────────────────────────────────────────────

export default class TierRankingGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 10;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  /** P10: the lobby's time limit is the ranking window (default 90 s). */
  static override defaultTimeLimitSecs = TIER_RANK_DURATION_SECS;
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

  /** P7: who has chosen a category in the current chooser cycle (whole game). */
  private choseThisCycle = new Set<string>();
  /** P7: normalized categories this game has played (never suggested or auto-picked again). */
  private usedCategories = new Set<string>();

  /** Resolves when the category chooser submits (or timeout fires). */
  private categoryResolve: ((category: string) => void) | null = null;

  /** Resolves when entry submission phase ends. */
  private entryPhaseResolve: (() => void) | null = null;

  /** Resolves when the ranking phase ends: `true` when everyone submitted early. */
  private rankingResolve: ((endedEarly: boolean) => void) | null = null;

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
    const seedKey = this.roundSeedKey(roundNum);

    const rd: RoundData = {
      roundToken,
      roundNum,
      seedKey,
      playerIds: [...playerIds],
      chooserId: "",
      suggestions: [],
      category: null,
      categoryAuto: false,
      entries: [],
      entryPlayersSubmitted: new Set(),
      entryByPlayer: new Map(),
      playerVotes: new Map(),
      drafts: new Map(),
      rankingsSubmitted: new Set(),
      rankingDurationMs: rankingDurationSecs(this.room.state.gameConfig?.timeLimitSecs) * 1000,
      rankingEndedEarly: false,
      results: null,
      schedule: null,
      scores: new Map(),
      resultsStartedAt: 0,
      skipReason: "",
    };
    this.round = rd;

    if (players.length < 2) {
      this._skipRound(rd, "Not enough connected players (need 2+)");
      return;
    }

    // ── 1. Category chooser + suggestions (P7) ─────────────────────────────
    const chooserRng = seededRng(stringSeed(`${this.seedPrefix}:${seedKey}:chooser`));
    const { chooserId, newCycle } = nextCategoryChooser(playerIds, this.choseThisCycle, chooserRng);
    if (newCycle) this.choseThisCycle.clear();
    this.choseThisCycle.add(chooserId);
    rd.chooserId = chooserId;
    rd.suggestions = roundSuggestions(
      this.usedCategories,
      seededRng(stringSeed(`${this.seedPrefix}:${seedKey}:suggestions`)),
    );

    this.phase = "category";
    const categoryDurationMs = this.scaleTimerMs(CATEGORY_PICK_DURATION_SECS * 1000);
    this.phaseEndsAt = Date.now() + categoryDurationMs;
    this.broadcast("tr_category_phase", this._categoryPhasePayload(rd, categoryDurationMs));

    // ── 2. Wait for category choice (or timeout) ───────────────────────────
    const category = await this._waitForCategory(rd, categoryDurationMs);
    if (this.isCancelled() || this.round !== rd) return;
    rd.category = category;
    this.usedCategories.add(normalizeCategory(category));

    this.broadcast("tr_category_chosen", this._categoryChosenPayload(rd));

    // ── 3. Entry submission phase ──────────────────────────────────────────
    this.phase = "entry";
    const entryDurationMs = this.scaleTimerMs(ENTRY_SUBMIT_DURATION_SECS * 1000);
    this.phaseEndsAt = Date.now() + entryDurationMs;
    this.expectedEntryPlayerIds = [...rd.playerIds];
    this.broadcast("tr_entry_phase", {
      category,
      durationMs: entryDurationMs,
      roundToken,
      ...this._entryProgressPayload(rd),
    });

    await this._waitForEntries(rd.playerIds, entryDurationMs);
    if (this.isCancelled() || this.round !== rd) return;

    const entries = rd.entries;

    // P6: nothing to compare with fewer than 2 entries (design doc).
    if (entries.length < MIN_ENTRIES) {
      this._skipRound(
        rd,
        entries.length === 0
          ? "No entries were submitted"
          : "Only one entry came in. Ranking needs at least 2.",
      );
      return;
    }

    // ── 4. Tier ranking phase ──────────────────────────────────────────────
    rd.rankingDurationMs = this.scaleTimerMs(
      rankingDurationSecs(this.room.state.gameConfig?.timeLimitSecs, entries.length) * 1000,
    );
    this.phase = "ranking";
    this.phaseEndsAt = Date.now() + rd.rankingDurationMs;
    this.expectedRankingPlayerIds = [...rd.playerIds];
    this.broadcast("tr_ranking_phase", {
      items: entries,
      category,
      durationMs: rd.rankingDurationMs,
      roundToken,
    });
    this.broadcast("tr_ranking_progress", this._rankingProgressPayload(rd));

    this.room.state.roundDurationSecs = Math.round(rd.rankingDurationMs / 1000);

    rd.rankingEndedEarly = await this._waitForRankings(rd.playerIds, rd.rankingDurationMs);
    if (this.isCancelled() || this.round !== rd) return;

    // ── 5. Aggregate results ───────────────────────────────────────────────
    // P2: a player who ran out of time still counts with every item they
    // placed (their latest draft). Unplaced items simply don't count.
    for (const [id, draft] of rd.drafts) {
      if (!rd.playerVotes.has(id) && draft.size > 0) rd.playerVotes.set(id, draft);
    }
    rd.drafts.clear();

    const results = orderResultsForReveal(aggregateVotes(rd.playerVotes, entries));
    rd.results = results;
    rd.schedule = buildRevealSchedule(results);

    const scores = scoreRound(rd.playerVotes, results);
    for (const id of rd.playerIds) if (!scores.has(id)) scores.set(id, 0);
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
    this.phaseEndsAt = rd.resultsStartedAt + rd.schedule.displayMs;
    this.broadcast("tr_round_result", this._resultPayload(rd));

    await this.delay(rd.schedule.displayMs);
  }

  private _skipRound(rd: RoundData, reason: string): void {
    rd.skipReason = reason;
    this.phase = "skipped";
    this.phaseEndsAt = 0;
    this.broadcast("round_skipped", { reason });
  }

  private _categoryPhasePayload(rd: RoundData, durationMs: number) {
    return {
      chooserId: rd.chooserId,
      chooserName: this.room.state.players.get(rd.chooserId)?.name ?? "Unknown",
      suggestions: rd.suggestions,
      durationMs,
      roundToken: rd.roundToken,
    };
  }

  private _categoryChosenPayload(rd: RoundData) {
    return { category: rd.category, chooserId: rd.chooserId, auto: rd.categoryAuto };
  }

  /**
   * The results: items in reveal order with their consensus and every
   * player's counted pick, the round scores, how many items each player's
   * counted ballot placed (and who pressed Submit), and the reveal clock.
   */
  private _resultPayload(rd: RoundData, elapsedMs = 0) {
    const results = rd.results ?? [];
    const ranked: Record<string, number> = {};
    for (const id of new Set([...rd.playerIds, ...rd.playerVotes.keys()])) {
      ranked[id] = rd.playerVotes.get(id)?.size ?? 0;
    }
    const schedule = rd.schedule ?? buildRevealSchedule(results);
    return {
      category: rd.category,
      finalTiers: results.map((r) => ({
        item: r.item,
        tiers: r.tiers,
        tier: r.tier,
        voteCounts: r.voteCounts,
        picks: r.picks,
      })),
      scores: Object.fromEntries(rd.scores),
      itemCount: results.length,
      ranked,
      finishedIds: [...rd.rankingsSubmitted],
      endedEarly: rd.rankingEndedEarly,
      // Players still in the room who never ranked (the round stopped waiting
      // for a quiet phone): the reveal mustn't say "Everyone's in!".
      missingCount: rd.playerIds.filter(
        (id) => this.room.state.players.has(id) && !rd.rankingsSubmitted.has(id),
      ).length,
      practice: this.isPracticeRoundNow(),
      revealAtMs: schedule.revealAtMs,
      revealEndMs: schedule.revealEndMs,
      displayMs: schedule.displayMs,
      elapsedMs,
    };
  }

  // Counts submitters, not entries: a player who drops keeps their entry in
  // the pool to rank but leaves the expected count, and counting entries
  // could then show "3 / 2".
  private _entryProgressPayload(rd: RoundData) {
    const expectedIds = [...this.expectedEntryPlayerIds];
    return {
      currentEntryCount: rd.entryPlayersSubmitted.size,
      expectedCount: expectedIds.length,
      submittedIds: [...rd.entryPlayersSubmitted],
      expectedIds,
    };
  }

  /** P5: who has submitted their rankings (TV ticks, phone "5 / 7 done"). */
  private _rankingProgressPayload(rd: RoundData) {
    const expectedIds = [...this.expectedRankingPlayerIds];
    return {
      submittedIds: [...rd.rankingsSubmitted].filter((id) => expectedIds.includes(id)),
      expectedIds,
    };
  }

  private _clearExtraTimers(): void {
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
  }

  protected override scoreRound(_round: number): void {
    // RES-02: by the id the round knew them by, so a player who submitted and
    // then dropped (or dropped and came back) still gets their points.
    for (const [playerId, points] of this.pendingScores.entries()) {
      this.awardPoints(playerId, points);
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
      case "tr_ranking_draft":
        this._handleRankingDraft(client, input.rankings, input.roundToken);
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
    this.choseThisCycle.clear();
    this.usedCategories.clear();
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
    remapSet(this.choseThisCycle);
    if (this.round) {
      if (this.round.chooserId === oldId) this.round.chooserId = newId;
      const i = this.round.playerIds.indexOf(oldId);
      if (i >= 0) this.round.playerIds[i] = newId;
      remapSet(this.round.entryPlayersSubmitted);
      remapSet(this.round.rankingsSubmitted);
      remapMap(this.round.entryByPlayer);
      remapMap(this.round.playerVotes);
      remapMap(this.round.drafts);
      remapMap(this.round.scores);
      // Results already sent keep the old id in `picks`; remap for resyncs.
      for (const r of this.round.results ?? []) {
        if (Object.prototype.hasOwnProperty.call(r.picks, oldId)) {
          r.picks[newId] = r.picks[oldId];
          delete r.picks[oldId];
        }
      }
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
    // GX-02: displays get the same shared snapshot; the per-player extras
    // below (own entry / own rankings / draft) only apply to phones.
    const isPlayer = !this.isViewScreenClient(client) && this.room.state.players.has(client.sessionId);

    switch (this.phase) {
      case "category":
        client.send("tr_category_phase", this._categoryPhasePayload(rd, remainingMs));
        break;
      case "entry":
        client.send("tr_category_chosen", this._categoryChosenPayload(rd));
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
      case "ranking": {
        client.send("tr_category_chosen", this._categoryChosenPayload(rd));
        const draft = isPlayer ? rd.drafts.get(client.sessionId) : undefined;
        client.send("tr_ranking_phase", {
          items: rd.entries,
          category: rd.category,
          durationMs: remainingMs,
          roundToken: rd.roundToken,
          // P2: a refresh mid-ranking gets back the picks it had placed.
          ...(draft ? { draft: [...draft.entries()].map(([item, tier]) => ({ item, tier })) } : {}),
        });
        client.send("tr_ranking_progress", this._rankingProgressPayload(rd));
        // G11-4: a phone that already submitted goes straight back to the
        // "Rankings submitted" screen instead of an editable (dead) form.
        if (isPlayer && rd.rankingsSubmitted.has(client.sessionId)) {
          client.send("tr_rankings_ack", { rankings: this._rankingsFor(rd, client.sessionId) });
        }
        break;
      }
      case "results":
        client.send("tr_round_result", this._resultPayload(rd, Math.max(0, Date.now() - rd.resultsStartedAt)));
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
   * RES-02: a player who dropped earlier in this game is back under a new id.
   * They sit out until the next round; if they already chose a category this
   * cycle, they don't get dealt the chooser again before everyone else.
   * (Their points this round reach them through `awardPoints`.)
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    if (this.choseThisCycle.delete(previousId)) this.choseThisCycle.add(newId);
  }

  /**
   * Drop cleanup: don't let a permanently-disconnected player stall a phase.
   * Rankings they already submitted still count (and score, via
   * `awardPoints`); only an unsubmitted draft is discarded.
   */
  override onPlayerDropped(sessionId: string): void {
    // If the chooser drops mid-category-pick, resolve immediately with a seeded
    // fallback instead of making everyone wait out the full timeout.
    if (this.round?.chooserId === sessionId && this.categoryResolve) {
      this.round.categoryAuto = true;
      this.categoryResolve(this._autoCategory(this.round));
    }
    const entryCountBefore = this.expectedEntryPlayerIds.length;
    const rankingCountBefore = this.expectedRankingPlayerIds.length;

    // Trim expected-responder lists so `.every()` completion checks no longer
    // wait on a player who will never respond.
    const removeId = (arr: string[]) => {
      const i = arr.indexOf(sessionId);
      if (i >= 0) arr.splice(i, 1);
    };
    removeId(this.expectedEntryPlayerIds);
    removeId(this.expectedRankingPlayerIds);
    if (this.round) removeId(this.round.playerIds);

    // A partial (unsubmitted) draft doesn't count once they're gone. Submitted
    // rankings are finished work: they stay in the tally, in `finishedIds`,
    // and in the round's scores. (`_rankingProgressPayload` only lists ids
    // still expected, so the progress count stays honest.)
    if (this.round) {
      this.round.drafts.delete(sessionId);
      this.round.entryPlayersSubmitted.delete(sessionId);
      if (this.phase === "entry" && this.expectedEntryPlayerIds.length !== entryCountBefore) {
        this.broadcast("tr_entry_progress", this._entryProgressPayload(this.round));
      }
      if (this.phase === "ranking" && this.expectedRankingPlayerIds.length !== rankingCountBefore) {
        this.broadcast("tr_ranking_progress", this._rankingProgressPayload(this.round));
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
   *
   * `recheck` (optional) runs every WAIT_RECHECK_MS while the phase is open,
   * so a player who goes quiet past the wait tolerance stops holding it. Its
   * interval lives in `_extraTimers` (teardown and the next round clear it)
   * and stops with the phase.
   */
  private _armPhaseTimeout<T>(
    resolve: (value: T) => void,
    ms: number,
    onTimeout: (finish: (value: T) => void) => void,
    clearSlot: (finish: (value: T) => void) => void,
    recheck?: () => void,
  ): (value: T) => void {
    let timeout: ReturnType<typeof setTimeout> | null = null;
    let interval: ReturnType<typeof setInterval> | null = null;
    let done = false;
    const forget = (t: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>) => {
      const i = this._extraTimers.indexOf(t as ReturnType<typeof setTimeout>);
      if (i !== -1) this._extraTimers.splice(i, 1);
    };
    const finish = (value: T) => {
      if (done) return;
      done = true;
      if (timeout) {
        clearTimeout(timeout);
        forget(timeout);
      }
      if (interval) {
        clearInterval(interval);
        forget(interval);
      }
      clearSlot(finish);
      resolve(value);
    };
    timeout = setTimeout(() => onTimeout(finish), ms);
    this._extraTimers.push(timeout);
    if (recheck) {
      interval = setInterval(recheck, WAIT_RECHECK_MS);
      this._extraTimers.push(interval as unknown as ReturnType<typeof setTimeout>);
    }
    return finish;
  }

  /**
   * The players in `ids` a phase should still wait for: connected, or away
   * for less than the 15 s wait tolerance (never a sitting-out returner).
   */
  private _waitBlockingIds(ids: string[]): string[] {
    return ids.filter((id) => this.isPlayerBlockingWait(this.room.state.players.get(id)));
  }

  /** P7: the auto-pick comes from the suggestions the chooser was shown. */
  private _autoCategory(rd: RoundData): string {
    const rng = seededRng(stringSeed(`${this.seedPrefix}:${rd.seedKey}:suggestion`));
    return pickRandomSuggestion(rng, rd.suggestions);
  }

  private _waitForCategory(rd: RoundData, durationMs: number): Promise<string> {
    return new Promise<string>((resolve) => {
      const auto = (done: (category: string) => void) => {
        rd.categoryAuto = true;
        done(this._autoCategory(rd));
      };
      const finish = this._armPhaseTimeout<string>(
        resolve,
        durationMs,
        auto,
        (done) => {
          if (this.categoryResolve === done) this.categoryResolve = null;
        },
        // A chooser gone quiet past the wait tolerance gets the auto-pick
        // now rather than at the 30 s drop or the clock.
        () => {
          if (this.categoryResolve !== finish || this.round !== rd) return;
          if (!this.isPlayerBlockingWait(this.room.state.players.get(rd.chooserId))) auto(finish);
        },
      );
      this.categoryResolve = finish;
    });
  }

  private _waitForEntries(playerIds: string[], durationMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.expectedEntryPlayerIds = [...playerIds];
      const finish = this._armPhaseTimeout<void>(
        resolve,
        durationMs,
        (done) => done(),
        (done) => {
          if (this.entryPhaseResolve === done) this.entryPhaseResolve = null;
        },
        () => this._checkEntryPhaseComplete(this.expectedEntryPlayerIds),
      );
      this.entryPhaseResolve = finish;

      // Also check immediately in case all players already submitted
      // (unlikely at this point, but safe to check)
      this._checkEntryPhaseComplete(this.expectedEntryPlayerIds);
    });
  }

  /**
   * The entry phase is done once every player it still waits for (see
   * `_waitBlockingIds`) has an entry in. Nobody left to wait for is not
   * "everyone answered": the clock runs instead.
   */
  private _checkEntryPhaseComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.entryPhaseResolve) return;

    const blocking = this._waitBlockingIds(playerIds);
    if (blocking.length === 0) return;
    if (haveAllExpectedPlayersResponded(blocking, rd.entryPlayersSubmitted)) {
      this.entryPhaseResolve();
    }
  }

  /** Resolves `true` when everyone submitted early, `false` when the clock ran out. */
  private _waitForRankings(playerIds: string[], durationMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      this.expectedRankingPlayerIds = [...playerIds];
      const finish = this._armPhaseTimeout<boolean>(
        resolve,
        durationMs,
        (done) => done(false),
        (done) => {
          if (this.rankingResolve === done) this.rankingResolve = null;
        },
        () => this._checkRankingPhaseComplete(this.expectedRankingPlayerIds),
      );
      this.rankingResolve = finish;

      // Check immediately in case all players have already submitted
      this._checkRankingPhaseComplete(this.expectedRankingPlayerIds);
    });
  }

  /** Like `_checkEntryPhaseComplete`, for submitted rankings. */
  private _checkRankingPhaseComplete(playerIds: string[]): void {
    const rd = this.round;
    if (!rd || !this.rankingResolve) return;

    const blocking = this._waitBlockingIds(playerIds);
    if (blocking.length === 0) return;
    if (haveAllExpectedPlayersResponded(blocking, rd.rankingsSubmitted)) {
      this.rankingResolve(true);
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
    // P10: the chooser screen shows this reason (it used to go out as a
    // `tr_entry_ack` the chooser screen never displayed).
    if (normalized.length > MAX_CATEGORY_LENGTH) {
      this.send(client.sessionId, "tr_category_rejected", {
        reason: `Category is too long (max ${MAX_CATEGORY_LENGTH} characters).`,
      });
      return;
    }
    // P7: no replaying a category this game has already ranked.
    if (this.usedCategories.has(normalizeCategory(normalized))) {
      this.send(client.sessionId, "tr_category_rejected", {
        reason: "You've already ranked that one this game. Pick something new!",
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

  /** Validated `{ item, tier }` picks for this round's entries (untrusted input). */
  private _parseRankings(rd: RoundData, rankings: unknown[]): Map<string, Tier> {
    const votes = new Map<string, Tier>();
    for (const ranking of rankings.slice(0, MAX_RANKINGS_PER_SUBMISSION)) {
      if (!ranking || typeof ranking !== "object") continue;
      const { item, tier } = ranking as { item?: unknown; tier?: unknown };
      if (typeof item !== "string" || !isTier(tier)) continue;
      if (rd.entries.includes(item)) votes.set(item, tier);
    }
    return votes;
  }

  /** Common gate for draft and final ranking inputs from a phone. */
  private _rankingInputRound(client: Client, rankings: unknown, roundToken: unknown): RoundData | null {
    const rd = this.round;
    if (!rd || !this.rankingResolve) return null;
    if (!Array.isArray(rankings)) return null;
    // M4/S28: reject a submission for a stale/different round.
    if (roundToken !== rd.roundToken) return null;
    if (!this.room.state.players.has(client.sessionId)) return null;
    return rd;
  }

  /**
   * P2: the phone sends its picks as the player works (debounced). Nothing is
   * acked or broadcast; the latest draft counts if the clock runs out before
   * the player presses Submit.
   */
  private _handleRankingDraft(client: Client, rankings: unknown, roundToken: unknown): void {
    const rd = this._rankingInputRound(client, rankings, roundToken);
    if (!rd || rd.rankingsSubmitted.has(client.sessionId)) return;
    rd.drafts.set(client.sessionId, this._parseRankings(rd, rankings as unknown[]));
  }

  private _handleSubmitRankings(client: Client, rankings: unknown, roundToken: unknown): void {
    const rd = this._rankingInputRound(client, rankings, roundToken);
    if (!rd) return;

    // Already submitted — re-ack (with the stored votes) so a phone that lost
    // its ack still lands on the "submitted" screen.
    if (rd.rankingsSubmitted.has(client.sessionId)) {
      this.send(client.sessionId, "tr_rankings_ack", { rankings: this._rankingsFor(rd, client.sessionId) });
      return;
    }

    rd.playerVotes.set(client.sessionId, this._parseRankings(rd, rankings as unknown[]));
    rd.drafts.delete(client.sessionId);
    rd.rankingsSubmitted.add(client.sessionId);

    this.send(client.sessionId, "tr_rankings_ack", { rankings: this._rankingsFor(rd, client.sessionId) });
    this.broadcast("tr_ranking_progress", this._rankingProgressPayload(rd));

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
