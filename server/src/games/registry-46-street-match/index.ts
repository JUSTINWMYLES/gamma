/**
 * server/src/games/registry-46-street-match/index.ts
 *
 * "Street Match" — Everyone writes a prompt, prompts are shuffled and dealt
 * to other players, each player roams the world map to find and frame a
 * street-view spot matching their prompt, then the TV flies across the globe
 * to each location one by one while everyone guesses which prompt matches.
 * At the end, every spot is revealed alongside its true prompt and everyone
 * who guessed right.
 *
 * Round flow (1–3 rounds, default 1; 4–10 players; requires TV):
 * ───────────────────────────────────────────────────────────────────────────
 *   1. PROMPT_WRITING (65s; 1.5x with relaxedTimers) — Each player writes a
 *      short prompt (or taps "Inspire Me"). Timed-out players receive a
 *      fallback prompt.
 *   2. DEAL — Seeded derangement assigns each player someone else's prompt.
 *   3. HUNT (lobby timeLimitSecs clamped 60–240s, default 150s; 1.5x with
 *      relaxedTimers) — Players roam the world map (MapLibre GL + OpenFreeMap
 *      + Photon search) and walk down streets (Mapillary when MAPILLARY_TOKEN
 *      is set; curated stock locations otherwise) to frame and lock in a spot.
 *   4. TOUR & GUESS (per spot, shuffled order):
 *      - FLY_IN (3.8s) — TV starts zoomed way out, smoothly pans and zooms into
 *        the pin while preloading the street view.
 *      - GUESS (clamp(30, 15 + choices * 3, 60)s; 1.5x with relaxedTimers;
 *        ends early once all eligible players guess) — TV shows the street
 *        view big, 2D map box on the side, and the location name. All players
 *        except the picker guess which prompt matches (reusing a prompt across
 *        different spots is allowed).
 *   5. REVEAL & RESULTS — TV steps through each spot showing the true prompt,
 *      author, picker, and correct guessers (+100 guesser, +50 per correct
 *      guesser for the picker), then shows round standings.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededRng, stringSeed } from "../../utils/rng";
import {
  FALLBACK_PROMPTS,
  FLY_IN_MS,
  HUNT_DEFAULT_SECS,
  PROMPT_PHASE_MS,
  REVEAL_PER_SPOT_MS,
  ROUND_SUMMARY_MS,
  STOCK_LOCATIONS,
  clampHuntSecs,
  dealPromptsDerangement,
  guessPhaseMsFor,
  pickFallbackPrompts,
  pickFallbackStockSpot,
  sanitizePromptText,
  scoreStreetMatchRound,
  seededShuffle,
  validateSpotInput,
  type RoundPrompt,
  type RoundScoreResult,
  type RoundSpotEntry,
  type StreetSpot,
} from "./streetMatchLogic";

type SubStage =
  | "idle"
  | "prompt"
  | "hunt"
  | "fly_in"
  | "guess"
  | "reveal"
  | "summary";

interface PublicPromptChoice {
  promptId: string;
  text: string;
}

interface StandingsEntry {
  playerId: string;
  playerName: string;
  roundPoints: number;
  total: number;
  rank: number;
}

export default class StreetMatchGame extends BaseGame {
  // ── Required static metadata ───────────────────────────────────────────────
  static override requiresTV = true;
  static override supportsBracket = false;
  static override minPlayers = 4;
  static override maxPlayers = 10;
  static override defaultRoundCount = 1;
  static override minRounds = 1;
  static override maxRounds = 3;
  static override defaultTimeLimitSecs = HUNT_DEFAULT_SECS;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  // ── Per-round state ────────────────────────────────────────────────────────
  private stage: SubStage = "idle";
  private stageStartedAt = 0;
  private stageDurationMs = 0;
  private currentRoundNumber = 1;

  /** Stable name lookup for participants in this round (survives drops). */
  private playerNames = new Map<string, string>();
  /** Prompt text submitted by authorId during stage "prompt". */
  private submittedPrompts = new Map<string, string>();
  /** Finalized prompts for the round. */
  private roundPrompts: RoundPrompt[] = [];
  /** Shuffled prompt choices shown during guessing (no author info). */
  private promptChoices: PublicPromptChoice[] = [];
  /** receiverId → assigned RoundPrompt (guaranteed authorId !== receiverId). */
  private assignments = new Map<string, RoundPrompt>();
  /** pickerId → latest previewed spot (auto-locked on timeout if not submitted). */
  private spotPreviews = new Map<string, StreetSpot>();
  /** pickerId → locked-in spot. */
  private submittedSpots = new Map<string, StreetSpot>();
  /** Shuffled spot entries presented during Tour & Guess. */
  private spotEntries: RoundSpotEntry[] = [];
  /** Active spot index during fly_in / guess / reveal. */
  private activeSpotIndex = -1;
  /** spotId → (guesserId → guessedPromptId). */
  private guessesBySpot = new Map<string, Map<string, string>>();
  /** Computed score result for reveal/summary and scoreRound(). */
  private roundScore: RoundScoreResult | null = null;
  /** Cached prompt texts used across earlier rounds of this game. */
  private usedFallbackPrompts = new Set<string>();
  /** Cached stock image IDs used across earlier rounds of this game. */
  private usedStockIds = new Set<string>();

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
    this.usedFallbackPrompts.clear();
    this.usedStockIds.clear();
    this._resetRoundState();
  }

  private _resetRoundState(): void {
    this.stage = "idle";
    this.stageStartedAt = 0;
    this.stageDurationMs = 0;
    this.playerNames.clear();
    this.submittedPrompts.clear();
    this.roundPrompts = [];
    this.promptChoices = [];
    this.assignments.clear();
    this.spotPreviews.clear();
    this.submittedSpots.clear();
    this.spotEntries = [];
    this.activeSpotIndex = -1;
    this.guessesBySpot.clear();
    this.roundScore = null;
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

  private _buildStockCataloguePayload() {
    return STOCK_LOCATIONS.map((loc) => ({
      id: loc.id,
      placeLabel: loc.placeLabel,
      caption: loc.caption,
      lat: loc.lat,
      lng: loc.lng,
      scene: loc.scene,
      tags: [...loc.tags],
      steps: loc.steps.map((s) => ({ ...s })),
    }));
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
      // Poll handles disconnected players whose wait-tolerance window expires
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

  private _countProgress(submitted: ReadonlyMap<string, unknown>, excludeId?: string): { done: number; total: number } {
    const active = [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p) && p.id !== excludeId,
    );
    const total = Math.max(active.length, submitted.size);
    const done = submitted.size;
    return { done, total };
  }

  protected override async runRound(round: number): Promise<void> {
    this._resetRoundState();
    this.currentRoundNumber = round;
    const totalRounds = this.room.state.gameConfig.roundCount;
    const practice = this.isPracticeRoundNow();

    const participants = this._snapshotActivePlayers();
    if (participants.length < 2) {
      this.broadcast("sm_round_skipped", { reason: "Not enough active players to play Street Match." });
      await this.delay(2500);
      return;
    }

    const roundSeedBase = `${this.seedPrefix}:${this.roundSeedKey(round)}`;

    // ── STAGE 1: Prompt Writing ──────────────────────────────────────────────
    const promptDurationMs = this.scaleTimerMs(PROMPT_PHASE_MS);
    this._setStage("prompt", promptDurationMs);
    const inspireRng = seededRng(stringSeed(`${roundSeedBase}:inspire`));
    const shuffledInspire = seededShuffle(FALLBACK_PROMPTS, inspireRng);

    const promptProgress = this._countProgress(this.submittedPrompts);
    this.broadcast("sm_prompt_start", {
      round,
      totalRounds,
      practice,
      durationMs: promptDurationMs,
      serverTimestamp: this.stageStartedAt,
      submitted: promptProgress.done,
      total: promptProgress.total,
      inspirePrompts: shuffledInspire.slice(0, 12),
    });

    await this._waitForStage(promptDurationMs, () => this._allBlockingSubmitted(this.submittedPrompts));
    if (this.isCancelled()) return;

    // Finalize prompts for everyone still active (plus anyone who already submitted)
    const promptOrderRng = seededRng(stringSeed(`${roundSeedBase}:fallback-prompts`));
    const currentActive = this._snapshotActivePlayers();
    const promptAuthors = new Map<string, string>();
    for (const p of currentActive) promptAuthors.set(p.id, p.name);
    for (const id of this.submittedPrompts.keys()) {
      if (!promptAuthors.has(id)) {
        promptAuthors.set(id, this.playerNames.get(id) ?? "Player");
      }
    }

    const existingTexts = new Set<string>([
      ...this.usedFallbackPrompts,
      ...this.submittedPrompts.values(),
    ]);
    const missingAuthors = [...promptAuthors.keys()].filter((id) => !this.submittedPrompts.has(id));
    const autoPrompts = pickFallbackPrompts(missingAuthors.length, promptOrderRng, existingTexts);

    let promptSeq = 1;
    let autoIdx = 0;
    this.roundPrompts = [];
    for (const [authorId, authorName] of promptAuthors.entries()) {
      const submittedText = this.submittedPrompts.get(authorId);
      const autoText = autoPrompts[autoIdx] ?? FALLBACK_PROMPTS[autoIdx % FALLBACK_PROMPTS.length];
      if (!submittedText) {
        autoIdx++;
        this.usedFallbackPrompts.add(autoText);
      }
      this.roundPrompts.push({
        promptId: `p-${round}-${promptSeq++}`,
        authorId,
        authorName,
        text: submittedText ?? autoText,
        autoGenerated: !submittedText,
      });
    }

    if (this.roundPrompts.length < 2) {
      this.broadcast("sm_round_skipped", { reason: "Not enough prompts to continue." });
      await this.delay(2500);
      return;
    }

    // ── STAGE 2: Derangement Deal ────────────────────────────────────────────
    const dealRng = seededRng(stringSeed(`${roundSeedBase}:deal`));
    this.assignments = dealPromptsDerangement(this.roundPrompts, dealRng);

    // ── STAGE 3: Hunt & Frame ────────────────────────────────────────────────
    const huntSecs = clampHuntSecs(this.room.state.gameConfig.timeLimitSecs);
    const huntDurationMs = this.scaleTimerMs(huntSecs * 1000);
    this._setStage("hunt", huntDurationMs);

    const mapillaryToken = this.getMapillaryToken();
    const stockLocations = this._buildStockCataloguePayload();
    const huntProgress = this._countProgress(this.submittedSpots);

    // Broadcast shared hunt info to TVs
    this.sendToViewScreens("sm_hunt_start", {
      round,
      totalRounds,
      practice,
      durationMs: huntDurationMs,
      serverTimestamp: this.stageStartedAt,
      submitted: huntProgress.done,
      total: huntProgress.total,
      mapillaryToken,
      hasMapillary: mapillaryToken !== null,
      stockLocations,
    });

    // Send each player their secret assigned prompt
    for (const client of this.room.clients as Iterable<Client>) {
      if (this.isViewScreenClient(client)) continue;
      const assigned = this.assignments.get(client.sessionId);
      this.send(client.sessionId, "sm_hunt_start", {
        round,
        totalRounds,
        practice,
        durationMs: huntDurationMs,
        serverTimestamp: this.stageStartedAt,
        submitted: huntProgress.done,
        total: huntProgress.total,
        assignedPrompt: assigned ? { promptId: assigned.promptId, text: assigned.text } : null,
        mapillaryToken,
        hasMapillary: mapillaryToken !== null,
        stockLocations,
      });
    }

    await this._waitForStage(huntDurationMs, () => this._allBlockingSubmitted(this.submittedSpots));
    if (this.isCancelled()) return;

    // Auto-lock any live previews for players who didn't tap Lock In before time ran out;
    // if a player still has no spot, assign a fallback stock location so their prompt stays in play.
    const fallbackSpotRng = seededRng(stringSeed(`${roundSeedBase}:fallback-spots`));
    const roundUsedStockIds = new Set<string>(this.usedStockIds);
    for (const spot of this.submittedSpots.values()) {
      if (spot.provider === "stock") roundUsedStockIds.add(spot.imageId);
    }

    const finalEntries: RoundSpotEntry[] = [];
    for (const [pickerId, assignedPrompt] of this.assignments.entries()) {
      let spot = this.submittedSpots.get(pickerId) ?? this.spotPreviews.get(pickerId);
      const pickerState = this.room.state.players.get(pickerId);
      // Only auto-fill for players who are still active (or already previewed/submitted)
      if (!spot && this.isPlayerActive(pickerState)) {
        spot = pickFallbackStockSpot(fallbackSpotRng, roundUsedStockIds);
        roundUsedStockIds.add(spot.imageId);
      }
      if (!spot) continue;
      if (spot.provider === "stock") {
        this.usedStockIds.add(spot.imageId);
      }
      finalEntries.push({
        spotIndex: 0,
        spotId: `s-${round}-${finalEntries.length + 1}`,
        pickerId,
        pickerName: this.playerNames.get(pickerId) ?? pickerState?.name ?? "Player",
        promptId: assignedPrompt.promptId,
        spot,
      });
    }

    if (finalEntries.length < 2) {
      this.broadcast("sm_round_skipped", { reason: "Not enough locations were submitted this round." });
      await this.delay(2500);
      return;
    }

    // Shuffle spot presentation order and prompt choice list independently
    const spotOrderRng = seededRng(stringSeed(`${roundSeedBase}:spot-order`));
    this.spotEntries = seededShuffle(finalEntries, spotOrderRng).map((entry, idx) => ({
      ...entry,
      spotIndex: idx,
    }));

    // Only include prompts that correspond to an actual spot in this round's tour
    const activePromptIds = new Set(this.spotEntries.map((e) => e.promptId));
    const choiceRng = seededRng(stringSeed(`${roundSeedBase}:prompt-choices`));
    this.promptChoices = seededShuffle(
      this.roundPrompts
        .filter((p) => activePromptIds.has(p.promptId))
        .map((p) => ({ promptId: p.promptId, text: p.text })),
      choiceRng,
    );

    // ── STAGE 4: TV Tour & Guessing (one spot at a time) ─────────────────────
    for (let i = 0; i < this.spotEntries.length; i++) {
      if (this.isCancelled()) return;
      const entry = this.spotEntries[i];
      this.activeSpotIndex = i;
      const spotGuesses = new Map<string, string>();
      this.guessesBySpot.set(entry.spotId, spotGuesses);

      // 4a. Fly-in beat: TV zooms from world view into the pin
      this._setStage("fly_in", FLY_IN_MS);
      this.broadcast("sm_spot_fly_in", {
        round,
        totalRounds,
        practice,
        spotIndex: i,
        spotCount: this.spotEntries.length,
        spotId: entry.spotId,
        spot: entry.spot,
        durationMs: FLY_IN_MS,
        serverTimestamp: this.stageStartedAt,
        mapillaryToken,
        stockLocations,
      });
      await this.delay(FLY_IN_MS);
      if (this.isCancelled()) return;

      // 4b. Spotlight & Guess beat
      const guessDurationMs = this.scaleTimerMs(guessPhaseMsFor(this.promptChoices.length));
      this._setStage("guess", guessDurationMs);
      const guessProgress = this._countProgress(spotGuesses, entry.pickerId);

      // TV receives display-only payload (no picker identity, no answers)
      this.sendToViewScreens("sm_spot_guess_start", {
        round,
        totalRounds,
        practice,
        spotIndex: i,
        spotCount: this.spotEntries.length,
        spotId: entry.spotId,
        spot: entry.spot,
        prompts: this.promptChoices,
        durationMs: guessDurationMs,
        serverTimestamp: this.stageStartedAt,
        guessed: guessProgress.done,
        totalGuessers: guessProgress.total,
        mapillaryToken,
        stockLocations,
      });

      // Each phone receives the choices + whether they are the spot picker + their prior picks
      for (const client of this.room.clients as Iterable<Client>) {
        if (this.isViewScreenClient(client)) continue;
        this.send(client.sessionId, "sm_spot_guess_start", {
          round,
          totalRounds,
          practice,
          spotIndex: i,
          spotCount: this.spotEntries.length,
          spotId: entry.spotId,
          spot: entry.spot,
          prompts: this.promptChoices,
          isPicker: client.sessionId === entry.pickerId,
          previousPicks: this._getPlayerPreviousPicks(client.sessionId),
          durationMs: guessDurationMs,
          serverTimestamp: this.stageStartedAt,
          guessed: guessProgress.done,
          totalGuessers: guessProgress.total,
        });
      }

      await this._waitForStage(guessDurationMs, () => this._allBlockingSubmitted(spotGuesses, entry.pickerId));
      if (this.isCancelled()) return;
    }

    // ── STAGE 5: Reveal & Results ────────────────────────────────────────────
    // Refresh player names in case anyone reconnected
    for (const [id, p] of this.room.state.players.entries()) {
      this.playerNames.set(id, p.name);
    }

    this.roundScore = scoreStreetMatchRound(
      this.spotEntries,
      this.roundPrompts,
      this.guessesBySpot,
      this.playerNames,
    );

    for (let i = 0; i < this.roundScore.reveals.length; i++) {
      if (this.isCancelled()) return;
      this.activeSpotIndex = i;
      this._setStage("reveal", REVEAL_PER_SPOT_MS);
      const reveal = this.roundScore.reveals[i];
      this.broadcast("sm_reveal_spot", {
        round,
        totalRounds,
        practice,
        revealIndex: i,
        revealCount: this.roundScore.reveals.length,
        reveal,
        durationMs: REVEAL_PER_SPOT_MS,
        serverTimestamp: this.stageStartedAt,
        mapillaryToken,
        stockLocations,
      });
      await this.delay(REVEAL_PER_SPOT_MS);
    }
    if (this.isCancelled()) return;

    this._setStage("summary", ROUND_SUMMARY_MS);
    const standings = this._buildStandings(practice);
    this.broadcast("sm_round_result", {
      round,
      totalRounds,
      practice,
      reveals: this.roundScore.reveals,
      roundPoints: this.roundScore.roundPoints,
      standings,
      durationMs: ROUND_SUMMARY_MS,
      serverTimestamp: this.stageStartedAt,
    });
    await this.delay(ROUND_SUMMARY_MS);
  }

  private _getPlayerPreviousPicks(playerId: string): Record<string, number[]> {
    // promptId -> list of 1-based spot numbers where this player picked that prompt
    const map: Record<string, number[]> = {};
    for (const entry of this.spotEntries) {
      const guesses = this.guessesBySpot.get(entry.spotId);
      if (!guesses) continue;
      const picked = guesses.get(playerId);
      if (!picked) continue;
      if (!map[picked]) map[picked] = [];
      map[picked].push(entry.spotIndex + 1);
    }
    return map;
  }

  private _buildStandings(practice: boolean): StandingsEntry[] {
    const entries: StandingsEntry[] = [];
    const seen = new Set<string>();
    const add = (playerId: string, playerName: string, currentTotal: number) => {
      if (seen.has(playerId)) return;
      seen.add(playerId);
      const rp = practice ? 0 : (this.roundScore?.roundPoints[playerId] ?? 0);
      entries.push({
        playerId,
        playerName,
        roundPoints: rp,
        total: currentTotal + rp,
        rank: 1,
      });
    };

    for (const [id, p] of this.room.state.players.entries()) {
      add(id, p.name, p.score);
    }
    for (const [id, name] of this.playerNames.entries()) {
      if (!seen.has(id)) add(id, name, 0);
    }

    entries.sort((a, b) => b.total - a.total || b.roundPoints - a.roundPoints || a.playerName.localeCompare(b.playerName));
    let rank = 1;
    for (let i = 0; i < entries.length; i++) {
      if (i > 0 && entries[i].total < entries[i - 1].total) {
        rank = i + 1;
      }
      entries[i].rank = rank;
    }
    return entries;
  }

  protected override scoreRound(_round: number): void {
    if (this.isPracticeRoundNow() || !this.roundScore) return;
    for (const [playerId, pts] of Object.entries(this.roundScore.roundPoints)) {
      if (pts > 0) {
        this.awardPoints(playerId, pts);
      }
    }
  }

  override handleInput(client: Client, data: unknown): void {
    if (this.room.state.phase !== "in_round") return;
    if (!data || typeof data !== "object") return;
    const player = this.room.state.players.get(client.sessionId);
    if (!this.isPlayerActive(player)) return;

    const input = data as Record<string, unknown>;
    const action = typeof input.action === "string" ? input.action : "";

    if (action === "submit_prompt") {
      if (this.stage !== "prompt") return;
      if (this.submittedPrompts.has(client.sessionId)) return;

      const text = sanitizePromptText(input.text);
      if (!text) {
        this.send(client.sessionId, "sm_prompt_rejected", {
          reason: "Prompt must be at least 3 characters.",
        });
        return;
      }

      this.playerNames.set(client.sessionId, player!.name);
      this.submittedPrompts.set(client.sessionId, text);
      this.send(client.sessionId, "sm_prompt_confirmed", { text });
      const progress = this._countProgress(this.submittedPrompts);
      this.broadcast("sm_prompt_progress", { submitted: progress.done, total: progress.total });
      this._checkActiveGate();
      return;
    }

    if (action === "preview_spot") {
      if (this.stage !== "hunt") return;
      if (this.submittedSpots.has(client.sessionId)) return;
      if (!this.assignments.has(client.sessionId)) return;

      const validated = validateSpotInput(input.spot, this.isMapillaryEnabled());
      if (!validated.ok) return;
      this.spotPreviews.set(client.sessionId, validated.spot);
      return;
    }

    if (action === "submit_spot") {
      if (this.stage !== "hunt") return;
      if (this.submittedSpots.has(client.sessionId)) return;
      if (!this.assignments.has(client.sessionId)) {
        this.send(client.sessionId, "sm_spot_rejected", { reason: "You do not have an assigned prompt this round." });
        return;
      }

      const validated = validateSpotInput(input.spot, this.isMapillaryEnabled());
      if (!validated.ok) {
        this.send(client.sessionId, "sm_spot_rejected", { reason: validated.reason });
        return;
      }

      this.playerNames.set(client.sessionId, player!.name);
      this.submittedSpots.set(client.sessionId, validated.spot);
      this.spotPreviews.set(client.sessionId, validated.spot);
      this.send(client.sessionId, "sm_spot_confirmed", { spot: validated.spot });
      const progress = this._countProgress(this.submittedSpots);
      this.broadcast("sm_hunt_progress", { submitted: progress.done, total: progress.total });
      this._checkActiveGate();
      return;
    }

    if (action === "submit_guess") {
      if (this.stage !== "guess") return;
      const entry = this.spotEntries[this.activeSpotIndex];
      if (!entry) return;

      const spotId = typeof input.spotId === "string" ? input.spotId : "";
      const promptId = typeof input.promptId === "string" ? input.promptId : "";

      if (spotId !== entry.spotId) {
        this.send(client.sessionId, "sm_guess_rejected", { reason: "That location is no longer active." });
        return;
      }
      if (client.sessionId === entry.pickerId) {
        this.send(client.sessionId, "sm_guess_rejected", { reason: "You can't guess on your own location." });
        return;
      }
      const validPrompt = this.promptChoices.some((p) => p.promptId === promptId);
      if (!validPrompt) {
        this.send(client.sessionId, "sm_guess_rejected", { reason: "Invalid prompt selection." });
        return;
      }

      let spotGuesses = this.guessesBySpot.get(entry.spotId);
      if (!spotGuesses) {
        spotGuesses = new Map<string, string>();
        this.guessesBySpot.set(entry.spotId, spotGuesses);
      }
      if (spotGuesses.has(client.sessionId)) return;

      this.playerNames.set(client.sessionId, player!.name);
      spotGuesses.set(client.sessionId, promptId);
      this.send(client.sessionId, "sm_guess_confirmed", { spotId, promptId });

      const progress = this._countProgress(spotGuesses, entry.pickerId);
      this.broadcast("sm_guess_progress", {
        spotId,
        guessed: progress.done,
        totalGuessers: progress.total,
      });
      this._checkActiveGate();
    }
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    const migrateMap = <V>(map: Map<string, V>) => {
      if (!map.has(oldId)) return;
      const val = map.get(oldId)!;
      map.delete(oldId);
      map.set(newId, val);
    };

    migrateMap(this.playerNames);
    const livePlayer = this.room.state.players.get(newId);
    if (livePlayer) this.playerNames.set(newId, livePlayer.name);

    migrateMap(this.submittedPrompts);
    migrateMap(this.assignments);
    migrateMap(this.spotPreviews);
    migrateMap(this.submittedSpots);

    for (const p of this.roundPrompts) {
      if (p.authorId === oldId) {
        p.authorId = newId;
        if (livePlayer) p.authorName = livePlayer.name;
      }
    }
    for (const e of this.spotEntries) {
      if (e.pickerId === oldId) {
        e.pickerId = newId;
        if (livePlayer) e.pickerName = livePlayer.name;
      }
    }
    for (const guesses of this.guessesBySpot.values()) {
      migrateMap(guesses);
    }
    if (this.roundScore) {
      if (Object.prototype.hasOwnProperty.call(this.roundScore.roundPoints, oldId)) {
        this.roundScore.roundPoints[newId] = this.roundScore.roundPoints[oldId];
        delete this.roundScore.roundPoints[oldId];
      }
      for (const r of this.roundScore.reveals) {
        if (r.pickerId === oldId) r.pickerId = newId;
        if (r.authorId === oldId) r.authorId = newId;
        for (const cg of r.correctGuessers) {
          if (cg.playerId === oldId) cg.playerId = newId;
        }
        for (const wg of r.wrongGuessers) {
          if (wg.playerId === oldId) wg.playerId = newId;
        }
      }
    }
  }

  override onPlayerDropped(_sessionId: string): void {
    // Re-evaluate wait gates so remaining active players don't wait on a dropped player
    this._checkActiveGate();
  }

  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || this.stage === "idle") return;

    const elapsedMs = Math.max(0, Date.now() - this.stageStartedAt);
    const totalRounds = this.room.state.gameConfig.roundCount;
    const practice = this.isPracticeRoundNow();
    const isTV = this.isViewScreenClient(client);
    const mapillaryToken = this.getMapillaryToken();
    const stockLocations = this._buildStockCataloguePayload();

    if (this.stage === "prompt") {
      const progress = this._countProgress(this.submittedPrompts);
      const inspireRng = seededRng(stringSeed(`${this.seedPrefix}:${this.roundSeedKey(this.currentRoundNumber)}:inspire`));
      const shuffledInspire = seededShuffle(FALLBACK_PROMPTS, inspireRng);
      this.send(client.sessionId, "sm_prompt_start", {
        round: this.currentRoundNumber,
        totalRounds,
        practice,
        durationMs: this.stageDurationMs,
        elapsedMs,
        serverTimestamp: this.stageStartedAt,
        submitted: progress.done,
        total: progress.total,
        inspirePrompts: shuffledInspire.slice(0, 12),
      });
      if (!isTV && this.submittedPrompts.has(client.sessionId)) {
        this.send(client.sessionId, "sm_prompt_confirmed", {
          text: this.submittedPrompts.get(client.sessionId),
        });
      }
      return;
    }

    if (this.stage === "hunt") {
      const progress = this._countProgress(this.submittedSpots);
      const assigned = this.assignments.get(client.sessionId);
      this.send(client.sessionId, "sm_hunt_start", {
        round: this.currentRoundNumber,
        totalRounds,
        practice,
        durationMs: this.stageDurationMs,
        elapsedMs,
        serverTimestamp: this.stageStartedAt,
        submitted: progress.done,
        total: progress.total,
        assignedPrompt: !isTV && assigned ? { promptId: assigned.promptId, text: assigned.text } : null,
        mapillaryToken,
        hasMapillary: mapillaryToken !== null,
        stockLocations,
      });
      if (!isTV && this.submittedSpots.has(client.sessionId)) {
        this.send(client.sessionId, "sm_spot_confirmed", {
          spot: this.submittedSpots.get(client.sessionId),
        });
      }
      return;
    }

    if (this.stage === "fly_in") {
      const entry = this.spotEntries[this.activeSpotIndex];
      if (!entry) return;
      this.send(client.sessionId, "sm_spot_fly_in", {
        round: this.currentRoundNumber,
        totalRounds,
        practice,
        spotIndex: this.activeSpotIndex,
        spotCount: this.spotEntries.length,
        spotId: entry.spotId,
        spot: entry.spot,
        durationMs: this.stageDurationMs,
        elapsedMs,
        serverTimestamp: this.stageStartedAt,
        mapillaryToken,
        stockLocations,
      });
      return;
    }

    if (this.stage === "guess") {
      const entry = this.spotEntries[this.activeSpotIndex];
      if (!entry) return;
      const spotGuesses = this.guessesBySpot.get(entry.spotId) ?? new Map<string, string>();
      const progress = this._countProgress(spotGuesses, entry.pickerId);

      this.send(client.sessionId, "sm_spot_guess_start", {
        round: this.currentRoundNumber,
        totalRounds,
        practice,
        spotIndex: this.activeSpotIndex,
        spotCount: this.spotEntries.length,
        spotId: entry.spotId,
        spot: entry.spot,
        prompts: this.promptChoices,
        isPicker: !isTV && client.sessionId === entry.pickerId,
        previousPicks: isTV ? undefined : this._getPlayerPreviousPicks(client.sessionId),
        durationMs: this.stageDurationMs,
        elapsedMs,
        serverTimestamp: this.stageStartedAt,
        guessed: progress.done,
        totalGuessers: progress.total,
        mapillaryToken: isTV ? mapillaryToken : undefined,
        stockLocations: isTV ? stockLocations : undefined,
      });

      if (!isTV && spotGuesses.has(client.sessionId)) {
        this.send(client.sessionId, "sm_guess_confirmed", {
          spotId: entry.spotId,
          promptId: spotGuesses.get(client.sessionId),
        });
      }
      return;
    }

    if (this.stage === "reveal" && this.roundScore) {
      const reveal = this.roundScore.reveals[this.activeSpotIndex];
      if (!reveal) return;
      this.send(client.sessionId, "sm_reveal_spot", {
        round: this.currentRoundNumber,
        totalRounds,
        practice,
        revealIndex: this.activeSpotIndex,
        revealCount: this.roundScore.reveals.length,
        reveal,
        durationMs: this.stageDurationMs,
        elapsedMs,
        serverTimestamp: this.stageStartedAt,
        mapillaryToken,
        stockLocations,
      });
      return;
    }

    if (this.stage === "summary" && this.roundScore) {
      this.send(client.sessionId, "sm_round_result", {
        round: this.currentRoundNumber,
        totalRounds,
        practice,
        reveals: this.roundScore.reveals,
        roundPoints: this.roundScore.roundPoints,
        standings: this._buildStandings(practice),
        durationMs: this.stageDurationMs,
        elapsedMs,
        serverTimestamp: this.stageStartedAt,
      });
    }
  }

  override teardown(): void {
    super.teardown();
    this.activeGate?.finish();
    this.activeGate = null;
    this._resetRoundState();
  }
}
