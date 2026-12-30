/**
 * server/src/games/registry-47-dream-pitch/index.ts
 *
 * "Dream Pitch" — One player defines an event category (e.g. "Ideal First Date",
 * "Best Vacation Ever"). Every player builds a 3-part pitch on their phone:
 *   1. Location — using the world map & street view tooling (MapLibre + OpenFreeMap
 *      + Photon + Mapillary / built-in stock locations).
 *   2. Activity / Method — shown by a GIF (Klipy search / built-in stock clips).
 *   3. Outfit — hand-drawn on the phone canvas (IconDesign drawing editor).
 *
 * After everyone submits, players take turns standing up and pitching their
 * entry live to the room, advancing slide-by-slide through Location (with TV
 * globe fly-in + street view), Activity GIF, Outfit drawing, and Full Recap.
 * Once all players have presented, everyone votes for their favorite pitch!
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededRng, seededShuffle, stringSeed } from "../../utils/rng";
import { fetchKlipyMedia, isKlipyConfigured } from "../registry-45-news-broadcast/klipyMedia";
import {
  mediaSelectionKey,
  normalizeMediaEntry,
  resolveAllowedMedia,
  searchStockMedia,
  stockMediaCatalogue,
  type NormalizedMediaEntry,
} from "../registry-45-news-broadcast/newsBroadcastLogic";
import { validateSpotInput } from "../registry-46-street-match/streetMatchLogic";
import {
  BUILD_DEFAULT_SECS,
  CATEGORY_PHASE_MS,
  CATEGORY_REVEAL_MS,
  MAX_PLAYERS,
  MIN_PLAYERS,
  PITCH_MAX_DURATION_MS,
  PITCH_STEPS,
  REACTION_COOLDOWN_MS,
  RESULTS_DISPLAY_MS,
  VOTING_DURATION_MS,
  buildFallbackPitch,
  buildStockLocationsPayload,
  clampBuildSecs,
  clampPitchStepIndex,
  isReactionKind,
  isValidCategory,
  pickCategorySuggestions,
  pickNextCategoryChooser,
  sanitizeCategoryText,
  tallyPitchVotes,
  validateOutfitDesign,
  validatePitchParts,
  type PitchDraft,
  type PitchEntry,
  type PitchStep,
  type PitchVoteResult,
} from "./dreamPitchLogic";

type SubStage =
  | "idle"
  | "category"
  | "category_reveal"
  | "build"
  | "pitch"
  | "voting"
  | "results"
  | "skipped";

interface StandingsEntry {
  playerId: string;
  playerName: string;
  roundPoints: number;
  total: number;
  rank: number;
}

interface MediaSearchState {
  inFlight: boolean;
  pending: string | null;
}

const MAX_ALLOWED_MEDIA_ENTRIES = 250;

export default class DreamPitchGame extends BaseGame {
  // ── Required static metadata ───────────────────────────────────────────────
  static override requiresTV = true;
  static override supportsBracket = false;
  static override minPlayers = MIN_PLAYERS;
  static override maxPlayers = MAX_PLAYERS;
  static override defaultRoundCount = 1;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override defaultTimeLimitSecs = BUILD_DEFAULT_SECS;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  // ── Cross-round state (reset in onLoad) ────────────────────────────────────
  private chooserHistory = new Set<string>();
  private usedCategories = new Set<string>();
  private usedStockSpotIds = new Set<string>();
  private usedStockMediaIds = new Set<string>();
  private roundTokenCounter = 0;

  // ── Per-round state ────────────────────────────────────────────────────────
  private roundToken = 0;
  private currentRoundNumber = 1;
  private stage: SubStage = "idle";
  private stageStartedAt = 0;
  private stageDurationMs = 0;
  private skippedReason = "";

  /** Stable name lookup for participants in this round (survives drops). */
  private playerNames = new Map<string, string>();
  /** Player chosen to define the event category this round. */
  private chooserId = "";
  private categorySuggestions: string[] = [];
  private category = "";
  private categoryAuto = false;

  /** Per-player in-progress drafts during build stage. */
  private drafts = new Map<string, PitchDraft>();
  /** Locked-in pitches by playerId. */
  private pitches = new Map<string, PitchEntry>();
  /** Server-offered Klipy media items eligible to be selected this round. */
  private allowedMedia = new Map<string, NormalizedMediaEntry>();
  /** Per-player coalesced GIF search state. */
  private mediaSearches = new Map<string, MediaSearchState>();

  /** Seeded presentation order (list of playerIds). */
  private pitchOrder: string[] = [];
  /** Current presenter index in `pitchOrder` during `pitch` stage. */
  private activePitchIndex = -1;
  /** Current slide index (0=location, 1=activity, 2=outfit, 3=recap). */
  private activeStepIndex = 0;
  /** Timestamp when current presenter finished (early advance flag). */
  private activePitchFinished = false;
  /** Rate limit map for audience reactions. */
  private lastReactionAt = new Map<string, number>();

  /** voterId → targetPresenterId during `voting` stage. */
  private votes = new Map<string, string>();

  /** Computed round results. */
  private roundResults: PitchVoteResult[] = [];
  private roundPoints: Record<string, number> = {};
  private winnerIds: string[] = [];
  private roundStandings: StandingsEntry[] = [];

  /** Early-completion gate for the current timed sub-stage. */
  private activeGate: { check: () => boolean; finish: () => void } | null = null;

  private getMapillaryToken(): string | null {
    const raw = process.env.MAPILLARY_TOKEN;
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private isMapillaryEnabled(): boolean {
    return this.getMapillaryToken() !== null;
  }

  protected override async onLoad(): Promise<void> {
    this.chooserHistory.clear();
    this.usedCategories.clear();
    this.usedStockSpotIds.clear();
    this.usedStockMediaIds.clear();
    this.roundTokenCounter = 0;
    this._resetRoundState();
  }

  private _resetRoundState(): void {
    this.stage = "idle";
    this.stageStartedAt = 0;
    this.stageDurationMs = 0;
    this.skippedReason = "";
    this.playerNames.clear();
    this.chooserId = "";
    this.categorySuggestions = [];
    this.category = "";
    this.categoryAuto = false;
    this.drafts.clear();
    this.pitches.clear();
    this.allowedMedia.clear();
    this.mediaSearches.clear();
    this.pitchOrder = [];
    this.activePitchIndex = -1;
    this.activeStepIndex = 0;
    this.activePitchFinished = false;
    this.lastReactionAt.clear();
    this.votes.clear();
    this.roundResults = [];
    this.roundPoints = {};
    this.winnerIds = [];
    this.roundStandings = [];
    this.activeGate = null;
  }

  private _snapshotActivePlayers(): { id: string; name: string }[] {
    const list: { id: string; name: string }[] = [];
    for (const [id, p] of this.room.state.players.entries()) {
      if (this.isPlayerActive(p)) {
        list.push({ id, name: p.name });
        this.playerNames.set(id, p.name);
      }
    }
    return list;
  }

  private _setStage(stage: SubStage, durationMs: number): void {
    this.stage = stage;
    this.stageStartedAt = Date.now();
    this.stageDurationMs = durationMs;
  }

  private _waitForStage(durationMs: number, isComplete: () => boolean): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.isCancelled() || isComplete()) {
        resolve();
        return;
      }

      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearInterval(poll);
        this.untrackTimer(timeout);
        this.untrackTimer(poll);
        if (this.activeGate?.finish === finish) {
          this.activeGate = null;
        }
        resolve();
      };

      const timeout = setTimeout(finish, durationMs);
      const poll = setInterval(() => {
        if (this.isCancelled() || isComplete()) finish();
      }, 400);

      this.trackTimer(timeout);
      this.trackTimer(poll);
      this.activeGate = { check: isComplete, finish };
    });
  }

  private _checkActiveGate(): void {
    if (this.activeGate && this.activeGate.check()) {
      this.activeGate.finish();
    }
  }

  private _allBlockingSubmitted(submitted: ReadonlyMap<string, unknown>, excludeId?: string): boolean {
    const blockers = this.getWaitBlockingPlayers().filter((p) => p.id !== excludeId);
    if (blockers.length === 0) return false;
    return blockers.every((p) => submitted.has(p.id));
  }

  private _countProgress(submitted: ReadonlyMap<string, unknown>): { done: number; total: number } {
    const active = [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p));
    return {
      done: submitted.size,
      total: Math.max(active.length, submitted.size),
    };
  }

  private _orderedPitches(): PitchEntry[] {
    const out: PitchEntry[] = [];
    for (const id of this.pitchOrder) {
      const p = this.pitches.get(id);
      if (p) out.push(p);
    }
    return out;
  }

  private _activePitch(): PitchEntry | null {
    if (this.activePitchIndex < 0 || this.activePitchIndex >= this.pitchOrder.length) return null;
    const id = this.pitchOrder[this.activePitchIndex];
    return this.pitches.get(id) ?? null;
  }

  private _activeStep(): PitchStep {
    return PITCH_STEPS[clampPitchStepIndex(this.activeStepIndex)] ?? "location";
  }

  private _isPlayerHost(sessionId: string): boolean {
    return Boolean(sessionId && this.room.state.hostSessionId === sessionId);
  }

  private _buildStandings(): StandingsEntry[] {
    const isPractice = this.isPracticeRoundNow();
    const list: StandingsEntry[] = [];
    for (const [id, p] of this.room.state.players.entries()) {
      if (!this.isPlayerActive(p) && !(id in this.roundPoints)) continue;
      const roundPts = this.roundPoints[id] ?? 0;
      const total = isPractice ? roundPts : p.score + roundPts;
      list.push({
        playerId: id,
        playerName: p.name,
        roundPoints: roundPts,
        total,
        rank: 1,
      });
    }
    list.sort((a, b) => b.total - a.total || b.roundPoints - a.roundPoints || a.playerName.localeCompare(b.playerName));
    for (let i = 0; i < list.length; i++) {
      list[i].rank = i > 0 && list[i].total === list[i - 1].total ? list[i - 1].rank : i + 1;
    }
    return list;
  }

  // ── Round Lifecycle ────────────────────────────────────────────────────────

  protected override async runRound(round: number): Promise<void> {
    this._resetRoundState();
    this.currentRoundNumber = round;
    this.roundToken = ++this.roundTokenCounter;
    const roundSeedKey = this.roundSeedKey(round);
    const totalRounds = this.room.state.gameConfig.roundCount;
    const practice = this.isPracticeRoundNow();

    const participants = this._snapshotActivePlayers();
    if (participants.length < 2) {
      this._skipRound("Need at least 2 active players to pitch.");
      await this.delay(3_000);
      return;
    }

    // ── STAGE 1: CATEGORY SELECTION ──────────────────────────────────────────
    const chooserSeed = stringSeed(`${this.seedPrefix}:${roundSeedKey}:chooser`);
    const picked = pickNextCategoryChooser(
      participants.map((p) => p.id),
      this.chooserHistory,
      chooserSeed,
    );
    if (!picked) {
      this._skipRound("No active players available to pick a category.");
      await this.delay(3_000);
      return;
    }
    if (picked.resetHistory) this.chooserHistory.clear();
    this.chooserId = picked.chooserId;
    this.chooserHistory.add(this.chooserId);

    const suggestionsSeed = stringSeed(`${this.seedPrefix}:${roundSeedKey}:suggestions`);
    this.categorySuggestions = pickCategorySuggestions(8, suggestionsSeed, this.usedCategories);

    const categoryDurationMs = this.scaleTimerMs(CATEGORY_PHASE_MS);
    this._setStage("category", categoryDurationMs);
    this.broadcast("dp_category_start", {
      round,
      totalRounds,
      practice,
      roundToken: this.roundToken,
      chooserId: this.chooserId,
      chooserName: this.playerNames.get(this.chooserId) ?? "Player",
      suggestions: this.categorySuggestions,
      durationMs: categoryDurationMs,
      elapsedMs: 0,
    });

    await this._waitForStage(categoryDurationMs, () => {
      if (this.category.length > 0) return true;
      // If chooser permanently dropped or stopped blocking, auto-pick
      const chooser = this.room.state.players.get(this.chooserId);
      return !chooser || !this.isPlayerActive(chooser);
    });
    if (this.isCancelled()) return;

    if (!this.category) {
      const autoSeed = stringSeed(`${this.seedPrefix}:${roundSeedKey}:auto-category`);
      const autoRng = seededRng(autoSeed);
      this.category =
        this.categorySuggestions[Math.floor(autoRng() * this.categorySuggestions.length)] ??
        "Ideal First Date";
      this.categoryAuto = true;
    }
    this.usedCategories.add(this.category);

    // Brief category reveal beat so everyone sees the event theme together
    this._setStage("category_reveal", CATEGORY_REVEAL_MS);
    this.broadcast("dp_category_chosen", {
      round,
      totalRounds,
      practice,
      roundToken: this.roundToken,
      category: this.category,
      chooserId: this.chooserId,
      chooserName: this.playerNames.get(this.chooserId) ?? "Player",
      auto: this.categoryAuto,
      durationMs: CATEGORY_REVEAL_MS,
      elapsedMs: 0,
    });
    await this.delay(CATEGORY_REVEAL_MS);
    if (this.isCancelled()) return;

    // ── STAGE 2: BUILD 3-PART PITCH (LOCATION + ACTIVITY GIF + OUTFIT) ───────
    const buildSecs = clampBuildSecs(this.room.state.gameConfig.timeLimitSecs);
    const buildMs = this.scaleTimerMs(buildSecs * 1000);
    const mapillaryToken = this.getMapillaryToken();
    const stockLocations = buildStockLocationsPayload();
    const stockClips = stockMediaCatalogue();
    const klipyEnabled = isKlipyConfigured();

    // Refresh participant names in case anyone's status changed
    this._snapshotActivePlayers();

    this._setStage("build", buildMs);
    const initialProgress = this._countProgress(this.pitches);
    this.broadcast("dp_build_start", {
      round,
      totalRounds,
      practice,
      roundToken: this.roundToken,
      category: this.category,
      durationMs: buildMs,
      elapsedMs: 0,
      submitted: initialProgress.done,
      total: initialProgress.total,
      submittedIds: [...this.pitches.keys()],
      mapillaryToken,
      stockLocations,
      klipyEnabled,
      stockClips,
    });

    await this._waitForStage(buildMs, () => this._allBlockingSubmitted(this.pitches));
    if (this.isCancelled()) return;

    // Finalize pitches: auto-fill any active player who didn't press Lock In
    const fallbackRng = seededRng(stringSeed(`${this.seedPrefix}:${roundSeedKey}:fallback`));
    const activeAtBuildEnd = this._snapshotActivePlayers();
    for (const p of activeAtBuildEnd) {
      if (this.pitches.has(p.id)) continue;
      const entry = buildFallbackPitch(
        p.id,
        p.name,
        this.drafts.get(p.id),
        fallbackRng,
        this.usedStockSpotIds,
        this.usedStockMediaIds,
        Date.now(),
      );
      this.pitches.set(p.id, entry);
    }

    if (this.pitches.size < 2) {
      this._skipRound("Not enough pitches were submitted this round.");
      await this.delay(3_000);
      return;
    }

    // ── STAGE 3: LIVE PITCH PRESENTATIONS (ONE BY ONE) ───────────────────────
    const orderSeed = stringSeed(`${this.seedPrefix}:${roundSeedKey}:order`);
    this.pitchOrder = seededShuffle([...this.pitches.keys()], orderSeed);

    for (let i = 0; i < this.pitchOrder.length; i++) {
      if (this.isCancelled()) return;
      this.activePitchIndex = i;
      this.activeStepIndex = 0;
      this.activePitchFinished = false;
      const pitch = this._activePitch();
      if (!pitch) continue;

      this._setStage("pitch", PITCH_MAX_DURATION_MS);
      this.broadcast("dp_pitch_start", {
        round,
        totalRounds,
        practice,
        roundToken: this.roundToken,
        category: this.category,
        pitchIndex: i,
        pitchCount: this.pitchOrder.length,
        pitch,
        stepIndex: 0,
        step: PITCH_STEPS[0],
        durationMs: PITCH_MAX_DURATION_MS,
        elapsedMs: 0,
        mapillaryToken,
        stockLocations,
      });

      await this._waitForStage(PITCH_MAX_DURATION_MS, () => {
        if (this.activePitchFinished) return true;
        // If presenter has permanently left the room (grace expired), don't stall forever
        const presenter = this.room.state.players.get(pitch.playerId);
        return !presenter || !this.isPlayerActive(presenter);
      });
      if (this.isCancelled()) return;
    }

    // ── STAGE 4: VOTING (AFTER ALL PLAYERS HAVE PRESENTED) ───────────────────
    const orderedPitches = this._orderedPitches();
    const eligibleVoters = [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p));
    const totalVoters = eligibleVoters.length;

    const votingDurationMs = this.scaleTimerMs(VOTING_DURATION_MS);
    this._setStage("voting", votingDurationMs);
    this.broadcast("dp_voting_start", {
      round,
      totalRounds,
      practice,
      roundToken: this.roundToken,
      category: this.category,
      pitches: orderedPitches,
      durationMs: votingDurationMs,
      elapsedMs: 0,
      votedCount: 0,
      totalVoters,
      mapillaryToken,
      stockLocations,
    });

    await this._waitForStage(votingDurationMs, () => {
      const blockers = this.getWaitBlockingPlayers();
      if (blockers.length === 0) return false;
      // A voter can only vote if there is at least one pitch other than their own
      const eligibleBlockers = blockers.filter((b) => orderedPitches.some((p) => p.playerId !== b.id));
      if (eligibleBlockers.length === 0) return true;
      return eligibleBlockers.every((b) => this.votes.has(b.id));
    });
    if (this.isCancelled()) return;

    // ── STAGE 5: RESULTS & WINNER CELEBRATION ────────────────────────────────
    const tallied = tallyPitchVotes(orderedPitches, this.votes, this.playerNames);
    this.roundResults = tallied.results;
    this.roundPoints = tallied.roundPoints;
    this.winnerIds = tallied.winnerIds;
    this.roundStandings = this._buildStandings();

    this._setStage("results", RESULTS_DISPLAY_MS);
    this.broadcast("dp_round_result", {
      round,
      totalRounds,
      practice,
      roundToken: this.roundToken,
      category: this.category,
      results: this.roundResults,
      winnerIds: this.winnerIds,
      roundPoints: this.roundPoints,
      standings: this.roundStandings,
      totalVotes: this.votes.size,
      durationMs: RESULTS_DISPLAY_MS,
      elapsedMs: 0,
      mapillaryToken,
      stockLocations,
    });

    await this.delay(RESULTS_DISPLAY_MS);
  }

  private _skipRound(reason: string): void {
    this.skippedReason = reason;
    this._setStage("skipped", 3_000);
    this.broadcast("dp_round_skipped", { reason });
  }

  protected override scoreRound(_round: number): void {
    if (this.isPracticeRoundNow()) return;
    for (const [playerId, pts] of Object.entries(this.roundPoints)) {
      if (!pts) continue;
      const player = this.room.state.players.get(playerId);
      if (player) {
        player.score += pts;
      }
    }
  }

  // ── Input Handling ─────────────────────────────────────────────────────────

  override handleInput(client: Client, data: unknown): void {
    if (this.room.state.phase !== "in_round") return;
    if (!data || typeof data !== "object") return;
    const player = this.room.state.players.get(client.sessionId);
    if (!player || !this.isPlayerActive(player)) return;

    const input = data as Record<string, unknown>;
    const action = typeof input.action === "string" ? input.action : "";

    // Optional roundToken check (when provided, must match current round)
    if (input.roundToken !== undefined) {
      if (typeof input.roundToken !== "number" || input.roundToken !== this.roundToken) return;
    }

    switch (action) {
      case "dp_set_category":
        this._handleSetCategory(client.sessionId, input);
        break;
      case "dp_search_media":
        void this._handleSearchMedia(client.sessionId, input);
        break;
      case "dp_save_draft":
        this._handleSaveDraft(client.sessionId, input);
        break;
      case "dp_submit_pitch":
        this._handleSubmitPitch(client.sessionId, input);
        break;
      case "dp_pitch_step":
        this._handlePitchStep(client.sessionId, input);
        break;
      case "dp_pitch_done":
        this._handlePitchDone(client.sessionId, input);
        break;
      case "dp_react":
        this._handleReaction(client.sessionId, player.name, input);
        break;
      case "dp_vote":
        this._handleVote(client.sessionId, input);
        break;
    }
  }

  private _handleSetCategory(sessionId: string, input: Record<string, unknown>): void {
    if (this.stage !== "category") return;
    if (sessionId !== this.chooserId) return;
    if (this.category) return;

    const cleaned = sanitizeCategoryText(input.category);
    if (!isValidCategory(cleaned)) {
      this.send(sessionId, "dp_category_ack", {
        accepted: false,
        reason: "Enter a category between 3 and 60 characters.",
      });
      return;
    }

    this.category = cleaned;
    this.categoryAuto = false;
    this.send(sessionId, "dp_category_ack", { accepted: true, category: cleaned });
    this._checkActiveGate();
  }

  private async _handleSearchMedia(sessionId: string, input: Record<string, unknown>): Promise<void> {
    if (this.stage !== "build") return;
    const rawQuery = typeof input.query === "string" ? input.query : "";
    const sanitized = rawQuery.trim().slice(0, 80);
    if (sanitized.length < 2) {
      this.send(sessionId, "dp_media_results", {
        query: sanitized,
        media: stockMediaCatalogue(),
        source: "stock",
        fallback: false,
      });
      return;
    }

    if (!isKlipyConfigured()) {
      this._replyMediaSearch(sessionId, sanitized, []);
      return;
    }

    let state = this.mediaSearches.get(sessionId);
    if (!state) {
      state = { inFlight: false, pending: null };
      this.mediaSearches.set(sessionId, state);
    }
    if (state.inFlight) {
      state.pending = sanitized;
      return;
    }

    const tokenAtStart = this.roundToken;
    state.inFlight = true;
    try {
      let next: string | null = sanitized;
      while (next !== null) {
        const current: string = next;
        const results = await fetchKlipyMedia(current);
        if (this.isCancelled() || this.roundToken !== tokenAtStart || this.stage !== "build") return;
        next = state.pending;
        state.pending = null;
        if (next !== null) continue;
        this._replyMediaSearch(sessionId, current, results);
      }
    } finally {
      state.inFlight = false;
      state.pending = null;
    }
  }

  private _replyMediaSearch(sessionId: string, query: string, results: NormalizedMediaEntry[]): void {
    for (const entry of results) {
      if (this.allowedMedia.size >= MAX_ALLOWED_MEDIA_ENTRIES) {
        const oldest = this.allowedMedia.keys().next().value;
        if (oldest !== undefined) this.allowedMedia.delete(oldest);
      }
      this.allowedMedia.set(mediaSelectionKey(entry), entry);
    }

    if (results.length > 0) {
      this.send(sessionId, "dp_media_results", {
        query,
        media: results,
        source: "klipy",
        fallback: false,
      });
      return;
    }

    const stock = searchStockMedia(query);
    this.send(sessionId, "dp_media_results", {
      query,
      media: stock.length > 0 ? stock : stockMediaCatalogue(),
      source: "stock",
      fallback: stock.length === 0,
    });
  }

  private _handleSaveDraft(sessionId: string, input: Record<string, unknown>): void {
    if (this.stage !== "build") return;
    if (this.pitches.has(sessionId)) return;

    const existing = this.drafts.get(sessionId) ?? {};
    const next: PitchDraft = { ...existing };

    if (input.spot !== undefined) {
      const spotRes = validateSpotInput(input.spot, this.isMapillaryEnabled());
      if (spotRes.ok) next.spot = spotRes.spot;
    }

    if (input.media !== undefined) {
      const norm = normalizeMediaEntry(input.media);
      const resolved = norm ? resolveAllowedMedia(norm, this.allowedMedia) : null;
      if (resolved) next.media = resolved;
    }

    if (input.outfitDesign !== undefined) {
      const outfitRes = validateOutfitDesign(input.outfitDesign, false);
      if (outfitRes.ok) next.outfitDesign = outfitRes.design;
    }

    this.drafts.set(sessionId, next);
  }

  private _handleSubmitPitch(sessionId: string, input: Record<string, unknown>): void {
    if (this.stage !== "build") return;
    if (this.pitches.has(sessionId)) {
      this.send(sessionId, "dp_pitch_submit_ack", {
        accepted: true,
        alreadySubmitted: true,
        pitch: this.pitches.get(sessionId),
      });
      return;
    }

    const validated = validatePitchParts(
      {
        spot: input.spot,
        media: input.media,
        outfitDesign: input.outfitDesign,
      },
      this.isMapillaryEnabled(),
      this.allowedMedia,
    );

    if (!validated.ok) {
      this.send(sessionId, "dp_pitch_submit_ack", {
        accepted: false,
        reason: validated.reason,
      });
      return;
    }

    const playerName = this.room.state.players.get(sessionId)?.name ?? this.playerNames.get(sessionId) ?? "Player";
    this.playerNames.set(sessionId, playerName);

    const entry: PitchEntry = {
      playerId: sessionId,
      playerName,
      spot: validated.spot,
      media: validated.media,
      outfitDesign: validated.outfitDesign,
      submittedAt: Date.now(),
      autoFilledParts: [],
    };

    this.pitches.set(sessionId, entry);
    if (validated.spot.provider === "stock") {
      this.usedStockSpotIds.add(validated.spot.imageId);
    }
    if (validated.media.provider === "gamma_stock") {
      this.usedStockMediaIds.add(validated.media.providerAssetId);
    }

    this.send(sessionId, "dp_pitch_submit_ack", {
      accepted: true,
      pitch: entry,
    });

    const prog = this._countProgress(this.pitches);
    this.broadcast("dp_build_progress", {
      submitted: prog.done,
      total: prog.total,
      submittedIds: [...this.pitches.keys()],
    });

    this._checkActiveGate();
  }

  private _handlePitchStep(sessionId: string, input: Record<string, unknown>): void {
    if (this.stage !== "pitch") return;
    const pitch = this._activePitch();
    if (!pitch) return;

    // Only the active presenter (or host as fallback) can advance slides
    if (sessionId !== pitch.playerId && !this._isPlayerHost(sessionId)) return;

    // Reject stale step controls targeting an earlier presenter
    if (input.pitchIndex !== undefined && input.pitchIndex !== this.activePitchIndex) return;

    let nextIndex = this.activeStepIndex;
    if (typeof input.stepIndex === "number" && Number.isFinite(input.stepIndex)) {
      nextIndex = clampPitchStepIndex(input.stepIndex);
    } else if (input.direction === "next") {
      if (this.activeStepIndex >= PITCH_STEPS.length - 1) {
        // Pressing Next on the final slide finishes this presenter's pitch
        this._finishActivePitch();
        return;
      }
      nextIndex = this.activeStepIndex + 1;
    } else if (input.direction === "prev") {
      nextIndex = Math.max(0, this.activeStepIndex - 1);
    } else {
      return;
    }

    if (nextIndex === this.activeStepIndex) return;
    this.activeStepIndex = nextIndex;
    this.broadcast("dp_pitch_step", {
      pitchIndex: this.activePitchIndex,
      pitchCount: this.pitchOrder.length,
      presenterId: pitch.playerId,
      stepIndex: this.activeStepIndex,
      step: this._activeStep(),
    });
  }

  private _handlePitchDone(sessionId: string, input: Record<string, unknown>): void {
    if (this.stage !== "pitch") return;
    const pitch = this._activePitch();
    if (!pitch) return;
    if (sessionId !== pitch.playerId && !this._isPlayerHost(sessionId)) return;
    if (input.pitchIndex !== undefined && input.pitchIndex !== this.activePitchIndex) return;

    this._finishActivePitch();
  }

  private _finishActivePitch(): void {
    if (this.activePitchFinished) return;
    this.activePitchFinished = true;
    this._checkActiveGate();
  }

  private _handleReaction(sessionId: string, playerName: string, input: Record<string, unknown>): void {
    if (this.stage !== "pitch") return;
    const pitch = this._activePitch();
    if (!pitch || sessionId === pitch.playerId) return;
    if (!isReactionKind(input.kind)) return;

    const now = Date.now();
    const prev = this.lastReactionAt.get(sessionId) ?? 0;
    if (now - prev < REACTION_COOLDOWN_MS) return;
    this.lastReactionAt.set(sessionId, now);

    this.broadcast("dp_reaction", {
      id: `${sessionId}-${now}`,
      senderId: sessionId,
      senderName: playerName,
      kind: input.kind,
      pitchIndex: this.activePitchIndex,
    });
  }

  private _handleVote(sessionId: string, input: Record<string, unknown>): void {
    if (this.stage !== "voting") return;
    if (this.votes.has(sessionId)) {
      this.send(sessionId, "dp_vote_ack", {
        accepted: true,
        alreadyVoted: true,
        targetId: this.votes.get(sessionId),
      });
      return;
    }

    const targetId = typeof input.targetId === "string" ? input.targetId : "";
    if (!targetId || !this.pitches.has(targetId)) {
      this.send(sessionId, "dp_vote_ack", {
        accepted: false,
        reason: "Pick a valid pitch to vote for.",
      });
      return;
    }
    if (targetId === sessionId) {
      this.send(sessionId, "dp_vote_ack", {
        accepted: false,
        reason: "You can't vote for your own pitch!",
      });
      return;
    }

    this.votes.set(sessionId, targetId);
    const voterName = this.room.state.players.get(sessionId)?.name;
    if (voterName) this.playerNames.set(sessionId, voterName);

    this.send(sessionId, "dp_vote_ack", {
      accepted: true,
      targetId,
    });

    const eligibleVoters = [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p)).length;
    this.broadcast("dp_voting_progress", {
      votedCount: this.votes.size,
      totalVoters: Math.max(eligibleVoters, this.votes.size),
    });

    this._checkActiveGate();
  }

  // ── Reconnect & State Resync ───────────────────────────────────────────────

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    const migrateMapKey = <V>(map: Map<string, V>) => {
      if (map.has(oldId)) {
        const val = map.get(oldId)!;
        map.delete(oldId);
        map.set(newId, val);
      }
    };

    migrateMapKey(this.playerNames);
    const livePlayer = this.room.state.players.get(newId);
    if (livePlayer) this.playerNames.set(newId, livePlayer.name);

    if (this.chooserId === oldId) this.chooserId = newId;
    if (this.chooserHistory.has(oldId)) {
      this.chooserHistory.delete(oldId);
      this.chooserHistory.add(newId);
    }

    migrateMapKey(this.drafts);
    migrateMapKey(this.mediaSearches);
    migrateMapKey(this.lastReactionAt);

    if (this.pitches.has(oldId)) {
      const entry = this.pitches.get(oldId)!;
      this.pitches.delete(oldId);
      entry.playerId = newId;
      if (livePlayer) entry.playerName = livePlayer.name;
      this.pitches.set(newId, entry);
    }

    this.pitchOrder = this.pitchOrder.map((id) => (id === oldId ? newId : id));

    // Migrate both voter keys and target values in votes
    const nextVotes = new Map<string, string>();
    for (const [voterId, targetId] of this.votes.entries()) {
      const v = voterId === oldId ? newId : voterId;
      const t = targetId === oldId ? newId : targetId;
      nextVotes.set(v, t);
    }
    this.votes = nextVotes;

    // Migrate computed results if already calculated
    if (oldId in this.roundPoints) {
      this.roundPoints[newId] = this.roundPoints[oldId];
      delete this.roundPoints[oldId];
    }
    this.winnerIds = this.winnerIds.map((id) => (id === oldId ? newId : id));
    for (const res of this.roundResults) {
      if (res.playerId === oldId) res.playerId = newId;
      for (const voter of res.voters) {
        if (voter.playerId === oldId) voter.playerId = newId;
      }
    }
    for (const row of this.roundStandings) {
      if (row.playerId === oldId) row.playerId = newId;
    }
  }

  override onPlayerDropped(_sessionId: string): void {
    this._checkActiveGate();
  }

  override sendRoundStateSync(client: Client): void {
    if (this.stage === "idle") return;
    const elapsedMs = Math.max(0, Date.now() - this.stageStartedAt);
    const totalRounds = this.room.state.gameConfig.roundCount;
    const practice = this.isPracticeRoundNow();
    const isTV = this.isViewScreenClient(client);
    const mapillaryToken = this.getMapillaryToken();
    const stockLocations = buildStockLocationsPayload();
    const stockClips = stockMediaCatalogue();
    const klipyEnabled = isKlipyConfigured();

    switch (this.stage) {
      case "category":
        client.send("dp_category_start", {
          round: this.currentRoundNumber,
          totalRounds,
          practice,
          roundToken: this.roundToken,
          chooserId: this.chooserId,
          chooserName: this.playerNames.get(this.chooserId) ?? "Player",
          suggestions: this.categorySuggestions,
          durationMs: this.stageDurationMs,
          elapsedMs,
        });
        break;

      case "category_reveal":
        client.send("dp_category_chosen", {
          round: this.currentRoundNumber,
          totalRounds,
          practice,
          roundToken: this.roundToken,
          category: this.category,
          chooserId: this.chooserId,
          chooserName: this.playerNames.get(this.chooserId) ?? "Player",
          auto: this.categoryAuto,
          durationMs: this.stageDurationMs,
          elapsedMs,
        });
        break;

      case "build": {
        const prog = this._countProgress(this.pitches);
        const myPitch = isTV ? undefined : this.pitches.get(client.sessionId);
        const myDraft = isTV ? undefined : this.drafts.get(client.sessionId);
        client.send("dp_build_start", {
          round: this.currentRoundNumber,
          totalRounds,
          practice,
          roundToken: this.roundToken,
          category: this.category,
          durationMs: this.stageDurationMs,
          elapsedMs,
          submitted: prog.done,
          total: prog.total,
          submittedIds: [...this.pitches.keys()],
          alreadySubmitted: Boolean(myPitch),
          submittedPitch: myPitch,
          draft: myDraft,
          mapillaryToken,
          stockLocations,
          klipyEnabled,
          stockClips,
        });
        break;
      }

      case "pitch": {
        const pitch = this._activePitch();
        if (!pitch) return;
        client.send("dp_pitch_start", {
          round: this.currentRoundNumber,
          totalRounds,
          practice,
          roundToken: this.roundToken,
          category: this.category,
          pitchIndex: this.activePitchIndex,
          pitchCount: this.pitchOrder.length,
          pitch,
          stepIndex: this.activeStepIndex,
          step: this._activeStep(),
          durationMs: this.stageDurationMs,
          elapsedMs,
          mapillaryToken,
          stockLocations,
        });
        break;
      }

      case "voting": {
        const eligibleVoters = [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p)).length;
        client.send("dp_voting_start", {
          round: this.currentRoundNumber,
          totalRounds,
          practice,
          roundToken: this.roundToken,
          category: this.category,
          pitches: this._orderedPitches(),
          durationMs: this.stageDurationMs,
          elapsedMs,
          votedCount: this.votes.size,
          totalVoters: Math.max(eligibleVoters, this.votes.size),
          myVoteTargetId: isTV ? undefined : this.votes.get(client.sessionId),
          mapillaryToken,
          stockLocations,
        });
        break;
      }

      case "results":
        client.send("dp_round_result", {
          round: this.currentRoundNumber,
          totalRounds,
          practice,
          roundToken: this.roundToken,
          category: this.category,
          results: this.roundResults,
          winnerIds: this.winnerIds,
          roundPoints: this.roundPoints,
          standings: this.roundStandings,
          totalVotes: this.votes.size,
          durationMs: this.stageDurationMs,
          elapsedMs,
          mapillaryToken,
          stockLocations,
        });
        break;

      case "skipped":
        client.send("dp_round_skipped", { reason: this.skippedReason });
        break;
    }
  }

  override teardown(): void {
    const gate = this.activeGate;
    this.activeGate = null;
    this.mediaSearches.clear();
    super.teardown();
    gate?.finish();
  }
}
