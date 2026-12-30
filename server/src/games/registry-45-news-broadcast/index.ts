import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { fetchKlipyMedia, isKlipyConfigured } from "./klipyMedia";
import {
  BUFFERING_MAX_WAIT_MS,
  buildFallbackScript,
  buildSpokenText,
  captionsOnlyDurationMs,
  countHeadlineWords,
  LAST_CALL_MIN_PLAYERS,
  LAST_CALL_MS,
  searchStockMedia,
  stockMediaCatalogue,
  type SegmentPart,
  computeRoundPoints,
  createHeadlineAssignments,
  createPresentationOrder,
  DEFAULT_VOICE_PRESET_ID,
  FALLBACK_MEDIA_ENTRY,
  FALLBACK_VOICE_OPTIONS,
  type BroadcastSubmission,
  type HeadlineSubmission,
  type NormalizedMediaEntry,
  type TTSJobPriority,
  type VoiceOption,
  estimateSpeechMsFromNormalizedText,
  haveAllExpectedPlayersResponded,
  HEADLINE_SUBMISSION_DURATION_MS,
  MAX_PLAYERS,
  MIN_PLAYERS,
  mediaSelectionKey,
  normalizeHeadline,
  normalizeMediaEntry,
  normalizeScript,
  PARTICIPATION_POINTS,
  PRESENTATION_END_HOLD_MS,
  PRESENTATION_EXTRA_WAIT_MS,
  PRESENTATION_PREPARE_MS,
  SCRIPT_VOICE_DURATION_MS,
  GIF_SELECTION_DURATION_MS,
  LOGO_CREATION_DURATION_MS,
  resolveAllowedMedia,
  tallyBroadcastVotes,
  trimTextToSpeechBudget,
  validateSpokenTextWithinBudget,
  votingDurationMsFor,
  RESULTS_DISPLAY_MS,
  ASSIGNMENT_REVEAL_DURATION_MS,
  pickFallbackHeadline,
  MAX_SPOKEN_DURATION_MS,
} from "./newsBroadcastLogic";
import {
  createTTSJob,
  deleteRoomArtifacts,
  fetchAvailableVoices,
  getTTSJob,
  isTTSEnabled,
  releaseTTSJob,
  ttsAudioPath,
  updateTTSJobPriority,
} from "../../tts";
import { stringSeed } from "../../utils/rng";
import { VOICE_PREVIEW_RATE_MAX, VOICE_PREVIEW_RATE_WINDOW_MS, voicePreviewCache } from "./voicePreviews";

/** Shallow equality for progress payloads (primitives + arrays of primitives). */
function sameProgressPayload(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  for (const key of keys) {
    const x = a[key];
    const y = b[key];
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.length !== y.length) return false;
      for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
    } else if (x !== y) {
      return false;
    }
  }
  return true;
}

type Stage =
  | "headline_submission"
  | "assignment_reveal"
  | "script_voice_submission"
  | "gif_selection"
  | "logo_creation"
  | "buffering"
  | "presentation"
  | "voting"
  | "results";

interface BroadcastDraft {
  media: NormalizedMediaEntry | null;
  script: string;
  voicePresetId: string;
  voiceLabel: string;
  logoDesign: string;
  updatedAt: number;
}

interface SessionData {
  /**
   * oldId → newId for players who refreshed this round. Voting phones that
   * didn't refresh still hold the old id in their entry list.
   */
  idAliases: Map<string, string>;
  seed: number;
  roundId: string;
  stage: Stage;
  /** The absolute deadline (Date.now()) of the current stage, set when each
   * timed broadcast fires. `_sendSync` uses it so a refreshed phone gets a
   * live countdown instead of a dead screen (M21-style). */
  stageEndsAt: number;
  /** Mutable copy of the round-start playerIds; `onPlayerDropped` removes a
   * permanently-disconnected player and `onPlayerReconnected` re-keys a
   * refreshed one (G45-2) so wait gates never stall on a dead session id. */
  expectedPlayerIds: string[];
  voices: VoiceOption[];
  headlineDrafts: Map<string, string>;
  headlineSubmissions: Map<string, HeadlineSubmission>;
  headlineAssignments: Map<string, string>;
  assignedHeadlines: Map<string, string>;
  broadcastDrafts: Map<string, BroadcastDraft>;
  broadcastSubmissions: Map<string, BroadcastSubmission>;
  /** G45-3: every media entry the server itself returned from a search, by
   * `mediaSelectionKey`. Selections resolve to these canonical copies. */
  allowedMedia: Map<string, NormalizedMediaEntry>;
  scriptVoiceSubmitted: Set<string>;
  gifSelectedPlayers: Set<string>;
  logoSubmittedPlayers: Set<string>;
  submittedPlayers: Set<string>;
  votedPlayers: Set<string>;
  votes: Map<string, string>;
  presentationOrder: string[];
  currentPresentationIndex: number;
  cleanupRequested: boolean;
  /** G45-5: TTS job creations started by early script submissions. */
  pendingJobCreations: Set<Promise<void>>;
}

interface NewsBroadcastInput {
  action?: unknown;
  text?: unknown;
  script?: unknown;
  query?: unknown;
  targetId?: unknown;
  voicePresetId?: unknown;
  voiceLabel?: unknown;
  media?: unknown;
  logoDesign?: unknown;
}

/** Last stage-defining broadcast, replayed to (re)connecting phones and TVs. */
interface Snapshot {
  type: string;
  payload: Record<string, unknown>;
}

// 2.14: status polling lengthened (500→1000/750ms) AND windowed (only the
// next `TTS_STATUS_POLL_WINDOW` entries are polled) to cut the ~1,920-request
// polling storm during buffering.
const INITIAL_TTS_READY_POLL_MS = 1000;
const PRESENTATION_TTS_READY_POLL_MS = 750;
const TTS_STATUS_POLL_WINDOW = 2;
const TERMINAL_TTS_STATUSES = new Set<string>(["ready", "failed_final", "expired", "unavailable"]);

/** 2.19: create-job retry budget for a transient API timeout. */
const TTS_JOB_CREATE_ATTEMPTS = 3;
const TTS_JOB_CREATE_RETRY_DELAY_MS = 1000;

/** Bound on server-offered media remembered per round (search results). */
const MAX_ALLOWED_MEDIA_ENTRIES = 2_000;
const MAX_LOGO_DESIGN_LENGTH = 20_000;

/** Untrusted `game_input` field → string (or undefined when not a string). */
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

export default class NewsBroadcastGame extends BaseGame {
  static override requiresTV = true;
  static override supportsBracket = false;
  static override defaultRoundCount = 1;
  static override minRounds = 1;
  static override maxRounds = 1;
  /** GX-07: mirror the design / client catalog bounds (2–12). */
  static override minPlayers = MIN_PLAYERS;
  static override maxPlayers = MAX_PLAYERS;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = true;

  private session: SessionData | null = null;
  private pendingScores: Map<string, number> = new Map();
  /** GX-02 / G45-4: current stage broadcast + latest progress counter. */
  private stageSnapshot: Snapshot | null = null;
  private progressSnapshot: Snapshot | null = null;
  /** Perf: the progress counter last actually broadcast (not re-keyed on
   * reconnect), so an unchanged counter is not re-broadcast. */
  private lastProgressSent: Snapshot | null = null;
  /** Perf: one Klipy media search in flight per player (latest query wins). */
  private mediaSearches = new Map<string, { inFlight: boolean; pending: string | null }>();
  /** Cancellable sleeps: resolved (not leaked) on teardown so async work
   * re-checks `_live()` and exits instead of hanging forever (G45-1). */
  private sleepers = new Set<{ timer: ReturnType<typeof setTimeout>; resolve: () => void }>();
  /** Voice-preview request times per session id (rate limit). */
  private voicePreviewRequests = new Map<string, number[]>();

  protected override async onLoad(): Promise<void> {
    // GX-06: never reset `score` here — the room keeps cumulative playlist
    // scores and resets them itself when a fresh session starts.
    for (const player of this.room.state.players.values()) {
      player.isReady = false;
      player.isEliminated = false;
    }
  }

  /**
   * The whole creative flow takes ~8 minutes; a practice run would play it
   * twice. The lobby's practice toggle is ignored for this game.
   */
  protected override hasPracticeRound(): boolean {
    return false;
  }

  protected override async runRound(round: number): Promise<void> {
    // GX-03/GX-05: reset every per-round field synchronously, before the
    // first await, so practice data and the previous round never leak.
    this.pendingScores.clear();
    this.session = null;
    this.stageSnapshot = null;
    this.progressSnapshot = null;
    this.voicePreviewRequests.clear();
    this.lastProgressSent = null;
    this.mediaSearches.clear();

    const players = this._activePlayers();
    if (players.length < MIN_PLAYERS) {
      this._broadcastStage("round_skipped", { reason: `Need at least ${MIN_PLAYERS} connected players` });
      return;
    }

    // A practice round must not share TTS idempotency keys with round 1,
    // or round 1 would be served the practice round's audio (GX-05) — and
    // neither may a Play Again, which keeps the room id and session ids.
    const roundId = `run${this.runIndex}-${this.isPracticeRoundNow() ? `practice-${round}` : `round-${round}`}`;
    const playerIds = players.map((player) => player.id);
    const roundSeed = stringSeed(`${this.seedPrefix}:${roundId}:news:${playerIds.join(",")}`);
    // Voices are only needed at the script stage; fetch them in the
    // background instead of delaying the headline stage (and round-state
    // syncs) behind an up-to-8s API call.
    const voicesPromise = this._resolveVoices().catch(() => FALLBACK_VOICE_OPTIONS);

    const headlineDurationMs = this.scaleTimerMs(HEADLINE_SUBMISSION_DURATION_MS);
    const session: SessionData = {
      idAliases: new Map(),
      seed: roundSeed,
      roundId,
      stage: "headline_submission",
      stageEndsAt: Date.now() + headlineDurationMs,
      expectedPlayerIds: [...playerIds],
      voices: FALLBACK_VOICE_OPTIONS,
      headlineDrafts: new Map(),
      headlineSubmissions: new Map(),
      headlineAssignments: new Map(),
      assignedHeadlines: new Map(),
      broadcastDrafts: new Map(),
      broadcastSubmissions: new Map(),
      allowedMedia: new Map(),
      scriptVoiceSubmitted: new Set(),
      gifSelectedPlayers: new Set(),
      logoSubmittedPlayers: new Set(),
      submittedPlayers: new Set(),
      votedPlayers: new Set(),
      votes: new Map(),
      presentationOrder: createPresentationOrder(playerIds, roundSeed + 2),
      currentPresentationIndex: -1,
      cleanupRequested: false,
      pendingJobCreations: new Set(),
    };
    this.session = session;

    const ttsEnabled = isTTSEnabled();
    const headlineResponded = () => new Set(session.headlineSubmissions.keys());
    this._startStage(session, "headline_submission", "headline_submission_start", headlineDurationMs, {
      totalPlayers: playerIds.length,
    });
    await this._waitForResponses(session, () => this._allResponded(headlineResponded(), session), headlineDurationMs, headlineResponded);
    if (!this._live(session)) return;

    this._finalizeHeadlineSubmissions(session);

    this._assignHeadlines(session);
    this._startStage(session, "assignment_reveal", "headline_assignment_reveal", ASSIGNMENT_REVEAL_DURATION_MS, { ttsEnabled });
    await this._sleep(ASSIGNMENT_REVEAL_DURATION_MS);
    if (!this._live(session)) return;

    session.voices = await voicesPromise;
    if (!this._live(session)) return;

    const scriptVoiceDurationMs = this.scaleTimerMs(SCRIPT_VOICE_DURATION_MS);
    this._startStage(session, "script_voice_submission", "script_voice_submission_start", scriptVoiceDurationMs, {
      voices: session.voices,
      ttsEnabled,
      totalPlayers: session.expectedPlayerIds.length,
    });
    await this._waitForResponses(session, () => this._allResponded(session.scriptVoiceSubmitted, session), scriptVoiceDurationMs, () => session.scriptVoiceSubmitted);
    if (!this._live(session)) return;

    // Job creation keeps running in the background: the visual stage starts
    // now instead of after every TTS request settles (up to ~26 s on a slow
    // API). Buffering awaits whatever is still in flight.
    this._finalizeScriptVoiceSubmissions(session);

    const gifSelectionDurationMs = this.scaleTimerMs(GIF_SELECTION_DURATION_MS);
    this._startStage(session, "gif_selection", "gif_selection_start", gifSelectionDurationMs, {
      totalPlayers: session.expectedPlayerIds.length,
      ...this._mediaStagePayload(),
    });
    await this._waitForResponses(session, () => this._allResponded(session.gifSelectedPlayers, session), gifSelectionDurationMs, () => session.gifSelectedPlayers);
    if (!this._live(session)) return;
    this._finalizeGifSelections(session);

    const logoCreationDurationMs = this.scaleTimerMs(LOGO_CREATION_DURATION_MS);
    this._startStage(session, "logo_creation", "logo_creation_start", logoCreationDurationMs, {
      totalPlayers: session.expectedPlayerIds.length,
    });
    await this._waitForResponses(session, () => this._allResponded(session.logoSubmittedPlayers, session), logoCreationDurationMs, () => session.logoSubmittedPlayers);
    if (!this._live(session)) return;

    this._finalizeBroadcastSubmissions(session);

    const bufferingDeadline = Date.now() + BUFFERING_MAX_WAIT_MS;
    this._startStage(session, "buffering", "broadcast_buffering_start", BUFFERING_MAX_WAIT_MS, {
      targetReadyCount: Math.min(2, this._submittedEntryCountWithJobs(session)),
    });
    await this._awaitPendingJobCreations(session, bufferingDeadline);
    if (!this._live(session)) return;
    await this._refreshTTSStatusWindow(session, 0);
    if (!this._live(session)) return;
    await this._promoteUpcomingJobs(session, 0);
    if (!this._live(session)) return;
    await this._waitForInitialReady(session, bufferingDeadline);
    if (!this._live(session)) return;

    session.stage = "presentation";
    session.stageEndsAt = Date.now() + PRESENTATION_PREPARE_MS;
    for (let index = 0; index < session.presentationOrder.length; index++) {
      if (!this._live(session)) return;

      session.currentPresentationIndex = index;
      const playerId = session.presentationOrder[index];
      const entry = session.broadcastSubmissions.get(playerId);
      if (!entry) continue;

      await this._refreshTTSStatusWindow(session, index);
      if (!this._live(session)) return;
      await this._promoteUpcomingJobs(session, index);
      if (!this._live(session)) return;

      this._startStage(session, "presentation", "presentation_prepare", PRESENTATION_PREPARE_MS, {
        index,
        total: session.presentationOrder.length,
        upNext: {
          playerId: entry.playerId,
          playerName: entry.playerName,
          assignedHeadline: entry.assignedHeadline,
          logoDesign: entry.logoDesign,
        },
      });
      await this._sleep(PRESENTATION_PREPARE_MS);
      if (!this._live(session)) return;

      await this._waitForPresentationReady(session, entry);
      if (!this._live(session)) return;
      await this._refreshEntryTTSStatus(entry);
      if (!this._live(session)) return;

      const artifactReady = entry.ttsStatus === "ready" && !!entry.ttsJobId;
      // With audio the segment lasts as long as the read-out; captions-only,
      // the TV types the headline + script out at a reading pace.
      const presentationDurationMs = artifactReady
        ? Math.min(MAX_SPOKEN_DURATION_MS, Math.max(5_000, entry.audioDurationMs ?? entry.estimatedSpeechMs))
        : captionsOnlyDurationMs(entry.estimatedSpeechMs);

      this._startStage(session, "presentation", "presentation_start", presentationDurationMs, {
        index,
        total: session.presentationOrder.length,
        entry: {
          playerId: entry.playerId,
          playerName: entry.playerName,
          assignedHeadline: entry.assignedHeadline,
          script: entry.script,
          spokenText: entry.spokenText,
          headlineWordCount: entry.headlineWordCount ?? 0,
          voicePresetId: entry.voicePresetId,
          voiceLabel: entry.voiceLabel,
          selectedMedia: entry.selectedMedia,
          // 2.3 (explicit user request): the player's created logo never
          // appeared on air because it was omitted from this payload (logos
          // only showed in round_result).
          logoDesign: entry.logoDesign,
          estimatedSpeechMs: entry.estimatedSpeechMs,
          artifactJobId: artifactReady ? entry.ttsJobId : null,
          // Per-pod routing: the clip lives in this server's memory, so the
          // TV fetches it through this pod's public path (null: base URL).
          artifactPath: artifactReady && entry.ttsJobId ? ttsAudioPath(entry.ttsJobId) : null,
          artifactReady,
          captionsOnly: !artifactReady,
          ...this._creditsFor(session, entry),
        },
      });
      await this._sleep(presentationDurationMs + PRESENTATION_END_HOLD_MS);
      if (!this._live(session)) return;
      this.broadcast("presentation_end", { index, playerId: entry.playerId });
      this._releaseAiredClip(session, index, entry);
    }

    if (!this._live(session)) return;

    const votingEntries = session.presentationOrder
      .map((playerId) => session.broadcastSubmissions.get(playerId))
      .filter((entry): entry is BroadcastSubmission => Boolean(entry))
      .map((entry) => ({
        playerId: entry.playerId,
        playerName: entry.playerName,
        assignedHeadline: entry.assignedHeadline,
        selectedMedia: entry.selectedMedia,
        logoDesign: entry.logoDesign,
      }));

    const votingDurationMs = this.scaleTimerMs(votingDurationMsFor(votingEntries.length));
    this._startStage(session, "voting", "voting_start", votingDurationMs, {
      totalVoters: session.expectedPlayerIds.length,
      entries: votingEntries,
    });
    await this._waitForResponses(session, () => this._allResponded(session.votedPlayers, session), votingDurationMs);
    if (!this._live(session)) return;

    const orderedSubmissions = session.presentationOrder
      .map((playerId) => session.broadcastSubmissions.get(playerId))
      .filter((entry): entry is BroadcastSubmission => Boolean(entry));
    const results = tallyBroadcastVotes(orderedSubmissions, session.votes);
    const points = computeRoundPoints(results);
    for (const [playerId, score] of points.entries()) {
      this.pendingScores.set(playerId, (this.pendingScores.get(playerId) ?? 0) + score);
    }

    // winners[] covers all tied winners; `winner` stays for backward compat
    // (both client screens already derive the display from entries[].isWinner).
    const winners = results.filter((entry) => entry.isWinner).map((entry) => entry.playerId);
    const winner = winners[0] ?? null;
    session.stage = "results";
    session.stageEndsAt = Date.now() + RESULTS_DISPLAY_MS;
    this._broadcastStage("round_result", {
      winner,
      winners,
      scores: Object.fromEntries(points),
      entries: results.map((entry) => ({ ...entry, ...this._creditsFor(session, entry) })),
      presentationOrder: session.presentationOrder,
      totalVotes: session.votes.size,
      participationPoints: PARTICIPATION_POINTS,
    });
    await this._sleep(RESULTS_DISPLAY_MS);
    if (!this._live(session)) return;
    await this._deleteRoomArtifactsIfNeeded();
  }

  protected override scoreRound(_round: number): void {
    for (const [playerId, points] of this.pendingScores.entries()) {
      const player = this.room.state.players.get(playerId);
      if (player) player.score += points;
    }
    this.pendingScores.clear();
  }

  override handleInput(client: Client, data: unknown): void {
    const input = data as NewsBroadcastInput;
    if (!input || typeof input.action !== "string" || !this.session) return;

    switch (input.action) {
      case "nb_request_sync":
        // Legacy phone resync request — same path as `request_round_state`.
        this.requestRoundStateSync(client);
        return;
      case "nb_headline_draft":
        this._handleHeadlineDraft(client.sessionId, asString(input.text) ?? "");
        return;
      case "nb_submit_headline":
        this._handleHeadlineSubmit(client.sessionId, asString(input.text) ?? "");
        return;
      case "nb_search_media":
        this._detach(this._handleMediaSearch(client.sessionId, asString(input.query) ?? ""), "media search");
        return;
      case "nb_draft_broadcast":
        this._handleBroadcastDraft(client.sessionId, input);
        return;
      case "nb_submit_script_voice":
        this._detach(this._handleScriptVoiceSubmit(client.sessionId, input), "script submission");
        return;
      case "nb_select_gif":
        this._handleGifSelect(client.sessionId, input);
        return;
      case "nb_submit_logo":
        this._handleLogoSubmit(client.sessionId, input);
        return;
      case "nb_vote":
        this._handleVote(client.sessionId, asString(input.targetId) ?? "");
        return;
      case "nb_preview_voice":
        // Previews play on the phone only; a display never asks for one.
        if (this.isViewScreenClient(client)) return;
        this._detach(this._handleVoicePreview(client.sessionId, asString(input.voicePresetId) ?? ""), "voice preview");
        return;
    }
  }

  override teardown(): void {
    super.teardown();
    this._detach(this._deleteRoomArtifactsIfNeeded(), "artifact cleanup");
    this.session = null;
    this.stageSnapshot = null;
    this.progressSnapshot = null;
    this.lastProgressSent = null;
    this.mediaSearches.clear();
    this.pendingScores.clear();
    this.voicePreviewRequests.clear();
    // Wake every pending sleep so in-flight async work observes `_live()`
    // === false and exits, instead of awaiting a cleared timer forever.
    for (const sleeper of this.sleepers) {
      clearTimeout(sleeper.timer);
      sleeper.resolve();
    }
    this.sleepers.clear();
  }

  /**
   * GX-02 / G45-4: send the current stage snapshot (with the remaining time
   * recomputed) plus the latest progress counter to a (re)connecting client.
   * TVs get only the shared display data; phones additionally get their
   * private `news_broadcast_sync` (drafts, submitted flags, their vote).
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round") return;
    const stage = this.stageSnapshot;
    if (!stage) return;
    client.send(stage.type, this._replayPayload(stage));
    if (this.progressSnapshot) client.send(this.progressSnapshot.type, { ...this.progressSnapshot.payload });
    if (!this.isViewScreenClient(client)) this._sendSync(client);
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    // A refresh must not reset the preview rate limit.
    this._moveMapValue(this.voicePreviewRequests, oldId, newId);
    if (this.pendingScores.has(oldId)) {
      const points = this.pendingScores.get(oldId) ?? 0;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, (this.pendingScores.get(newId) ?? 0) + points);
    }
    if (this.stageSnapshot) this.stageSnapshot = replaceIdDeep(this.stageSnapshot, oldId, newId);
    if (this.progressSnapshot) {
      this.progressSnapshot = replaceIdDeep(this.progressSnapshot, oldId, newId);
      // The TV marks who has turned in by id: tell it the player's new one.
      this.broadcast(this.progressSnapshot.type, { ...this.progressSnapshot.payload });
    }

    const session = this.session;
    if (!session) return;
    // G45-2: without this, every remaining stage waited its full timeout on
    // the refreshed player's dead session id.
    session.expectedPlayerIds = session.expectedPlayerIds.map((id) => (id === oldId ? newId : id));
    session.idAliases.set(oldId, newId);
    for (const [from, to] of session.idAliases) {
      if (to === oldId) session.idAliases.set(from, newId);
    }

    this._moveMapValue(session.headlineDrafts, oldId, newId);
    this._moveMapValue(session.headlineSubmissions, oldId, newId, (submission) => {
      submission.playerId = newId;
      return submission;
    });
    this._moveMapValue(session.headlineAssignments, oldId, newId);
    this._moveMapValue(session.assignedHeadlines, oldId, newId);
    this._moveMapValue(session.broadcastDrafts, oldId, newId);
    // Mutate in place: an in-flight TTS job creation holds this object and
    // writes `ttsJobId` onto it when the API answers.
    this._moveMapValue(session.broadcastSubmissions, oldId, newId, (submission) => {
      submission.playerId = newId;
      submission.playerName = this.room.state.players.get(newId)?.name ?? submission.playerName;
      return submission;
    });
    this._moveSetValue(session.scriptVoiceSubmitted, oldId, newId);
    this._moveSetValue(session.gifSelectedPlayers, oldId, newId);
    this._moveSetValue(session.logoSubmittedPlayers, oldId, newId);
    this._moveSetValue(session.submittedPlayers, oldId, newId);
    this._moveSetValue(session.votedPlayers, oldId, newId);

    if (session.votes.has(oldId)) {
      const target = session.votes.get(oldId) ?? "";
      session.votes.delete(oldId);
      session.votes.set(newId, target === oldId ? newId : target);
    }
    for (const [voterId, targetId] of [...session.votes.entries()]) {
      if (targetId === oldId) session.votes.set(voterId, newId);
    }
    session.presentationOrder = session.presentationOrder.map((playerId) => playerId === oldId ? newId : playerId);
    for (const [playerId, sourceId] of [...session.headlineAssignments.entries()]) {
      if (sourceId === oldId) session.headlineAssignments.set(playerId, newId);
    }
  }

  override onPlayerDropped(sessionId: string): void {
    this.voicePreviewRequests.delete(sessionId);
    const session = this.session;
    if (!session) return;
    // Stop wait gates from stalling on a session that can never respond.
    session.expectedPlayerIds = session.expectedPlayerIds.filter((id) => id !== sessionId);

    session.headlineDrafts.delete(sessionId);
    session.headlineSubmissions.delete(sessionId);
    session.headlineAssignments.delete(sessionId);
    session.assignedHeadlines.delete(sessionId);
    session.broadcastDrafts.delete(sessionId);
    session.scriptVoiceSubmitted.delete(sessionId);
    session.gifSelectedPlayers.delete(sessionId);
    session.logoSubmittedPlayers.delete(sessionId);
    session.submittedPlayers.delete(sessionId);
    session.votedPlayers.delete(sessionId);
    session.votes.delete(sessionId);
  }

  // ── Lifecycle helpers ─────────────────────────────────────────────────────

  /** True while `session` is still the running round's session. */
  private _live(session: SessionData): boolean {
    return !this.isCancelled() && this.session === session;
  }

  /** Cancellable sleep — resolves early (instead of never) on teardown. */
  private _sleep(ms: number): Promise<void> {
    if (this.isCancelled()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const sleeper = {
        timer: setTimeout(() => {
          this.sleepers.delete(sleeper);
          resolve();
        }, ms),
        resolve,
      };
      this.sleepers.add(sleeper);
    });
  }

  /** G45-1: fire-and-forget work must never surface as an unhandled rejection. */
  private _detach(work: Promise<unknown>, label: string): void {
    work.catch((error) => {
      console.error(`[NewsBroadcast] ${label} failed:`, error);
    });
  }

  private _startStage(
    session: SessionData,
    stage: Stage,
    type: string,
    durationMs: number,
    payload: Record<string, unknown>,
  ): void {
    const now = Date.now();
    session.stage = stage;
    session.stageEndsAt = now + durationMs;
    this._broadcastStage(type, { ...payload, durationMs, serverTimestamp: now });
  }

  /** Broadcast a stage-defining message and remember it for resyncs. */
  private _broadcastStage(type: string, payload: Record<string, unknown>): void {
    this.stageSnapshot = { type, payload };
    this.progressSnapshot = null;
    this.lastProgressSent = null;
    this.broadcast(type, payload);
  }

  /** Broadcast a progress counter (submitted x/y, votes in) and remember it. */
  private _broadcastProgress(type: string, payload: Record<string, unknown>): void {
    this.progressSnapshot = { type, payload };
    // Perf: a resubmit (same headline/GIF/script again) leaves the counter
    // unchanged — every client already shows it, so skip the room broadcast.
    const last = this.lastProgressSent;
    if (last && last.type === type && sameProgressPayload(last.payload, payload)) return;
    this.lastProgressSent = { type, payload };
    this.broadcast(type, payload);
  }

  /** Re-time a stage snapshot for a client joining now (idempotent). */
  private _replayPayload(snapshot: Snapshot): Record<string, unknown> {
    const payload: Record<string, unknown> = { ...snapshot.payload, resync: true };
    const { durationMs, serverTimestamp } = snapshot.payload;
    if (typeof durationMs === "number" && typeof serverTimestamp === "number") {
      const now = Date.now();
      const remaining = Math.max(0, serverTimestamp + durationMs - now);
      payload.durationMs = remaining;
      payload.serverTimestamp = now;
      payload.elapsedMs = Math.max(0, now - serverTimestamp);
      // Don't restart a segment's audio during the post-segment hold.
      if (snapshot.type === "presentation_start" && remaining <= 0 && payload.entry && typeof payload.entry === "object") {
        payload.entry = { ...(payload.entry as Record<string, unknown>), artifactReady: false, captionsOnly: true, artifactJobId: null };
      }
    }
    return payload;
  }

  private _activePlayers() {
    return [...this.room.state.players.values()].filter((player) => this.isPlayerActive(player));
  }

  /** The round's players that still exist (dropped players are removed). */
  private _roundPlayers(session: SessionData) {
    return session.expectedPlayerIds
      .map((id) => this.room.state.players.get(id))
      .filter((player): player is NonNullable<typeof player> => Boolean(player));
  }

  /** Expected players a wait gate should still block on (wait tolerance). */
  private _waitIds(session: SessionData): string[] {
    return session.expectedPlayerIds.filter((id) => this.isPlayerBlockingWait(this.room.state.players.get(id)));
  }

  /**
   * Whether every blocking player has responded. With nobody blocking (all
   * away 15–30 s, still inside the reconnect grace) the stage is NOT
   * complete — `[].every()` used to end it at once with zero responses —
   * and the stage timeout applies, as in BaseGame.waitForAllReady.
   */
  private _allResponded(responded: ReadonlySet<string>, session: SessionData): boolean {
    const ids = this._waitIds(session);
    return ids.length > 0 && haveAllExpectedPlayersResponded(new Set(responded), ids);
  }

  private async _resolveVoices(): Promise<VoiceOption[]> {
    if (!isTTSEnabled()) return FALLBACK_VOICE_OPTIONS;
    const voices = await fetchAvailableVoices();
    return voices.length > 0 ? voices : FALLBACK_VOICE_OPTIONS;
  }

  /**
   * Wait until `isComplete()` or the stage times out. With `respondedIds`
   * (the creative stages), a room of 3+ where everyone but one producer has
   * turned in gets a "last call": the time left is cut to `LAST_CALL_MS`.
   */
  private async _waitForResponses(
    session: SessionData,
    isComplete: () => boolean,
    timeoutMs: number,
    respondedIds?: () => ReadonlySet<string>,
  ): Promise<void> {
    const lastCallMs = this.scaleTimerMs(LAST_CALL_MS);
    let deadline = Date.now() + timeoutMs;
    let lastCalled = false;
    while (this._live(session) && Date.now() < deadline) {
      if (isComplete()) return;
      if (respondedIds && !lastCalled && deadline - Date.now() > lastCallMs) {
        const waitIds = this._waitIds(session);
        const responded = respondedIds();
        const missing = waitIds.filter((id) => !responded.has(id)).length;
        if (waitIds.length >= LAST_CALL_MIN_PLAYERS && missing === 1) {
          lastCalled = true;
          deadline = Date.now() + lastCallMs;
          this._announceLastCall(session, lastCallMs);
        }
      }
      await this._sleep(250);
    }
  }

  /**
   * Cut the current stage's clock. A separate message (not a re-sent stage
   * start, which would wipe what phones have typed); the cached stage
   * snapshot is re-timed so a refresh shows the cut clock too.
   */
  private _announceLastCall(session: SessionData, durationMs: number): void {
    const now = Date.now();
    session.stageEndsAt = now + durationMs;
    if (this.stageSnapshot) {
      this.stageSnapshot = {
        type: this.stageSnapshot.type,
        payload: { ...this.stageSnapshot.payload, durationMs, serverTimestamp: now, lastCall: true },
      };
    }
    this.broadcast("stage_last_call", { stage: session.stage, durationMs, serverTimestamp: now });
  }

  /** Visual-stage extras: the stock clips and which search backs the box. */
  private _mediaStagePayload(): Record<string, unknown> {
    return {
      searchProvider: isKlipyConfigured() ? "klipy" : "stock",
      stockMedia: stockMediaCatalogue(),
      stockFrame: FALLBACK_MEDIA_ENTRY,
    };
  }

  /** Who wrote the headline a segment was built on, and what was filled in. */
  private _creditsFor(session: SessionData, entry: BroadcastSubmission): Record<string, unknown> {
    const authorId = session.headlineAssignments.get(entry.playerId) ?? "";
    const author = authorId ? this.room.state.players.get(authorId) : undefined;
    return {
      headlineAuthorId: authorId || null,
      headlineAuthorName: author?.name ?? null,
      headlineFromWire: session.headlineSubmissions.get(authorId)?.source === "wire",
      autoFiled: entry.autoFiled ?? [],
      standIns: entry.standIns ?? [],
    };
  }

  /** Tell a producer the newsroom filed part of their segment at the deadline. */
  private _notifyAutoFiled(playerId: string, part: SegmentPart | "headline", used: "draft" | "stand_in"): void {
    this.send(playerId, "nb_autofiled", { part, used });
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleHeadlineDraft(sessionId: string, text: string): void {
    if (!this.session || this.session.stage !== "headline_submission") return;
    this.session.headlineDrafts.set(sessionId, text.slice(0, 120));
  }

  private _handleHeadlineSubmit(sessionId: string, text: string): void {
    const session = this.session;
    if (!session || session.stage !== "headline_submission") return;
    const normalized = normalizeHeadline(text) ?? normalizeHeadline(session.headlineDrafts.get(sessionId) ?? "");
    if (!normalized) {
      this.send(sessionId, "headline_submission_rejected", { reason: "Write a headline with at least two words." });
      return;
    }

    session.headlineDrafts.set(sessionId, normalized);
    session.headlineSubmissions.set(sessionId, {
      playerId: sessionId,
      headline: normalized,
      submittedAt: Date.now(),
      source: "submitted",
    });
    this.send(sessionId, "headline_submission_confirmed", { headline: normalized });
    this._broadcastProgress("headline_submission_update", {
      submitted: session.headlineSubmissions.size,
      submittedIds: [...session.headlineSubmissions.keys()],
      total: this._activePlayers().length,
    });
  }

  private _finalizeHeadlineSubmissions(session: SessionData): void {
    for (const [index, player] of this._roundPlayers(session).entries()) {
      if (session.headlineSubmissions.has(player.id)) continue;
      const draft = normalizeHeadline(session.headlineDrafts.get(player.id) ?? "");
      session.headlineSubmissions.set(player.id, {
        playerId: player.id,
        headline: draft ?? pickFallbackHeadline(index, session.seed + 11),
        submittedAt: Date.now(),
        source: draft ? "draft" : "wire",
      });
      this._notifyAutoFiled(player.id, "headline", draft ? "draft" : "stand_in");
    }
  }

  private _assignHeadlines(session: SessionData): void {
    // G45-2: use the live (reconnect-migrated) id list, not the round-start one.
    const assignments = createHeadlineAssignments(session.expectedPlayerIds, session.seed + 21);
    session.headlineAssignments = assignments;
    for (const [playerId, sourcePlayerId] of assignments.entries()) {
      const sourceHeadline = session.headlineSubmissions.get(sourcePlayerId)?.headline ?? pickFallbackHeadline(0, session.seed + 31);
      session.assignedHeadlines.set(playerId, sourceHeadline);
      this.send(playerId, "headline_assigned", { headline: sourceHeadline });
    }
  }

  private async _handleMediaSearch(sessionId: string, query: string): Promise<void> {
    const session = this.session;
    if (!session || session.stage !== "gif_selection") return;
    const sanitized = query.trim().slice(0, 80);
    if (sanitized.length < 2) return;

    // No GIF service: the stock clips, straight away.
    if (!isKlipyConfigured()) {
      this._replyMediaSearch(session, sessionId, sanitized, []);
      return;
    }
    // Perf: at most one Klipy request in flight per player. Queries sent
    // while one runs coalesce to the latest; a superseded result is not sent
    // (the phone shows only the newest results anyway), so a client firing
    // distinct queries can no longer fan out dozens of concurrent fetches.
    let state = this.mediaSearches.get(sessionId);
    if (!state) {
      state = { inFlight: false, pending: null };
      this.mediaSearches.set(sessionId, state);
    }
    if (state.inFlight) {
      state.pending = sanitized;
      return;
    }
    state.inFlight = true;
    try {
      let next: string | null = sanitized;
      while (next !== null) {
        const current: string = next;
        const results = await fetchKlipyMedia(current);
        if (!this._live(session) || session.stage !== "gif_selection") return;
        next = state.pending;
        state.pending = null;
        if (next !== null) continue; // superseded while in flight
        this._replyMediaSearch(session, sessionId, current, results);
      }
    } finally {
      state.inFlight = false;
      state.pending = null;
    }
  }

  /**
   * Answer a media search: GIF results when there are any (and allow them to
   * be picked); otherwise, for no GIF service, an outage or nothing found,
   * the stock clips that match, else the whole stock shelf flagged
   * `fallback` ("nothing for that — here are the stock clips"). A search
   * never leaves an empty grid.
   */
  private _replyMediaSearch(session: SessionData, sessionId: string, query: string, results: NormalizedMediaEntry[]): void {
    for (const entry of results) {
      if (session.allowedMedia.size >= MAX_ALLOWED_MEDIA_ENTRIES) {
        const oldest = session.allowedMedia.keys().next().value;
        if (oldest !== undefined) session.allowedMedia.delete(oldest);
      }
      session.allowedMedia.set(mediaSelectionKey(entry), entry);
    }
    if (results.length > 0) {
      this.send(sessionId, "media_search_results", { query, media: results, source: "klipy", fallback: false });
      return;
    }
    const stock = searchStockMedia(query);
    this.send(sessionId, "media_search_results", {
      query,
      media: stock.length > 0 ? stock : stockMediaCatalogue(),
      source: "stock",
      fallback: stock.length === 0,
    });
  }

  /** G45-3: a client media pick → the server's canonical copy (or null). */
  private _resolveRequestedMedia(session: SessionData, raw: unknown): NormalizedMediaEntry | null {
    const requested = normalizeMediaEntry(raw);
    return requested ? resolveAllowedMedia(requested, session.allowedMedia) : null;
  }

  private _handleBroadcastDraft(sessionId: string, input: NewsBroadcastInput): void {
    const session = this.session;
    if (!session) return;
    const allowedStages: Stage[] = ["script_voice_submission", "gif_selection", "logo_creation"];
    if (!allowedStages.includes(session.stage)) return;
    const existing = session.broadcastDrafts.get(sessionId);
    const media = this._resolveRequestedMedia(session, input.media) ?? existing?.media ?? null;
    // A string script replaces the draft (an emptied box clears it).
    const scriptInput = asString(input.script);
    const script = scriptInput !== undefined ? normalizeScript(scriptInput) ?? "" : existing?.script ?? "";
    const resolvedVoice = this._resolveVoiceOption(asString(input.voicePresetId) ?? existing?.voicePresetId ?? DEFAULT_VOICE_PRESET_ID);
    const logoInput = asString(input.logoDesign);
    const logoDesign = logoInput !== undefined ? logoInput.slice(0, MAX_LOGO_DESIGN_LENGTH) : existing?.logoDesign ?? "";
    session.broadcastDrafts.set(sessionId, {
      media,
      script,
      voicePresetId: resolvedVoice.id,
      voiceLabel: resolvedVoice.label,
      logoDesign,
      updatedAt: Date.now(),
    });
  }

  private async _handleScriptVoiceSubmit(sessionId: string, input: NewsBroadcastInput): Promise<void> {
    const session = this.session;
    if (!session || session.stage !== "script_voice_submission") return;
    if (session.scriptVoiceSubmitted.has(sessionId)) {
      this.send(sessionId, "script_voice_confirmed", { accepted: false, reason: "Already submitted." });
      return;
    }

    const player = this.room.state.players.get(sessionId);
    if (!player) return;

    const draft = session.broadcastDrafts.get(sessionId);
    const script = normalizeScript(asString(input.script) ?? draft?.script ?? "");
    const resolvedVoice = this._resolveVoiceOption(asString(input.voicePresetId) ?? draft?.voicePresetId ?? DEFAULT_VOICE_PRESET_ID);
    if (!script || !resolvedVoice.available) {
      this.send(sessionId, "script_voice_confirmed", { accepted: false, reason: "Add a short script and pick a voice before submitting." });
      return;
    }

    session.broadcastDrafts.set(sessionId, {
      media: draft?.media ?? null,
      script,
      voicePresetId: resolvedVoice.id,
      voiceLabel: resolvedVoice.label,
      logoDesign: draft?.logoDesign ?? "",
      updatedAt: Date.now(),
    });
    session.scriptVoiceSubmitted.add(sessionId);

    const assignedHeadline = session.assignedHeadlines.get(sessionId) ?? "Breaking update incoming.";
    const submission = this._buildScriptVoiceSubmission({
      playerId: sessionId,
      playerName: player.name,
      assignedHeadline,
      script,
      voicePresetId: resolvedVoice.id,
      voiceLabel: resolvedVoice.label,
      selectedMedia: draft?.media ?? FALLBACK_MEDIA_ENTRY,
      logoDesign: draft?.logoDesign ?? "",
    });
    session.broadcastSubmissions.set(sessionId, submission);

    // G45-5: confirm right away — creating the TTS job can take up to
    // ~26 s (3 attempts × 8 s timeout + backoff) and used to block this ack.
    const confirmPayload = () => ({
      accepted: true,
      headline: assignedHeadline,
      ttsJobId: submission.ttsJobId ?? null,
      ttsStatus: submission.ttsStatus,
      estimatedSpeechMs: submission.estimatedSpeechMs,
    });
    this.send(sessionId, "script_voice_confirmed", confirmPayload());
    this._broadcastProgress("script_voice_update", {
      submitted: session.scriptVoiceSubmitted.size,
      submittedIds: [...session.scriptVoiceSubmitted],
      total: this._activePlayers().length,
    });

    const creation = this._createTTSJobForSubmission(submission);
    session.pendingJobCreations.add(creation);
    try {
      await creation;
    } finally {
      session.pendingJobCreations.delete(creation);
    }
    // G45-1: End Game (teardown) may have landed while the request was in
    // flight — never touch the torn-down session afterwards.
    if (!this._live(session)) return;
    // Follow-up with the job status (the player may have reconnected under
    // a new session id meanwhile — the submission carries the current one).
    this.send(submission.playerId, "script_voice_confirmed", confirmPayload());
  }

  private _handleGifSelect(sessionId: string, input: NewsBroadcastInput): void {
    const session = this.session;
    if (!session || session.stage !== "gif_selection") return;
    if (session.gifSelectedPlayers.has(sessionId)) {
      this.send(sessionId, "gif_select_confirmed", { accepted: false, reason: "Already selected." });
      return;
    }

    const draft = session.broadcastDrafts.get(sessionId);
    const media = input.media !== undefined
      ? this._resolveRequestedMedia(session, input.media)
      : draft?.media ?? null;
    if (!media) {
      this.send(sessionId, "gif_select_confirmed", { accepted: false, reason: "Select valid media before submitting." });
      return;
    }

    session.broadcastDrafts.set(sessionId, {
      media,
      script: draft?.script ?? "",
      voicePresetId: draft?.voicePresetId ?? DEFAULT_VOICE_PRESET_ID,
      voiceLabel: draft?.voiceLabel ?? "",
      logoDesign: draft?.logoDesign ?? "",
      updatedAt: Date.now(),
    });

    const submission = session.broadcastSubmissions.get(sessionId);
    if (submission) {
      submission.selectedMedia = media;
    }

    session.gifSelectedPlayers.add(sessionId);
    this.send(sessionId, "gif_select_confirmed", { accepted: true });
    this._broadcastProgress("gif_select_update", {
      selected: session.gifSelectedPlayers.size,
      submittedIds: [...session.gifSelectedPlayers],
      total: this._activePlayers().length,
    });
  }

  private _handleLogoSubmit(sessionId: string, input: NewsBroadcastInput): void {
    const session = this.session;
    if (!session || session.stage !== "logo_creation") return;
    if (session.logoSubmittedPlayers.has(sessionId)) {
      this.send(sessionId, "logo_submit_confirmed", { accepted: false, reason: "Already submitted." });
      return;
    }

    const logoDesign = (asString(input.logoDesign) ?? "").slice(0, MAX_LOGO_DESIGN_LENGTH);
    const draft = session.broadcastDrafts.get(sessionId);
    session.broadcastDrafts.set(sessionId, {
      media: draft?.media ?? null,
      script: draft?.script ?? "",
      voicePresetId: draft?.voicePresetId ?? DEFAULT_VOICE_PRESET_ID,
      voiceLabel: draft?.voiceLabel ?? "",
      logoDesign,
      updatedAt: Date.now(),
    });

    const submission = session.broadcastSubmissions.get(sessionId);
    if (submission) {
      submission.logoDesign = logoDesign;
    }

    session.logoSubmittedPlayers.add(sessionId);
    session.submittedPlayers.add(sessionId);
    this.send(sessionId, "logo_submit_confirmed", { accepted: true });
    this._broadcastProgress("logo_submit_update", {
      submitted: session.logoSubmittedPlayers.size,
      submittedIds: [...session.logoSubmittedPlayers],
      total: this._activePlayers().length,
    });
  }

  /**
   * Files every unsubmitted script at the deadline: the producer's draft when
   * they typed anything, a stand-in script only when they wrote nothing. TTS
   * job creation is started here but not awaited (buffering awaits it).
   */
  private _finalizeScriptVoiceSubmissions(session: SessionData): void {
    for (const [index, player] of this._roundPlayers(session).entries()) {
      if (session.scriptVoiceSubmitted.has(player.id)) continue;
      const draft = session.broadcastDrafts.get(player.id);
      const draftScript = normalizeScript(draft?.script ?? "");
      const script = draftScript ?? buildFallbackScript(index, session.seed + 41);
      const resolvedVoice = this._resolveVoiceOption(draft?.voicePresetId ?? DEFAULT_VOICE_PRESET_ID);

      session.broadcastDrafts.set(player.id, {
        media: draft?.media ?? null,
        script,
        voicePresetId: resolvedVoice.id,
        voiceLabel: resolvedVoice.label,
        logoDesign: draft?.logoDesign ?? "",
        updatedAt: Date.now(),
      });

      session.scriptVoiceSubmitted.add(player.id);

      // Create partial submission with fallback script
      const assignedHeadline = session.assignedHeadlines.get(player.id) ?? "Breaking update incoming.";
      const submission = this._buildScriptVoiceSubmission({
        playerId: player.id,
        playerName: player.name,
        assignedHeadline,
        script,
        voicePresetId: resolvedVoice.id,
        voiceLabel: resolvedVoice.label,
        selectedMedia: draft?.media ?? FALLBACK_MEDIA_ENTRY,
        logoDesign: draft?.logoDesign ?? "",
      });

      if (draftScript) submission.autoFiled = ["script"];
      else submission.standIns = ["script"];
      session.broadcastSubmissions.set(player.id, submission);
      this._notifyAutoFiled(player.id, "script", draftScript ? "draft" : "stand_in");

      this._trackJobCreation(session, this._createTTSJobForSubmission(submission));
    }
  }

  /** Keep a job creation in `pendingJobCreations` until it settles. */
  private _trackJobCreation(session: SessionData, creation: Promise<void>): void {
    const tracked = creation.catch((error) => {
      console.error("[NewsBroadcast] TTS job creation failed:", error);
    }).finally(() => {
      session.pendingJobCreations.delete(tracked);
    });
    session.pendingJobCreations.add(tracked);
  }

  /**
   * Buffering: wait for job creations still in flight (bounded by the
   * buffering deadline), so the status polls below see every job id.
   */
  private async _awaitPendingJobCreations(session: SessionData, deadline: number): Promise<void> {
    while (this._live(session) && session.pendingJobCreations.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...session.pendingJobCreations]),
        this._sleep(Math.max(0, Math.min(1_000, deadline - Date.now()))),
      ]);
    }
  }

  /**
   * Visual stage deadline: an unconfirmed pick (tapped, never locked in) is
   * filed as the visual; a producer who picked nothing airs the stock frame.
   */
  private _finalizeGifSelections(session: SessionData): void {
    for (const player of this._roundPlayers(session)) {
      if (session.gifSelectedPlayers.has(player.id)) continue;
      const draft = session.broadcastDrafts.get(player.id);
      // Draft media was resolved against the server allowlist (G45-3).
      const media = draft?.media ?? FALLBACK_MEDIA_ENTRY;
      session.broadcastDrafts.set(player.id, {
        media,
        script: draft?.script ?? "",
        voicePresetId: draft?.voicePresetId ?? DEFAULT_VOICE_PRESET_ID,
        voiceLabel: draft?.voiceLabel ?? "",
        logoDesign: draft?.logoDesign ?? "",
        updatedAt: Date.now(),
      });
      const submission = session.broadcastSubmissions.get(player.id);
      if (submission) {
        submission.selectedMedia = media;
        this._markPart(submission, "visual", Boolean(draft?.media));
      }
      session.gifSelectedPlayers.add(player.id);
      this._notifyAutoFiled(player.id, "visual", draft?.media ? "draft" : "stand_in");
    }
  }

  /** Logo stage deadline: an unsubmitted drawing is filed as it stands. */
  private _finalizeBroadcastSubmissions(session: SessionData): void {
    this._finalizeGifSelections(session);
    for (const player of this._roundPlayers(session)) {
      if (session.logoSubmittedPlayers.has(player.id)) continue;
      const draft = session.broadcastDrafts.get(player.id);
      const logoDesign = draft?.logoDesign ?? "";
      session.broadcastDrafts.set(player.id, {
        media: draft?.media ?? null,
        script: draft?.script ?? "",
        voicePresetId: draft?.voicePresetId ?? DEFAULT_VOICE_PRESET_ID,
        voiceLabel: draft?.voiceLabel ?? "",
        logoDesign,
        updatedAt: Date.now(),
      });
      const submission = session.broadcastSubmissions.get(player.id);
      if (submission) {
        submission.logoDesign = logoDesign;
        this._markPart(submission, "logo", Boolean(logoDesign));
      }
      session.logoSubmittedPlayers.add(player.id);
      session.submittedPlayers.add(player.id);
      this._notifyAutoFiled(player.id, "logo", logoDesign ? "draft" : "stand_in");
    }
  }

  /** Record that a part was filed from a draft (or stood in for). */
  private _markPart(submission: BroadcastSubmission, part: SegmentPart, fromDraft: boolean): void {
    const key = fromDraft ? "autoFiled" : "standIns";
    const parts = submission[key] ?? [];
    if (!parts.includes(part)) submission[key] = [...parts, part];
  }

  private _resolveVoiceOption(voicePresetId: string): VoiceOption {
    if (!this.session) return FALLBACK_VOICE_OPTIONS[0];
    return this.session.voices.find((voice) => voice.id === voicePresetId && voice.available)
      ?? this.session.voices.find((voice) => voice.available)
      ?? FALLBACK_VOICE_OPTIONS[0];
  }

  private _priorityForPresentationPlayer(session: SessionData, playerId: string): "blocker" | "next" | "background" {
    const presentationIndex = session.presentationOrder.indexOf(playerId);
    if (presentationIndex === 0) return "blocker";
    if (presentationIndex === 1) return "next";
    return "background";
  }

  private _buildScriptVoiceSubmission(params: {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    script: string;
    voicePresetId: string;
    voiceLabel: string;
    selectedMedia: NormalizedMediaEntry;
    logoDesign: string;
  }): BroadcastSubmission {
    // The anchor reads the headline, a beat, then the script (design
    // "Spoken Payload Shape"); a long pair is trimmed from the script's end.
    let spokenText = buildSpokenText(params.assignedHeadline, params.script);
    if (!validateSpokenTextWithinBudget(spokenText)) spokenText = trimTextToSpeechBudget(spokenText);
    return {
      ...params,
      spokenText,
      headlineWordCount: countHeadlineWords(params.assignedHeadline, spokenText),
      estimatedSpeechMs: estimateSpeechMsFromNormalizedText(spokenText),
      submittedAt: Date.now(),
      ttsStatus: isTTSEnabled() ? "queued" : "unavailable",
    };
  }

  private _isTerminalTTSStatus(status: string | undefined): boolean {
    return status ? TERMINAL_TTS_STATUSES.has(status) : false;
  }

  private async _createTTSJobForSubmission(submission: BroadcastSubmission): Promise<void> {
    const session = this.session;
    if (!isTTSEnabled() || !session) {
      submission.ttsPriority = undefined;
      return;
    }

    const priority = this._priorityForPresentationPlayer(session, submission.playerId);
    submission.ttsPriority = priority;

    // 2.19: a deterministic idempotency key makes a retried POST resolve to the
    // same job, so an 8s client timeout can't leave an orphaned synthesis and a
    // permanently-`failed_final` submission. Captured up front: `this.session`
    // may be torn down while a request is in flight (G45-1).
    const roundId = session.roundId;
    const playerId = submission.playerId;
    const idempotencyKey = `${this.room.roomId}:${roundId}:${playerId}`;

    for (let attempt = 0; attempt < TTS_JOB_CREATE_ATTEMPTS; attempt++) {
      const job = await createTTSJob({
        roomId: this.room.roomId,
        roundId,
        playerId,
        locale: "en",
        voicePresetId: submission.voicePresetId,
        text: submission.spokenText,
        priority,
        estimatedSpeechMs: submission.estimatedSpeechMs,
        idempotencyKey,
      });
      if (!this._live(session)) return;

      if (job) {
        submission.ttsJobId = job.id;
        submission.ttsStatus = job.status;
        submission.audioDurationMs = job.durationMs;
        submission.audioMimeType = job.mimeType;
        return;
      }

      // Transient failure — back off briefly then retry with the same key.
      if (attempt < TTS_JOB_CREATE_ATTEMPTS - 1) {
        await this._sleep(TTS_JOB_CREATE_RETRY_DELAY_MS);
        if (!this._live(session)) return;
      }
    }

    submission.ttsStatus = "failed_final";
  }

  /**
   * 2.14: refresh TTS status only for the next `windowSize` presentation
   * entries (current + next). Polling every pending submission every 500ms was
   * ~16 concurrent GETs × ~120 polls ≈ 1,920 requests during buffering.
   */
  private async _refreshTTSStatusWindow(session: SessionData, startIndex: number, windowSize: number = TTS_STATUS_POLL_WINDOW): Promise<void> {
    const targets: BroadcastSubmission[] = [];
    for (let offset = 0; offset < windowSize; offset++) {
      const playerId = session.presentationOrder[startIndex + offset];
      if (!playerId) continue;
      const submission = session.broadcastSubmissions.get(playerId);
      if (submission?.ttsJobId && !this._isTerminalTTSStatus(submission.ttsStatus)) {
        targets.push(submission);
      }
    }
    await Promise.allSettled(targets.map((submission) => this._refreshEntryTTSStatus(submission)));
  }

  private async _refreshEntryTTSStatus(submission: BroadcastSubmission): Promise<void> {
    if (!submission.ttsJobId || this._isTerminalTTSStatus(submission.ttsStatus)) return;
    const status = await getTTSJob(submission.ttsJobId);
    if (!status || this.isCancelled()) return;
    submission.ttsStatus = status.status;
    if (typeof status.durationMs === "number") submission.audioDurationMs = status.durationMs;
    if (status.mimeType) submission.audioMimeType = status.mimeType;
  }

  private async _promoteUpcomingJobs(session: SessionData, startIndex: number): Promise<void> {
    const queueTargets: Array<{ submission: BroadcastSubmission; priority: TTSJobPriority }> = [];
    const upcomingPriorities: readonly TTSJobPriority[] = ["blocker", "next"];
    for (const [offset, priority] of upcomingPriorities.entries()) {
      const playerId = session.presentationOrder[startIndex + offset];
      if (!playerId) continue;

      const submission = session.broadcastSubmissions.get(playerId);
      // A ready clip is still promoted: one made ahead into the bucket is then
      // pulled into memory before it airs. Failed jobs have nothing to promote.
      const failed = this._isTerminalTTSStatus(submission?.ttsStatus) && submission?.ttsStatus !== "ready";
      if (!submission?.ttsJobId || failed || submission.ttsPriority === priority) {
        continue;
      }

      queueTargets.push({ submission, priority });
    }

    if (queueTargets.length === 0) return;

    await Promise.allSettled(
      queueTargets.map(async ({ submission, priority }) => {
        const updated = await updateTTSJobPriority(submission.ttsJobId!, priority);
        if (updated && this._live(session)) submission.ttsPriority = priority;
      }),
    );
  }

  /**
   * A segment has aired: free its clip now instead of at round end, so a
   * room holds at most the clip on air and the next one (jobs past those
   * are held unsynthesised until `_promoteUpcomingJobs` reaches them). A
   * later segment reading the identical line shares the job; keep it then.
   */
  private _releaseAiredClip(session: SessionData, index: number, entry: BroadcastSubmission): void {
    const jobId = entry.ttsJobId;
    if (!jobId) return;
    const sharedLater = session.presentationOrder
      .slice(index + 1)
      .some((playerId) => session.broadcastSubmissions.get(playerId)?.ttsJobId === jobId);
    if (sharedLater) return;
    this._detach(releaseTTSJob(jobId), "clip release");
  }

  private _submittedEntryCountWithJobs(session: SessionData): number {
    return [...session.broadcastSubmissions.values()].filter((entry) => !!entry.ttsJobId).length;
  }

  private async _waitForInitialReady(session: SessionData, deadline: number = Date.now() + BUFFERING_MAX_WAIT_MS): Promise<void> {
    const targetReadyCount = Math.min(2, this._submittedEntryCountWithJobs(session));
    if (targetReadyCount <= 0) return;
    while (this._live(session) && Date.now() < deadline) {
      await this._refreshTTSStatusWindow(session, 0);
      if (!this._live(session)) return;
      const entriesWithJobs = [...session.broadcastSubmissions.values()].filter((entry) => !!entry.ttsJobId);
      const readyCount = entriesWithJobs.filter((entry) => entry.ttsStatus === "ready").length;
      if (readyCount >= targetReadyCount) return;

      const pendingCount = entriesWithJobs.filter((entry) => !this._isTerminalTTSStatus(entry.ttsStatus)).length;
      if (readyCount + pendingCount < targetReadyCount) return;

      await this._sleep(INITIAL_TTS_READY_POLL_MS);
    }
  }

  private async _waitForPresentationReady(session: SessionData, entry: BroadcastSubmission): Promise<void> {
    if (!entry.ttsJobId || this._isTerminalTTSStatus(entry.ttsStatus)) return;
    const deadline = Date.now() + PRESENTATION_EXTRA_WAIT_MS;
    while (this._live(session) && Date.now() < deadline) {
      await this._refreshEntryTTSStatus(entry);
      if (this._isTerminalTTSStatus(entry.ttsStatus)) return;
      await this._sleep(PRESENTATION_TTS_READY_POLL_MS);
    }
  }

  private _handleVote(sessionId: string, rawTargetId: string): void {
    const session = this.session;
    if (!session) return;
    // Every refusal is answered: the phone locks its ballot when it sends,
    // and a silent drop left it locked with the vote lost.
    const reject = (reason: string) => this.send(sessionId, "vote_rejected", { reason });
    if (session.votedPlayers.has(sessionId)) {
      this.send(sessionId, "vote_confirmed", { targetId: session.votes.get(sessionId) ?? "" });
      return;
    }
    if (session.stage !== "voting") return reject("voting_closed");
    const targetId = rawTargetId ? (session.idAliases.get(rawTargetId) ?? rawTargetId) : rawTargetId;
    if (!targetId || targetId === sessionId) return reject("invalid_target");
    if (!session.broadcastSubmissions.has(targetId)) return reject("invalid_target");
    session.votedPlayers.add(sessionId);
    session.votes.set(sessionId, targetId);
    this.send(sessionId, "vote_confirmed", { targetId });
    this._broadcastProgress("vote_count_update", {
      votesIn: session.votedPlayers.size,
      totalVoters: this._activePlayers().length,
    });
  }

  /**
   * `nb_preview_voice {voicePresetId}`: a phone wants to hear a voice. The
   * reply is private, `nb_voice_preview {voicePresetId, status}` with status
   * "ready" (plus base64 `audio`, `mimeType`, `source`), "unavailable" (TTS
   * off or failing, unknown voice, picker closed) or "rate_limited". Clips
   * come from the process-wide `voicePreviewCache`, so only a voice's first
   * preview waits for synthesis.
   */
  private async _handleVoicePreview(sessionId: string, rawVoiceId: string): Promise<void> {
    const session = this.session;
    if (!session || !session.expectedPlayerIds.includes(sessionId)) return;
    const voicePresetId = rawVoiceId.trim().slice(0, 64);
    const reply = (payload: Record<string, unknown>) => {
      if (!this._live(session)) return;
      // A phone that refreshed while the clip loaded answers to a new id.
      this.send(session.idAliases.get(sessionId) ?? sessionId, "nb_voice_preview", { voicePresetId, ...payload });
    };

    const voice = session.voices.find((option) => option.id === voicePresetId && option.available);
    if (session.stage !== "script_voice_submission" || !isTTSEnabled() || !voice) {
      reply({ status: "unavailable" });
      return;
    }
    if (!this._allowVoicePreview(sessionId)) {
      reply({ status: "rate_limited" });
      return;
    }

    const result = await voicePreviewCache.get(voice);
    if (!result.ok) {
      reply({ status: "unavailable" });
      return;
    }
    reply({
      status: "ready",
      audio: result.clip.audioBase64,
      mimeType: result.clip.mimeType,
      source: result.clip.source,
    });
  }

  /** Sliding-window rate limit on one player's preview requests. */
  private _allowVoicePreview(sessionId: string): boolean {
    const now = Date.now();
    const recent = (this.voicePreviewRequests.get(sessionId) ?? []).filter(
      (at) => now - at < VOICE_PREVIEW_RATE_WINDOW_MS,
    );
    const allowed = recent.length < VOICE_PREVIEW_RATE_MAX;
    if (allowed) recent.push(now);
    this.voicePreviewRequests.set(sessionId, recent);
    return allowed;
  }

  private async _deleteRoomArtifactsIfNeeded(): Promise<void> {
    const session = this.session;
    if (!session || session.cleanupRequested) return;
    session.cleanupRequested = true;
    // Unconditional: the engine may have been switched off (bad key, outage)
    // after this room's clips were made. A room with no jobs costs nothing.
    await deleteRoomArtifacts(this.room.roomId);
  }

  /** Phone-private resync: drafts, submitted flags, own vote, counters. */
  private _sendSync(client: Client): void {
    const session = this.session;
    if (!session) return;
    const sessionId = client.sessionId;
    const submission = session.broadcastSubmissions.get(sessionId) ?? null;
    const draft = session.broadcastDrafts.get(sessionId) ?? null;
    // M21: carry the current stage's deadline so a refreshed phone can rebuild
    // its countdown via startStageTimer(serverTimestamp, durationMs).
    const remainingMs = Math.max(0, session.stageEndsAt - Date.now());
    client.send("news_broadcast_sync", {
      stage: session.stage,
      durationMs: remainingMs,
      serverTimestamp: Date.now(),
      lastCall: this.stageSnapshot?.payload.lastCall === true,
      voices: session.voices,
      ttsEnabled: isTTSEnabled(),
      ...(session.stage === "gif_selection" ? this._mediaStagePayload() : {}),
      assignedHeadline: session.assignedHeadlines.get(sessionId) ?? null,
      headlineDraft: session.headlineDrafts.get(sessionId) ?? "",
      headlineSubmitted: session.headlineSubmissions.has(sessionId),
      scriptVoiceSubmitted: session.scriptVoiceSubmitted.has(sessionId),
      gifSelected: session.gifSelectedPlayers.has(sessionId),
      logoSubmitted: session.logoSubmittedPlayers.has(sessionId),
      broadcastSubmitted: session.submittedPlayers.has(sessionId),
      submission,
      draft: draft
        ? {
            script: draft.script,
            voicePresetId: draft.voicePresetId,
            media: draft.media,
            logoDesign: draft.logoDesign,
          }
        : null,
      votedFor: session.votes.get(sessionId) ?? null,
      submittedCount: session.submittedPlayers.size,
      scriptVoiceCount: session.scriptVoiceSubmitted.size,
      gifSelectedCount: session.gifSelectedPlayers.size,
      logoSubmittedCount: session.logoSubmittedPlayers.size,
      totalPlayers: this._activePlayers().length,
      currentPresentationIndex: session.currentPresentationIndex,
      presentationOrder: session.presentationOrder,
    });
  }

  private _moveSetValue(set: Set<string>, oldId: string, newId: string): void {
    if (!set.has(oldId)) return;
    set.delete(oldId);
    set.add(newId);
  }

  private _moveMapValue<T>(
    map: Map<string, T>,
    oldId: string,
    newId: string,
    transform?: (value: T) => T,
  ): void {
    if (!map.has(oldId)) return;
    const value = map.get(oldId);
    map.delete(oldId);
    if (value !== undefined) map.set(newId, transform ? transform(value) : value);
  }
}
