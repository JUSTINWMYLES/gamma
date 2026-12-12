<script lang="ts">
  /**
   * NewsBroadcast.svelte — the phone for News Broadcast: pitch a headline,
   * then produce somebody else's story (script and voice, a visual, a
   * station logo), watch it air on the TV and vote.
   *
   * Everything a producer types or picks is sent as a debounced draft
   * (`nb_draft_broadcast`), so at a stage's deadline the server files the
   * latest draft instead of a canned stand-in; stand-ins are only for a part
   * left completely empty, and the phone says which happened (`nb_autofiled`).
   * The submit action of each stage sits in a sticky bar at the bottom.
   *
   * The phone also keeps its own copy of that unsent work (lib/drafts.ts):
   * typing that never reached the server (the debounce, or a dead socket
   * before the reconnect) comes back after a remount or a page reload. The
   * `news_broadcast_sync` reply decides: a part the server already holds
   * clears the copy, an open part in the current stage gets it back.
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import IconDesignEditor from "../../components/IconDesignEditor.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import type { IconName } from "../../lib/icons";
  import { impactHaptic, selectionHaptic, successHaptic, warningHaptic } from "../../lib/haptics";
  import { isRecord, isString, openDrafts, roundKey, textField } from "../../lib/drafts";
  import {
    createEmptyIconDesign,
    parseIconDesign,
    serializeIconDesign,
    type IconDesign,
  } from "../../../../shared/playerIconDesign";
  import { requestRoundState } from "../roundStateSync";
  import NewsBroadcastMedia from "../shared/NewsBroadcastMedia.svelte";
  import {
    describeParts,
    FALLBACK_MEDIA,
    isStockClipMedia,
    isStockFrame,
    sameMedia,
    type MediaEntry,
    type SegmentCredits,
    type SegmentPart,
  } from "../shared/newsBroadcast";
  import {
    parseVoicePreviewReply,
    VOICE_PREVIEW_CLIENT_TIMEOUT_MS,
    VoicePreviewPlayer,
    type VoicePreviewStatus,
  } from "../shared/newsBroadcastVoicePreview";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  type SubPhase =
    | "waiting"
    | "headline_submission"
    | "assignment_reveal"
    | "script_voice_submission"
    | "gif_selection"
    | "logo_creation"
    | "buffering"
    | "presentation"
    | "voting"
    | "results";

  interface VoiceOption {
    id: string;
    label: string;
    tone: string;
    available: boolean;
    source?: string;
    placeholder?: boolean;
    availabilityReason?: string;
  }

  interface BroadcastSubmission extends SegmentCredits {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    script: string;
    voicePresetId: string;
    voiceLabel: string;
    selectedMedia: MediaEntry;
    logoDesign: string;
    estimatedSpeechMs: number;
    submittedAt?: number;
    ttsJobId?: string;
    ttsStatus?: string;
    audioDurationMs?: number;
    audioMimeType?: string;
  }

  interface PresentationPreparePayload {
    index: number;
    total: number;
    upNext: {
      playerId: string;
      playerName: string;
      assignedHeadline: string;
    };
    durationMs: number;
    serverTimestamp: number;
  }

  interface PresentationEntryPayload extends SegmentCredits {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    script: string;
    voicePresetId: string;
    voiceLabel: string;
    selectedMedia: MediaEntry;
    estimatedSpeechMs: number;
    artifactJobId: string | null;
    artifactReady: boolean;
    captionsOnly: boolean;
  }

  interface VotingEntry {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    selectedMedia: MediaEntry;
  }

  interface ResultEntry extends BroadcastSubmission {
    voteCount: number;
    isWinner: boolean;
  }

  interface StageTimed {
    durationMs: number;
    serverTimestamp: number;
    lastCall?: boolean;
  }

  /** C22: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler. */
  interface Unsubscribe {
    (): void;
  }

  interface SyncPayload {
    stage: Exclude<SubPhase, "waiting">;
    durationMs?: number;
    serverTimestamp?: number;
    lastCall?: boolean;
    voices: VoiceOption[];
    ttsEnabled?: boolean;
    searchProvider?: "klipy" | "stock";
    stockMedia?: MediaEntry[];
    assignedHeadline: string | null;
    /** Unsubmitted headline draft (restored after a refresh). */
    headlineDraft?: string;
    headlineSubmitted: boolean;
    scriptVoiceSubmitted: boolean;
    gifSelected: boolean;
    logoSubmitted: boolean;
    broadcastSubmitted: boolean;
    submission: BroadcastSubmission | null;
    /** Unsubmitted script/voice/media/logo draft (restored after a refresh). */
    draft?: {
      script: string;
      voicePresetId: string;
      media: MediaEntry | null;
      logoDesign: string;
    } | null;
    /** G45-4: the vote this phone already cast, if any. */
    votedFor?: string | null;
    submittedCount: number;
    scriptVoiceCount: number;
    gifSelectedCount: number;
    logoSubmittedCount: number;
    totalPlayers: number;
    currentPresentationIndex: number;
    presentationOrder: string[];
  }

  const DEFAULT_VOICE_PRESET_ID = "anchor_classic_a";
  const MAX_HEADLINE_LENGTH = 90;
  const MIN_HEADLINE_LENGTH = 12;
  const MAX_SCRIPT_LENGTH = 150;
  /** Typing pauses this long before the draft goes to the server. */
  const DRAFT_DEBOUNCE_MS = 400;
  const EMPTY_LOGO = serializeIconDesign(createEmptyIconDesign());

  let subPhase: SubPhase = "waiting";
  let roundSkipped = false;
  let skipReason = "";

  let unsubs: Unsubscribe[] = [];

  let timeLeft = 0;
  let lastCall = false;
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let headlineDraftDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let draftDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let logoDraftTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingDraft: Record<string, unknown> = {};

  /** This phone's copy of unsent work, one part per stage (this round only). */
  type LocalDraftPart = "headline" | "script" | "media" | "logo";
  const LOCAL_DRAFT_STAGE: Record<LocalDraftPart, SubPhase> = {
    headline: "headline_submission",
    script: "script_voice_submission",
    media: "gif_selection",
    logo: "logo_creation",
  };
  const draftRound = roundKey(state);
  const localDrafts = openDrafts(() => ({ roomCode: state?.roomCode, player: me?.name, game: "news_broadcast", round: draftRound }));

  let headlineInput = "";
  let headlineSubmitted = false;
  let headlineSubmitting = false;
  let headlineError = "";
  let submittedCount = 0;
  let totalPlayers = 0;

  let assignedHeadline = "";
  let voices: VoiceOption[] = [];
  let ttsEnabled = false;
  let selectedVoicePresetId = DEFAULT_VOICE_PRESET_ID;
  let scriptInput = "";

  /** Voice previews (TTS only): each voice's speaker button, and one quiet status line. */
  let previewStates: Record<string, VoicePreviewStatus> = {};
  let previewNote = "";
  /** The voice the player last asked to hear: a clip that loads late only plays for it. */
  let previewWanted: string | null = null;
  const previewTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const previewPlayer = new VoicePreviewPlayer((voiceId, playing) => {
    if (playing) {
      setPreviewState(voiceId, "playing");
      previewNote = "";
    } else if (previewStates[voiceId] === "playing") {
      setPreviewState(voiceId, "idle");
    }
  });

  /** The visual this phone has picked (null until a tile is tapped). */
  let pickedMedia: MediaEntry | null = null;
  let mediaSearchQuery = "";
  let lastSearchedQuery = "";
  let mediaSearchResults: MediaEntry[] = [];
  let searchFallback = false;
  let isSearching = false;
  let searchProvider: "klipy" | "stock" = "stock";
  let stockMedia: MediaEntry[] = [];

  let scriptVoiceSubmitted = false;
  /** G45-5: request sent, waiting for the server's acknowledgement. */
  let scriptVoiceSubmitting = false;
  let scriptVoiceError = "";
  let scriptVoiceEstimatedSpeechMs = 0;

  let gifSelected = false;
  let gifSubmitting = false;
  let gifError = "";

  let logoSubmitted = false;
  let logoSubmitting = false;
  let logoError = "";
  let logoDesign: IconDesign = createEmptyIconDesign();
  let lastLogoDraft = "";

  /** The newsroom filed part of this phone's work at a deadline. */
  let autoFiled: { part: SegmentPart | "headline"; used: "draft" | "stand_in" } | null = null;

  let prepareState: PresentationPreparePayload | null = null;
  let currentPresentation: { index: number; total: number; entry: PresentationEntryPayload } | null = null;
  let currentPresentationIndex = -1;
  let presentationOrder: string[] = [];

  let votingEntries: VotingEntry[] = [];
  let myVote = "";
  let voteConfirmed = false;
  let voteRejected = "";
  let votesIn = 0;
  let totalVoters = 0;

  let results:
    | {
        winner: string | null;
        winners?: string[];
        scores: Record<string, number>;
        entries: ResultEntry[];
        presentationOrder: string[];
        totalVotes: number;
        participationPoints: number;
      }
    | null = null;
  let shownVotes = 0;
  let countUpTimer: ReturnType<typeof setInterval> | null = null;

  function clearStageTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function startStageTimer(serverTimestamp: number, durationMs: number) {
    const endTime = serverTimestamp + durationMs;
    clearStageTimer();

    const tick = () => {
      timeLeft = Math.max(0, (endTime - Date.now()) / 1000);
      // Get the last keystrokes in before the deadline files the draft.
      if (timeLeft < 1.2 && draftDebounceTimer) flushDraft();
    };

    tick();
    timerInterval = setInterval(tick, 100);
  }

  function startTimed(data: StageTimed) {
    lastCall = data.lastCall === true;
    startStageTimer(data.serverTimestamp, data.durationMs);
  }

  function clearTransientTimers() {
    clearStageTimer();
    // A drawing still settling is filed, so a remount keeps its last strokes.
    if (logoDraftTimer) fileLogoDraft();
    flushDraft();
    if (searchDebounceTimer) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
    }
    if (headlineDraftDebounceTimer) {
      clearTimeout(headlineDraftDebounceTimer);
      headlineDraftDebounceTimer = null;
    }
    if (countUpTimer) {
      clearInterval(countUpTimer);
      countUpTimer = null;
    }
  }

  function resetRoundState() {
    roundSkipped = false;
    skipReason = "";
    lastCall = false;
    pendingDraft = {};
    headlineInput = "";
    headlineSubmitted = false;
    headlineSubmitting = false;
    headlineError = "";
    submittedCount = 0;
    totalPlayers = 0;
    assignedHeadline = "";
    voices = [];
    selectedVoicePresetId = DEFAULT_VOICE_PRESET_ID;
    scriptInput = "";
    pickedMedia = null;
    mediaSearchQuery = "";
    lastSearchedQuery = "";
    mediaSearchResults = [];
    searchFallback = false;
    isSearching = false;
    scriptVoiceSubmitted = false;
    scriptVoiceSubmitting = false;
    scriptVoiceError = "";
    scriptVoiceEstimatedSpeechMs = 0;
    gifSelected = false;
    gifSubmitting = false;
    gifError = "";
    logoSubmitted = false;
    logoSubmitting = false;
    logoError = "";
    logoDesign = createEmptyIconDesign();
    lastLogoDraft = "";
    autoFiled = null;
    prepareState = null;
    currentPresentation = null;
    currentPresentationIndex = -1;
    presentationOrder = [];
    votingEntries = [];
    myVote = "";
    voteConfirmed = false;
    voteRejected = "";
    votesIn = 0;
    totalVoters = 0;
    results = null;
    shownVotes = 0;
  }

  function getPlayerName(playerId: string): string {
    return state.players.get(playerId)?.name ?? playerId;
  }

  // ── Drafts ───────────────────────────────────────────────────────────────

  function flushDraft() {
    if (draftDebounceTimer) {
      clearTimeout(draftDebounceTimer);
      draftDebounceTimer = null;
    }
    if (Object.keys(pendingDraft).length === 0) return;
    room.send("game_input", { action: "nb_draft_broadcast", ...pendingDraft });
    pendingDraft = {};
  }

  /** Merge `fields` into the pending draft and send it after a pause. */
  function queueDraft(fields: Record<string, unknown>, delayMs = DRAFT_DEBOUNCE_MS) {
    pendingDraft = { ...pendingDraft, ...fields };
    if (draftDebounceTimer) clearTimeout(draftDebounceTimer);
    draftDebounceTimer = setTimeout(flushDraft, delayMs);
  }

  function onScriptInput() {
    if (scriptVoiceSubmitted) return;
    queueDraft({ script: scriptInput, voicePresetId: selectedVoicePresetId });
    saveLocalScript();
  }

  function saveLocalScript() {
    localDrafts.save("script", { script: scriptInput, voicePresetId: selectedVoicePresetId });
  }

  function queueHeadlineDraftSync() {
    if (subPhase !== "headline_submission") return;
    if (!headlineSubmitted) localDrafts.save("headline", headlineInput || null);
    if (headlineDraftDebounceTimer) clearTimeout(headlineDraftDebounceTimer);
    headlineDraftDebounceTimer = setTimeout(() => {
      headlineDraftDebounceTimer = null;
      room.send("game_input", {
        action: "nb_headline_draft",
        text: headlineInput,
      });
    }, 250);
  }

  /** The logo editor changed: file the drawing as a draft once it settles. */
  function onLogoChanged() {
    if (subPhase !== "logo_creation" || logoSubmitted) return;
    if (logoDraftTimer) clearTimeout(logoDraftTimer);
    logoDraftTimer = setTimeout(fileLogoDraft, 500);
  }

  /**
   * File the drawing as a draft, on the server and in this phone's copy. Only
   * a real change counts: the blank canvas a (replayed) stage start puts up
   * must not wipe the copy before the sync can bring it back.
   */
  function fileLogoDraft() {
    if (logoDraftTimer) clearTimeout(logoDraftTimer);
    logoDraftTimer = null;
    const serialized = serializeIconDesign(logoDesign);
    const draft = serialized === EMPTY_LOGO ? "" : serialized;
    if (draft === lastLogoDraft) return;
    lastLogoDraft = draft;
    localDrafts.save("logo", draft || null);
    queueDraft({ logoDesign: draft }, 0);
  }

  $: {
    void logoDesign; // re-run whenever the drawing changes
    onLogoChanged();
  }

  // ── Actions ──────────────────────────────────────────────────────────────

  function chooseVoice(voice: VoiceOption) {
    if (!voice.available || scriptVoiceSubmitted) return;
    selectedVoicePresetId = voice.id;
    selectionHaptic();
    queueDraft({ script: scriptInput, voicePresetId: voice.id }, 150);
    saveLocalScript();
  }

  // ── Voice previews ───────────────────────────────────────────────────────

  function setPreviewState(voiceId: string, status: VoicePreviewStatus) {
    previewStates = { ...previewStates, [voiceId]: status };
  }

  function voiceLabel(voiceId: string): string {
    return voices.find((voice) => voice.id === voiceId)?.label ?? "That voice";
  }

  function clearPreviewTimer(voiceId: string) {
    const timer = previewTimers.get(voiceId);
    if (timer) clearTimeout(timer);
    previewTimers.delete(voiceId);
  }

  function previewUnavailable(voiceId: string) {
    setPreviewState(voiceId, "unavailable");
    previewNote = "Preview unavailable";
    if (previewWanted === voiceId) previewWanted = null;
  }

  /** Tap on a voice's speaker: stop it, play it, or ask the server for it first. */
  function togglePreview(voice: VoiceOption) {
    const status = previewStates[voice.id] ?? "idle";
    if (status === "playing") {
      previewWanted = null;
      previewPlayer.stop();
      return;
    }
    if (status === "loading") return;
    previewPlayer.stop();
    previewWanted = voice.id;
    previewNote = "";
    if (previewPlayer.has(voice.id)) {
      void playPreview(voice.id);
      return;
    }
    // Inside this tap, so iOS lets the clip play when it arrives later.
    previewPlayer.prime();
    setPreviewState(voice.id, "loading");
    previewNote = `Warming up ${voice.label}…`;
    clearPreviewTimer(voice.id);
    previewTimers.set(voice.id, setTimeout(() => {
      previewTimers.delete(voice.id);
      if (previewStates[voice.id] === "loading") previewUnavailable(voice.id);
    }, VOICE_PREVIEW_CLIENT_TIMEOUT_MS));
    room.send("game_input", { action: "nb_preview_voice", voicePresetId: voice.id });
  }

  function previewLabel(label: string, status: VoicePreviewStatus): string {
    switch (status) {
      case "loading":
        return `Loading a preview of ${label}`;
      case "playing":
        return `Stop the ${label} preview`;
      case "unavailable":
        return `Preview of ${label} unavailable. Tap to try again`;
      default:
        return `Hear ${label}`;
    }
  }

  async function playPreview(voiceId: string) {
    const result = await previewPlayer.play(voiceId);
    if (result === "playing") {
      if (previewPlayer.playing === voiceId) setPreviewState(voiceId, "playing");
      return;
    }
    if (result === "blocked") {
      // The browser wants a fresh tap: the clip is here, one more tap plays it.
      setPreviewState(voiceId, "ready");
      previewNote = `${voiceLabel(voiceId)} is ready. Tap the speaker to listen.`;
      return;
    }
    previewUnavailable(voiceId);
  }

  /** Leaving the voice picker: silence the preview and forget pending taps. */
  function stopPreviews() {
    previewWanted = null;
    previewPlayer.stop();
    for (const timer of previewTimers.values()) clearTimeout(timer);
    previewTimers.clear();
    if (Object.keys(previewStates).length > 0) previewStates = {};
    previewNote = "";
  }

  $: if (subPhase !== "script_voice_submission") stopPreviews();

  function submitHeadline() {
    if (!canSubmitHeadline || headlineSubmitting) return;
    headlineError = "";
    headlineSubmitting = true;
    room.send("game_input", {
      action: "nb_submit_headline",
      text: headlineInput,
    });
  }

  function runMediaSearch() {
    const query = mediaSearchQuery.trim();
    if (query.length < 2 || gifSelected) {
      isSearching = false;
      return;
    }
    isSearching = true;
    room.send("game_input", {
      action: "nb_search_media",
      query,
    });
  }

  function onSearchInput() {
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer);
    const query = mediaSearchQuery.trim();
    if (query.length < 2) {
      isSearching = false;
      if (query.length === 0) {
        mediaSearchResults = [];
        lastSearchedQuery = "";
        searchFallback = false;
      }
      return;
    }
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      runMediaSearch();
    }, 400);
  }

  function submitScriptVoice() {
    if (!canSubmitScriptVoice || scriptVoiceSubmitted || scriptVoiceSubmitting) return;
    scriptVoiceError = "";
    scriptVoiceSubmitting = true;
    pendingDraft = {};
    room.send("game_input", {
      action: "nb_submit_script_voice",
      script: scriptInput,
      voicePresetId: selectedVoicePresetId,
    });
  }

  function pickMedia(media: MediaEntry) {
    if (gifSelected) return;
    pickedMedia = media;
    gifError = "";
    selectionHaptic();
    // A tap is a draft: the visual airs even if "Use this visual" never is.
    queueDraft({ media }, 150);
    localDrafts.save("media", media);
  }

  function submitGif() {
    if (gifSelected || gifSubmitting || !pickedMedia) return;
    gifError = "";
    gifSubmitting = true;
    room.send("game_input", {
      action: "nb_select_gif",
      media: pickedMedia,
    });
  }

  function submitLogo() {
    if (logoSubmitted || logoSubmitting) return;
    logoError = "";
    logoSubmitting = true;
    if (logoDraftTimer) {
      clearTimeout(logoDraftTimer);
      logoDraftTimer = null;
    }
    room.send("game_input", {
      action: "nb_submit_logo",
      logoDesign: serializeIconDesign(logoDesign),
    });
  }

  function castVote(targetId: string) {
    if (!targetId || voteConfirmed || myVote) return;
    if (targetId === me?.id) return;
    myVote = targetId;
    voteRejected = "";
    selectionHaptic();
    room.send("game_input", {
      action: "nb_vote",
      targetId,
    });
  }

  // ── Server messages ──────────────────────────────────────────────────────

  function applySubmission(submission: BroadcastSubmission | null) {
    if (!submission) return;
    assignedHeadline = submission.assignedHeadline;
    if (scriptVoiceSubmitted) {
      scriptInput = submission.script;
      selectedVoicePresetId = submission.voicePresetId;
    }
    if (gifSelected) pickedMedia = submission.selectedMedia ?? FALLBACK_MEDIA;
    if (logoSubmitted) logoDesign = parseIconDesign(submission.logoDesign) ?? logoDesign;
    scriptVoiceEstimatedSpeechMs = submission.estimatedSpeechMs ?? scriptVoiceEstimatedSpeechMs;
  }

  function onHeadlineSubmissionStart(data: StageTimed & { totalPlayers: number }) {
    resetRoundState();
    subPhase = "headline_submission";
    totalPlayers = data.totalPlayers;
    submittedCount = 0;
    startTimed(data);
  }

  function onProgress(data: { submitted?: number; selected?: number; total: number }) {
    submittedCount = data.submitted ?? data.selected ?? submittedCount;
    totalPlayers = data.total;
  }

  function onHeadlineSubmissionConfirmed(data: { headline: string }) {
    localDrafts.clear("headline");
    headlineSubmitted = true;
    headlineSubmitting = false;
    headlineError = "";
    headlineInput = data.headline;
  }

  function onHeadlineSubmissionRejected(data: { reason: string }) {
    headlineSubmitted = false;
    headlineSubmitting = false;
    headlineError = data.reason;
  }

  function onHeadlineAssigned(data: { headline: string }) {
    assignedHeadline = data.headline;
  }

  function onHeadlineAssignmentReveal(data: StageTimed & { ttsEnabled?: boolean }) {
    subPhase = "assignment_reveal";
    ttsEnabled = data.ttsEnabled === true;
    startTimed(data);
  }

  function onScriptVoiceSubmissionStart(data: StageTimed & { voices: VoiceOption[]; totalPlayers: number; ttsEnabled?: boolean }) {
    subPhase = "script_voice_submission";
    voices = data.voices ?? [];
    ttsEnabled = data.ttsEnabled === true;
    totalPlayers = data.totalPlayers;
    submittedCount = 0;
    scriptInput = "";
    scriptVoiceSubmitted = false;
    scriptVoiceSubmitting = false;
    scriptVoiceError = "";
    scriptVoiceEstimatedSpeechMs = 0;
    autoFiled = null;
    // A new picker: forget old "unavailable" marks (clips already heard stay cached).
    previewStates = {};
    previewNote = "";
    const firstAvailableVoice = voices.find((voice) => voice.available);
    selectedVoicePresetId = firstAvailableVoice?.id ?? DEFAULT_VOICE_PRESET_ID;
    startTimed(data);
  }

  function onScriptVoiceConfirmed(data: {
    accepted: boolean;
    reason?: string;
    headline?: string;
    estimatedSpeechMs?: number;
  }) {
    scriptVoiceSubmitting = false;
    if (!data.accepted) {
      // "Already submitted" after a refresh still means it is filed.
      if (scriptVoiceSubmitted) return;
      scriptVoiceError = data.reason ?? "Could not file the script.";
      return;
    }
    scriptVoiceSubmitted = true;
    scriptVoiceError = "";
    localDrafts.clear("script");
    assignedHeadline = data.headline ?? assignedHeadline;
    scriptVoiceEstimatedSpeechMs = data.estimatedSpeechMs ?? scriptVoiceEstimatedSpeechMs;
  }

  function onGifSelectionStart(data: StageTimed & {
    totalPlayers: number;
    searchProvider?: "klipy" | "stock";
    stockMedia?: MediaEntry[];
  }) {
    subPhase = "gif_selection";
    totalPlayers = data.totalPlayers;
    submittedCount = 0;
    gifSelected = false;
    gifSubmitting = false;
    gifError = "";
    pickedMedia = null;
    mediaSearchQuery = "";
    lastSearchedQuery = "";
    mediaSearchResults = [];
    searchFallback = false;
    isSearching = false;
    searchProvider = data.searchProvider === "klipy" ? "klipy" : "stock";
    stockMedia = Array.isArray(data.stockMedia) ? data.stockMedia : [];
    startTimed(data);
  }

  function onGifSelectConfirmed(data: { accepted: boolean; reason?: string }) {
    gifSubmitting = false;
    if (!data.accepted) {
      if (gifSelected) return;
      gifError = data.reason ?? "Could not use that visual. Pick another.";
      return;
    }
    gifSelected = true;
    gifError = "";
    localDrafts.clear("media");
  }

  function onLogoCreationStart(data: StageTimed & { totalPlayers: number }) {
    subPhase = "logo_creation";
    totalPlayers = data.totalPlayers;
    submittedCount = 0;
    logoSubmitted = false;
    logoSubmitting = false;
    logoError = "";
    logoDesign = createEmptyIconDesign();
    lastLogoDraft = "";
    startTimed(data);
  }

  function onLogoSubmitConfirmed(data: { accepted: boolean; reason?: string }) {
    logoSubmitting = false;
    if (!data.accepted) {
      if (logoSubmitted) return;
      logoError = data.reason ?? "Could not file the logo.";
      return;
    }
    logoSubmitted = true;
    logoError = "";
    localDrafts.clear("logo");
  }

  function onMediaSearchResults(data: { query: string; media: MediaEntry[]; fallback?: boolean }) {
    isSearching = false;
    mediaSearchResults = data.media ?? [];
    lastSearchedQuery = data.query ?? mediaSearchQuery.trim();
    searchFallback = data.fallback === true;
  }

  function onStageLastCall(data: { stage: string; durationMs: number; serverTimestamp: number }) {
    if (data.stage !== subPhase) return;
    lastCall = true;
    startStageTimer(data.serverTimestamp, data.durationMs);
    if (!myStageDone) warningHaptic();
  }

  function onVoicePreview(data: unknown) {
    const reply = parseVoicePreviewReply(data);
    if (!reply) return;
    const voiceId = reply.voicePresetId;
    clearPreviewTimer(voiceId);
    const stored = reply.status === "ready" && !!reply.audio
      && previewPlayer.store(voiceId, reply.audio, reply.mimeType ?? "audio/mpeg");
    // The picker closed while the clip loaded: keep the clip, change nothing else.
    if (subPhase !== "script_voice_submission") return;
    if (reply.status === "rate_limited") {
      setPreviewState(voiceId, "idle");
      previewNote = "Easy on the previews. Try again in a few seconds.";
      if (previewWanted === voiceId) previewWanted = null;
      return;
    }
    if (!stored) {
      previewUnavailable(voiceId);
      return;
    }
    setPreviewState(voiceId, "idle");
    if (previewWanted === voiceId) void playPreview(voiceId);
  }

  function onAutoFiled(data: { part: SegmentPart | "headline"; used: "draft" | "stand_in" }) {
    autoFiled = { part: data.part, used: data.used === "draft" ? "draft" : "stand_in" };
  }

  function onBroadcastBufferingStart(data: StageTimed) {
    subPhase = "buffering";
    prepareState = null;
    currentPresentation = null;
    startTimed(data);
  }

  function onPresentationPrepare(data: PresentationPreparePayload) {
    subPhase = "presentation";
    autoFiled = null;
    currentPresentation = null;
    prepareState = data;
    currentPresentationIndex = data.index;
    startTimed(data);
  }

  function onPresentationStart(data: {
    index: number;
    total: number;
    entry: PresentationEntryPayload;
    durationMs: number;
    serverTimestamp: number;
    resync?: boolean;
  }) {
    subPhase = "presentation";
    prepareState = null;
    currentPresentation = {
      index: data.index,
      total: data.total,
      entry: data.entry,
    };
    currentPresentationIndex = data.index;
    startTimed(data);
    if (data.entry.playerId === me?.id && !data.resync) impactHaptic("medium");
  }

  function onPresentationEnd() {
    clearStageTimer();
  }

  function onVotingStart(data: StageTimed & { totalVoters: number; entries: VotingEntry[] }) {
    subPhase = "voting";
    votingEntries = (data.entries ?? []).filter((entry) => entry.playerId !== me?.id);
    totalVoters = data.totalVoters;
    votesIn = 0;
    myVote = "";
    voteConfirmed = false;
    voteRejected = "";
    startTimed(data);
  }

  function onVoteConfirmed(data: { targetId: string }) {
    voteConfirmed = true;
    myVote = data.targetId;
    voteRejected = "";
  }

  // The server refused the vote: unlock the ballot so the player can retry.
  function onVoteRejected(data: { reason: string }) {
    if (voteConfirmed) return;
    myVote = "";
    voteRejected = data.reason === "voting_closed" ? "Voting has closed." : "That vote didn't count. Pick again.";
  }

  function onVoteCountUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function startCountUp(target: number) {
    if (countUpTimer) clearInterval(countUpTimer);
    countUpTimer = null;
    const reduced = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reduced || target <= 0) {
      shownVotes = target;
      return;
    }
    shownVotes = 0;
    const stepMs = Math.max(60, Math.round(900 / target));
    countUpTimer = setInterval(() => {
      shownVotes = Math.min(target, shownVotes + 1);
      if (shownVotes >= target && countUpTimer) {
        clearInterval(countUpTimer);
        countUpTimer = null;
      }
    }, stepMs);
  }

  function onRoundResult(data: {
    winner: string | null;
    winners?: string[];
    scores: Record<string, number>;
    entries: ResultEntry[];
    presentationOrder: string[];
    totalVotes: number;
    participationPoints: number;
    resync?: boolean;
  }) {
    subPhase = "results";
    results = data;
    presentationOrder = data.presentationOrder ?? [];
    clearStageTimer();
    const mine = data.entries?.find((entry) => entry.playerId === me?.id);
    startCountUp(mine?.voteCount ?? 0);
    if (mine?.isWinner && !data.resync) successHaptic();
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
    clearStageTimer();
  }

  function onSync(data: SyncPayload) {
    roundSkipped = false;
    skipReason = "";
    subPhase = data.stage;
    // M21: a refreshed phone needs the current stage deadline to rebuild its
    // countdown; the one-shot stage broadcasts carry the same fields.
    if (typeof data.durationMs === "number" && typeof data.serverTimestamp === "number") {
      startStageTimer(data.serverTimestamp, data.durationMs);
    }
    lastCall = data.lastCall === true;
    voices = data.voices ?? voices;
    ttsEnabled = data.ttsEnabled === true;
    if (data.searchProvider) searchProvider = data.searchProvider;
    if (Array.isArray(data.stockMedia)) stockMedia = data.stockMedia;
    assignedHeadline = data.assignedHeadline ?? assignedHeadline;
    headlineSubmitted = Boolean(data.headlineSubmitted);
    scriptVoiceSubmitted = Boolean(data.scriptVoiceSubmitted);
    gifSelected = Boolean(data.gifSelected);
    logoSubmitted = Boolean(data.logoSubmitted);
    submittedCount = ({
      script_voice_submission: data.scriptVoiceCount,
      gif_selection: data.gifSelectedCount,
      logo_creation: data.logoSubmittedCount,
    } as Partial<Record<SubPhase, number>>)[data.stage] ?? data.submittedCount ?? submittedCount;
    totalPlayers = data.totalPlayers ?? totalPlayers;
    currentPresentationIndex = data.currentPresentationIndex ?? currentPresentationIndex;
    presentationOrder = data.presentationOrder ?? presentationOrder;
    // A refreshed phone keeps its unsubmitted work.
    if (!headlineSubmitted && data.headlineDraft && !headlineInput) {
      headlineInput = data.headlineDraft;
    }
    if (data.draft) {
      if (!scriptVoiceSubmitted && data.draft.script && !scriptInput) scriptInput = data.draft.script;
      if (!scriptVoiceSubmitted && data.draft.voicePresetId) selectedVoicePresetId = data.draft.voicePresetId;
      if (!gifSelected && data.draft.media) pickedMedia = data.draft.media;
      if (!logoSubmitted && data.draft.logoDesign) {
        logoDesign = parseIconDesign(data.draft.logoDesign) ?? logoDesign;
        lastLogoDraft = data.draft.logoDesign;
      }
    }
    restoreLocalDrafts();
    // G45-4: restore a vote already cast before the refresh.
    if (data.votedFor) {
      myVote = data.votedFor;
      voteConfirmed = true;
    }
    applySubmission(data.submission);
  }

  function isMediaEntry(value: unknown): value is MediaEntry {
    if (!isRecord(value)) return false;
    const fields = ["provider", "providerAssetId", "label", "previewUrl", "playbackUrl", "fallbackImageUrl", "mimeType"];
    return fields.every((field) => typeof value[field] === "string");
  }

  /**
   * After the server's sync: this phone's copy of the current stage's part is
   * newer than the server's draft (it holds what never got through), so it
   * wins, and goes to the server as a draft again. A part the server already
   * holds is dropped (other stages' parts go when the stage changes, below).
   */
  function restoreLocalDrafts() {
    if (headlineSubmitted) localDrafts.clear("headline");
    if (scriptVoiceSubmitted) localDrafts.clear("script");
    if (gifSelected) localDrafts.clear("media");
    if (logoSubmitted) localDrafts.clear("logo");
    if (subPhase === "headline_submission" && !headlineSubmitted) {
      const headline = localDrafts.load("headline", isString);
      if (headline) {
        headlineInput = headline.slice(0, MAX_HEADLINE_LENGTH);
        queueHeadlineDraftSync();
      }
    } else if (subPhase === "script_voice_submission" && !scriptVoiceSubmitted) {
      const saved = localDrafts.load("script", isRecord);
      if (saved) {
        scriptInput = textField(saved, "script", MAX_SCRIPT_LENGTH);
        const voiceId = textField(saved, "voicePresetId", 64);
        if (voiceId) selectedVoicePresetId = voiceId;
        queueDraft({ script: scriptInput, voicePresetId: selectedVoicePresetId });
      }
    } else if (subPhase === "gif_selection" && !gifSelected) {
      const media = localDrafts.load("media", isMediaEntry);
      if (media) {
        pickedMedia = media;
        queueDraft({ media }, 150);
      }
    } else if (subPhase === "logo_creation" && !logoSubmitted) {
      // Setting the drawing files it with the server again (onLogoChanged).
      const logo = localDrafts.load("logo", isString);
      if (logo) logoDesign = parseIconDesign(logo) ?? logoDesign;
    }
  }

  // A new stage: the parts of the other stages are over. (A resync replays the
  // stage's opening message before the sync, so the current part survives.)
  $: if (subPhase !== "waiting") {
    for (const part of Object.keys(LOCAL_DRAFT_STAGE) as LocalDraftPart[]) {
      if (LOCAL_DRAFT_STAGE[part] !== subPhase) localDrafts.clear(part);
    }
  }

  onMount(() => {
    unsubs = [
      room.onMessage("headline_submission_start", onHeadlineSubmissionStart),
      room.onMessage("headline_submission_update", onProgress),
      room.onMessage("headline_submission_confirmed", onHeadlineSubmissionConfirmed),
      room.onMessage("headline_submission_rejected", onHeadlineSubmissionRejected),
      room.onMessage("headline_assigned", onHeadlineAssigned),
      room.onMessage("headline_assignment_reveal", onHeadlineAssignmentReveal),
      room.onMessage("script_voice_submission_start", onScriptVoiceSubmissionStart),
      room.onMessage("script_voice_confirmed", onScriptVoiceConfirmed),
      room.onMessage("script_voice_update", onProgress),
      room.onMessage("gif_selection_start", onGifSelectionStart),
      room.onMessage("gif_select_confirmed", onGifSelectConfirmed),
      room.onMessage("gif_select_update", onProgress),
      room.onMessage("logo_creation_start", onLogoCreationStart),
      room.onMessage("logo_submit_confirmed", onLogoSubmitConfirmed),
      room.onMessage("logo_submit_update", onProgress),
      room.onMessage("media_search_results", onMediaSearchResults),
      room.onMessage("stage_last_call", onStageLastCall),
      room.onMessage("nb_autofiled", onAutoFiled),
      room.onMessage("nb_voice_preview", onVoicePreview),
      room.onMessage("broadcast_buffering_start", onBroadcastBufferingStart),
      room.onMessage("presentation_prepare", onPresentationPrepare),
      room.onMessage("presentation_start", onPresentationStart),
      room.onMessage("presentation_end", onPresentationEnd),
      room.onMessage("voting_start", onVotingStart),
      room.onMessage("vote_confirmed", onVoteConfirmed),
      room.onMessage("vote_rejected", onVoteRejected),
      room.onMessage("vote_count_update", onVoteCountUpdate),
      room.onMessage("round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
      room.onMessage("news_broadcast_sync", onSync),
    ];

    // Resync after a refresh: the server replays the current stage snapshot
    // (voting entries, presentation, results…) then this phone's private
    // state (drafts, submitted flags, its vote).
    requestRoundState(room);
  });

  onDestroy(() => {
    clearTransientTimers();
    localDrafts.close();
    stopPreviews();
    previewPlayer.destroy();
    // C22: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ──────────────────────────────────────────────────────────────

  $: headlineTrimmed = headlineInput.trim();
  $: headlineWordCount = headlineTrimmed.split(/\s+/).filter(Boolean).length;
  $: headlineValid = headlineTrimmed.length >= MIN_HEADLINE_LENGTH && headlineWordCount >= 2;
  $: canSubmitHeadline = !headlineSubmitted && headlineValid;
  $: availableVoices = voices.filter((voice) => voice.available);
  $: comingSoonVoices = voices.length - availableVoices.length;
  $: selectedVoice = voices.find((voice) => voice.id === selectedVoicePresetId) ?? availableVoices[0] ?? null;
  $: if (voices.length > 0 && !voices.some((voice) => voice.id === selectedVoicePresetId && voice.available)) {
    const fallbackVoice = voices.find((voice) => voice.available);
    if (fallbackVoice) selectedVoicePresetId = fallbackVoice.id;
  }
  $: canSubmitScriptVoice = Boolean(assignedHeadline) && Boolean(scriptInput.trim()) && (!ttsEnabled || Boolean(selectedVoice?.available));
  $: gridMedia = mediaSearchResults.length > 0 ? mediaSearchResults : stockMedia;
  $: showingSearch = mediaSearchResults.length > 0 && !searchFallback;
  $: myResult = results?.entries.find((entry) => entry.playerId === me?.id) ?? null;
  $: winningEntries = results?.entries.filter((entry) => entry.isWinner) ?? [];
  $: maxVotes = Math.max(1, ...(results?.entries ?? []).map((entry) => entry.voteCount));
  $: progressFraction = totalPlayers > 0 ? Math.min(1, submittedCount / totalPlayers) : 0;
  $: voteFraction = totalVoters > 0 ? Math.min(1, votesIn / totalVoters) : 0;
  $: myStageDone =
    (subPhase === "headline_submission" && headlineSubmitted) ||
    (subPhase === "script_voice_submission" && scriptVoiceSubmitted) ||
    (subPhase === "gif_selection" && gifSelected) ||
    (subPhase === "logo_creation" && logoSubmitted);
  $: onAirMine = !!currentPresentation && currentPresentation.entry.playerId === me?.id;
  $: upNextMine = !!prepareState && prepareState.upNext.playerId === me?.id;

  const AUTOFILE_COPY: Record<SegmentPart | "headline", { draft: string; stand_in: string }> = {
    headline: {
      draft: "Time ran out, so the newsroom filed the headline you were typing.",
      stand_in: "You didn't pitch a headline, so one came off the newsroom wire.",
    },
    script: {
      draft: "Time ran out, so the newsroom filed the script you were typing.",
      stand_in: "No script came in, so the anchor reads a newsroom stand-in.",
    },
    visual: {
      draft: "Time ran out, so the newsroom used the visual you tapped.",
      stand_in: "No visual picked, so your segment airs the stock frame.",
    },
    logo: {
      draft: "Time ran out, so the newsroom filed your logo as it was.",
      stand_in: "No logo drawn, so your station airs with the plain newsroom bug.",
    },
  };

  interface HeaderMeta {
    eyebrow: string;
    icon: IconName;
    title: string;
    progressLabel?: string;
  }

  $: header = ((): HeaderMeta | null => {
    switch (subPhase) {
      case "headline_submission":
        return { eyebrow: "Newsroom pitch", icon: "pencil", title: "Write a ridiculous breaking headline", progressLabel: "Headlines in" };
      case "script_voice_submission":
        return { eyebrow: "Script desk", icon: "mic", title: ttsEnabled ? "Write the script, pick a voice" : "Write the anchor script", progressLabel: "Scripts in" };
      case "gif_selection":
        return { eyebrow: "Visual desk", icon: "film", title: "Pick the footage", progressLabel: "Visuals in" };
      case "logo_creation":
        return { eyebrow: "Graphics desk", icon: "palette", title: "Draw your station logo", progressLabel: "Logos in" };
      case "voting":
        return { eyebrow: "Town poll", icon: "vote", title: "Vote for the best broadcast" };
      default:
        return null;
    }
  })();

  interface Action {
    label: string;
    doneLabel: string;
    disabled: boolean;
    busy: boolean;
    done: boolean;
    run: () => void;
    testid: string;
  }

  $: action = ((): Action | null => {
    switch (subPhase) {
      case "headline_submission":
        return { label: "Submit headline", doneLabel: "Headline filed", disabled: !canSubmitHeadline, busy: headlineSubmitting, done: headlineSubmitted, run: submitHeadline, testid: "nb-submit-headline" };
      case "script_voice_submission":
        return { label: ttsEnabled ? "File script + voice" : "File script", doneLabel: "Script filed", disabled: !canSubmitScriptVoice, busy: scriptVoiceSubmitting, done: scriptVoiceSubmitted, run: submitScriptVoice, testid: "nb-submit-script" };
      case "gif_selection":
        return { label: pickedMedia ? "Use this visual" : "Tap a visual first", doneLabel: "Visual locked in", disabled: !pickedMedia, busy: gifSubmitting, done: gifSelected, run: submitGif, testid: "nb-submit-visual" };
      case "logo_creation":
        return { label: "Submit logo", doneLabel: "Logo filed", disabled: false, busy: logoSubmitting, done: logoSubmitted, run: submitLogo, testid: "nb-submit-logo" };
      default:
        return null;
    }
  })();
</script>

<div class="nb-phone flex-1 flex w-full flex-col items-center justify-start gap-4 overflow-y-auto rounded-[28px] border border-app-strong bg-app-overlay px-4 pt-4" style="--game-accent: #dc2626; --game-accent-strong: #b91c1c;" data-testid="news-broadcast-player" data-subphase={subPhase}>
  {#if roundSkipped}
    <div class="flex-1 flex items-center justify-center">
      <div class="panel w-full max-w-sm p-6 text-center space-y-3">
        <IconTile name="close" size="3.5rem" />
        <h2 class="text-2xl font-black text-app-primary">Round skipped</h2>
        <p class="text-sm text-app-secondary">{skipReason}</p>
      </div>
    </div>

  {:else if subPhase === "waiting"}
    <div class="flex-1 flex items-center justify-center">
      <div class="w-full max-w-sm p-6 text-center space-y-4">
        <div class="animate-pop-in"><IconTile name="mark-news-broadcast" size="4.5rem" /></div>
        <h2 class="text-2xl font-black text-app-primary">News Broadcast</h2>
        <p class="text-sm text-app-secondary">The control room is warming up. Keep your phone ready.</p>
      </div>
    </div>

  {:else}
    {#if header}
      <header class="w-full max-w-md flex items-start justify-between gap-3">
        <div class="min-w-0 space-y-1">
          <p class="eyebrow flex items-center gap-1.5"><Icon name={header.icon} size="1.35em" /> {header.eyebrow}</p>
          <h2 class="text-2xl font-black leading-tight text-app-primary">{header.title}</h2>
        </div>
        {#key lastCall}
          <span class="nb-timer chip flex-none font-mono font-black" class:nb-hot={lastCall || (timeLeft > 0 && timeLeft < 10)} class:animate-shake={lastCall} data-testid="nb-phone-timer">
            <Icon name="timer" size="1.2em" /> {Math.ceil(timeLeft)}s
          </span>
        {/key}
      </header>
      {#if lastCall && !myStageDone}
        <p class="nb-last-call w-full max-w-md rounded-2xl px-4 py-3 text-sm font-bold" role="status" data-testid="nb-last-call">Last call! Everyone else is in. Whatever you have gets filed when the clock runs out.</p>
      {/if}
      {#if header.progressLabel}
        <div class="w-full max-w-md flex items-center gap-3 text-sm text-app-secondary" data-testid="nb-progress">
          <span class="flex-none">{header.progressLabel}</span>
          <div class="h-2 flex-1 overflow-hidden rounded-full bg-app-surface-alt">
            <div class="nb-bar-fill h-full w-full rounded-full" style="transform: scaleX({progressFraction})"></div>
          </div>
          <span class="flex-none font-black text-app-primary">{submittedCount} / {totalPlayers}</span>
        </div>
      {/if}
    {/if}

    {#if subPhase === "headline_submission"}
      <div class="w-full max-w-md space-y-3">
        <div class="panel p-4 space-y-3">
          <label class="field-label" for="nb-headline">Your headline</label>
          <textarea
            id="nb-headline"
            rows="3"
            maxlength={MAX_HEADLINE_LENGTH}
            bind:value={headlineInput}
            on:input={queueHeadlineDraftSync}
            disabled={headlineSubmitted}
            class="w-full rounded-2xl border border-app bg-app-base px-4 py-3 text-lg font-semibold text-app-primary placeholder-app focus:border-game-accent focus:outline-none disabled:opacity-60"
            placeholder="Mayor denies rumors of secret alpaca emergency task force"
            data-testid="nb-headline-input"
          ></textarea>
          <div class="flex items-center justify-between gap-3 text-xs">
            <span class="flex items-center gap-1.5 {headlineValid ? 'nb-ok-text font-semibold' : 'text-app-muted'}">
              {#if headlineValid}<Icon name="check" />{/if}
              At least {MIN_HEADLINE_LENGTH} characters and two words
            </span>
            <span class={headlineValid ? "nb-ok-text font-semibold" : "text-app-faint"}>{headlineInput.length}/{MAX_HEADLINE_LENGTH}</span>
          </div>
          {#if headlineError}
            <p class="form-error" role="alert">{headlineError}</p>
          {/if}
        </div>
        {#if headlineSubmitted}
          <div class="nb-ok animate-pop-in flex items-center gap-3 rounded-2xl px-4 py-3 text-sm text-app-primary" data-testid="nb-headline-filed">
            <Icon name="check" size="1.5em" /> Headline filed. It goes to another producer's desk.
          </div>
        {/if}
      </div>

    {:else if subPhase === "assignment_reveal"}
      <div class="w-full max-w-md flex-1 flex flex-col justify-center space-y-4 py-4">
        <div class="text-center space-y-2">
          <div class="flex justify-center"><IconTile name="swap" size="3.25rem" /></div>
          <p class="eyebrow">Assignment incoming</p>
          <h2 class="text-2xl font-black leading-tight text-app-primary">You're producing someone else's story</h2>
        </div>
        <div class="nb-flip nb-story panel p-5 space-y-2 text-center" data-testid="nb-assigned-card">
          <p class="eyebrow">Your breaking story</p>
          <p class="text-xl font-black leading-snug text-app-primary">{assignedHeadline || "Checking the newsroom feed…"}</p>
        </div>
        <p class="text-sm text-center text-app-secondary">Next: write the anchor script{ttsEnabled ? " and pick a voice" : ""}, then a visual, then your station logo.</p>
        {#if autoFiled?.part === "headline"}
          <p class="nb-note rounded-2xl px-4 py-3 text-sm text-app-secondary" data-testid="nb-autofiled">{AUTOFILE_COPY.headline[autoFiled.used]}</p>
        {/if}
      </div>

    {:else if subPhase === "script_voice_submission"}
      <div class="w-full max-w-md space-y-3">
        <div class="nb-story panel p-4 space-y-1">
          <p class="eyebrow">Your headline</p>
          <p class="text-lg font-black leading-snug text-app-primary">{assignedHeadline}</p>
        </div>

        <div class="panel p-4 space-y-2">
          <div class="flex items-center justify-between">
            <label class="field-label" for="nb-script">Anchor script</label>
            <span class={`text-xs ${MAX_SCRIPT_LENGTH - scriptInput.length < 30 ? "nb-warn-text font-semibold" : "text-app-faint"}`}>{scriptInput.length}/{MAX_SCRIPT_LENGTH}</span>
          </div>
          <textarea
            id="nb-script"
            rows="4"
            maxlength={MAX_SCRIPT_LENGTH}
            bind:value={scriptInput}
            on:input={onScriptInput}
            on:blur={flushDraft}
            disabled={scriptVoiceSubmitted}
            class="w-full rounded-2xl border border-app bg-app-base px-4 py-3 text-app-primary placeholder-app focus:border-game-accent focus:outline-none disabled:opacity-60"
            placeholder="Good evening. Witnesses say the raccoon accepted the award before anyone realized it was not an employee…"
            data-testid="nb-script-input"
          ></textarea>
          <p class="text-xs text-app-muted">The anchor reads your headline first, then this. What you type is saved as you go.</p>
        </div>

        {#if ttsEnabled && availableVoices.length > 0}
          <div class="panel p-4 space-y-2" data-testid="nb-voice-picker">
            <div class="flex items-baseline justify-between gap-3">
              <p class="field-label">Anchor voice</p>
              <p class="text-xs text-app-muted">Tap a speaker to hear it</p>
            </div>
            <div class="grid gap-2" role="radiogroup" aria-label="Anchor voice">
              {#each availableVoices as voice (voice.id)}
                {@const preview = previewStates[voice.id] ?? "idle"}
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    role="radio"
                    aria-checked={voice.id === selectedVoicePresetId}
                    disabled={scriptVoiceSubmitted}
                    class="nb-choice flex min-h-[44px] min-w-0 flex-1 items-center justify-between gap-3 rounded-2xl border px-4 py-2.5 text-left disabled:opacity-60"
                    class:picked={voice.id === selectedVoicePresetId}
                    on:click={() => chooseVoice(voice)}
                    data-testid="nb-voice"
                  >
                    <span class="min-w-0">
                      <span class="block font-semibold text-app-primary">{voice.label}</span>
                      {#if voice.tone}<span class="block text-xs text-app-secondary">{voice.tone}</span>{/if}
                    </span>
                    {#if voice.id === selectedVoicePresetId}<Icon name="check" size="1.4em" />{/if}
                  </button>
                  <!-- Preview: plays on this phone only. -->
                  <button
                    type="button"
                    class="nb-preview icon-btn flex-none"
                    class:nb-preview-on={preview === "playing"}
                    class:nb-preview-ready={preview === "ready"}
                    aria-label={previewLabel(voice.label, preview)}
                    aria-pressed={preview === "playing"}
                    aria-busy={preview === "loading"}
                    on:click={() => togglePreview(voice)}
                    data-testid="nb-voice-preview"
                    data-voice-id={voice.id}
                    data-state={preview}
                  >
                    {#if preview === "loading"}
                      <span class="spinner !h-5 !w-5 !border-2" aria-hidden="true"></span>
                    {:else if preview === "playing"}
                      <span class="nb-eq" aria-hidden="true"><span></span><span></span><span></span></span>
                    {:else if preview === "unavailable"}
                      <Icon name="speaker-off" size="1.4em" />
                    {:else}
                      <Icon name="speaker" size="1.4em" />
                    {/if}
                  </button>
                </div>
              {/each}
            </div>
            {#if previewNote}
              <p class="text-xs text-app-muted" role="status" data-testid="nb-voice-preview-status">{previewNote}</p>
            {/if}
            {#if comingSoonVoices > 0}
              <p class="text-xs text-app-muted">More voices coming soon.</p>
            {/if}
          </div>
        {/if}

        {#if scriptVoiceSubmitted}
          <div class="nb-ok animate-pop-in flex items-center gap-3 rounded-2xl px-4 py-3 text-sm text-app-primary" data-testid="nb-script-filed">
            <Icon name="check" size="1.5em" />
            <span>Script filed.{#if scriptVoiceEstimatedSpeechMs > 0} The anchor reads it in about {Math.max(1, Math.round(scriptVoiceEstimatedSpeechMs / 1000))} s.{/if}</span>
          </div>
        {/if}
        {#if scriptVoiceError}
          <p class="form-error" role="alert">{scriptVoiceError}</p>
        {/if}
      </div>

    {:else if subPhase === "gif_selection"}
      <div class="w-full max-w-md space-y-3">
        <div class="nb-story panel px-4 py-3">
          <p class="eyebrow">Your headline</p>
          <p class="font-black leading-snug text-app-primary">{assignedHeadline || "Waiting for your headline…"}</p>
        </div>
        {#if autoFiled?.part === "script"}
          <p class="nb-note rounded-2xl px-4 py-3 text-sm text-app-secondary" data-testid="nb-autofiled">{AUTOFILE_COPY.script[autoFiled.used]}</p>
        {/if}

        <div class="panel p-3 space-y-2">
          <label class="field-label" for="nb-search">{searchProvider === "klipy" ? "Search GIFs" : "Search the studio's stock clips"}</label>
          <div class="flex gap-2">
            <input
              id="nb-search"
              type="search"
              enterkeyhint="search"
              bind:value={mediaSearchQuery}
              on:input={onSearchInput}
              on:keydown={(event) => { if (event.key === "Enter") runMediaSearch(); }}
              disabled={gifSelected}
              placeholder={searchProvider === "klipy" ? "raccoon, explosion, penguin…" : "cat, rocket, dance, scream…"}
              class="min-w-0 flex-1 rounded-2xl border border-app bg-app-surface-alt px-4 py-3 text-app-primary placeholder-app focus:border-game-accent focus:outline-none disabled:opacity-60"
              data-testid="nb-search-input"
            />
            <button type="button" class="btn btn-secondary flex-none" aria-label="Search" disabled={mediaSearchQuery.trim().length < 2 || gifSelected} on:click={runMediaSearch}>
              {#if isSearching}<span class="spinner !h-5 !w-5 !border-2" aria-hidden="true"></span>{:else}<Icon name="search" size="1.3em" />{/if}
            </button>
          </div>
          {#if searchFallback && lastSearchedQuery}
            <p class="text-xs text-app-muted" role="status">Nothing for “{lastSearchedQuery}”. Here are the studio's stock clips instead.</p>
          {/if}
        </div>

        {#if pickedMedia}
          <div class="panel overflow-hidden p-0" data-testid="nb-picked-visual">
            <div class="h-44">
              <NewsBroadcastMedia media={pickedMedia} variant="full" />
            </div>
            <p class="flex items-center gap-2 px-4 py-2.5 text-sm font-semibold text-app-primary">
              {#if gifSelected}<Icon name="check" size="1.3em" />{/if}
              <span class="truncate">{isStockFrame(pickedMedia) ? "Stock frame: Technical Difficulties" : pickedMedia.label}</span>
            </p>
          </div>
        {/if}

        <div class="space-y-2">
          <p class="eyebrow">{showingSearch ? `Results for “${lastSearchedQuery}”` : "Studio stock clips"}</p>
          <div class="grid grid-cols-2 gap-2.5" data-testid="nb-media-grid">
            <!-- The stock frame is always there, so the stage can always be finished. -->
            <button
              type="button"
              class="nb-tile-btn overflow-hidden rounded-2xl border text-left disabled:opacity-60"
              class:picked={isStockFrame(pickedMedia)}
              aria-pressed={isStockFrame(pickedMedia)}
              disabled={gifSelected}
              on:click={() => pickMedia(FALLBACK_MEDIA)}
              data-testid="nb-stock-frame"
            >
              <span class="block h-24"><NewsBroadcastMedia media={FALLBACK_MEDIA} variant="thumb" /></span>
              <span class="block truncate px-2.5 py-1.5 text-xs font-semibold text-app-secondary">Stock frame</span>
            </button>
            {#each gridMedia as media (`${media.provider}:${media.providerAssetId}`)}
              {@const picked = sameMedia(media, pickedMedia)}
              <button
                type="button"
                class="nb-tile-btn overflow-hidden rounded-2xl border text-left disabled:opacity-60"
                class:picked
                aria-pressed={picked}
                disabled={gifSelected}
                on:click={() => pickMedia(media)}
                data-testid="nb-media-option"
                data-stock={isStockClipMedia(media)}
              >
                <span class="block h-24"><NewsBroadcastMedia {media} variant="thumb" playing={picked} /></span>
                <span class="block truncate px-2.5 py-1.5 text-xs font-semibold text-app-secondary">{media.label}</span>
              </button>
            {/each}
          </div>
        </div>
        {#if gifError}
          <p class="form-error" role="alert">{gifError}</p>
        {/if}
      </div>

    {:else if subPhase === "logo_creation"}
      <div class="w-full max-w-md space-y-3">
        {#if autoFiled?.part === "visual"}
          <p class="nb-note rounded-2xl px-4 py-3 text-sm text-app-secondary" data-testid="nb-autofiled">{AUTOFILE_COPY.visual[autoFiled.used]}</p>
        {/if}
        <div class="panel p-4 space-y-2">
          <p class="text-sm text-app-secondary">Your logo sits on the anchor desk and in the corner of the screen while your segment airs. Your drawing is saved as you go.</p>
          <div class="rounded-2xl border border-app bg-app-surface p-3">
            <IconDesignEditor
              bind:design={logoDesign}
              previewName="Station logo"
              previewSize={120}
              disabled={logoSubmitted}
            />
          </div>
        </div>
        {#if logoSubmitted}
          <div class="nb-ok animate-pop-in flex items-center gap-3 rounded-2xl px-4 py-3 text-sm text-app-primary" data-testid="nb-logo-filed">
            <Icon name="check" size="1.5em" /> Logo filed. Eyes on the TV soon.
          </div>
        {/if}
        {#if logoError}
          <p class="form-error" role="alert">{logoError}</p>
        {/if}
      </div>

    {:else if subPhase === "buffering"}
      <div class="w-full max-w-sm flex-1 flex flex-col items-center justify-center gap-4 text-center">
        <div class="nb-beacon relative grid h-28 w-28 place-items-center" aria-hidden="true">
          <span class="nb-ring"></span><span class="nb-ring" style="animation-delay: 0.8s"></span>
          <IconTile name="broadcast" size="4rem" />
        </div>
        <h2 class="text-2xl font-black text-app-primary">Cueing the control room</h2>
        <p class="text-sm text-app-secondary">Tonight's segments are lining up. Eyes on the TV.</p>
        {#if autoFiled?.part === "logo"}
          <p class="nb-note rounded-2xl px-4 py-3 text-sm text-app-secondary" data-testid="nb-autofiled">{AUTOFILE_COPY.logo[autoFiled.used]}</p>
        {/if}
      </div>

    {:else if subPhase === "presentation"}
      <div class="w-full max-w-sm flex-1 flex flex-col items-center justify-center gap-5 text-center" data-testid="nb-phone-on-air">
        <p class="nb-onair inline-flex items-center gap-2 rounded-full px-4 py-1.5 text-sm font-black uppercase tracking-[0.2em] text-white"><span class="nb-onair-dot"></span>On air</p>
        {#if currentPresentation}
          <p class="eyebrow">Story {currentPresentation.index + 1} of {currentPresentation.total}</p>
          {#if onAirMine}
            {#key currentPresentation.index}
              <div class="nb-ok animate-pop-in w-full rounded-3xl px-5 py-5 space-y-2" data-testid="nb-your-segment">
                <div class="flex justify-center"><IconTile name="tv" size="3.5rem" /></div>
                <p class="text-xl font-black text-app-primary">Your segment is live!</p>
                <p class="text-sm text-app-secondary">Look up: your sticker is behind the anchor desk.</p>
              </div>
            {/key}
          {:else}
            <IconTile name="tv" size="4rem" />
            <h2 class="text-2xl font-black text-app-primary">Watch the TV</h2>
            <p class="text-sm text-app-secondary">{currentPresentation.entry.playerName}'s segment is on air.</p>
          {/if}
        {:else if prepareState}
          <p class="eyebrow">Story {prepareState.index + 1} of {prepareState.total}</p>
          <IconTile name="tv" size="4rem" />
          <h2 class="text-2xl font-black text-app-primary">{upNextMine ? "You're up next!" : "Up next"}</h2>
          <p class="text-sm text-app-secondary">{upNextMine ? "Your segment is about to air." : `${prepareState.upNext.playerName}'s story is about to air.`}</p>
        {:else}
          <IconTile name="tv" size="4rem" />
          <h2 class="text-2xl font-black text-app-primary">Watch the TV</h2>
        {/if}
      </div>

    {:else if subPhase === "voting"}
      <div class="w-full max-w-md space-y-3">
        <div class="w-full flex items-center gap-3 text-sm text-app-secondary">
          <span class="flex-none">Votes in</span>
          <div class="h-2 flex-1 overflow-hidden rounded-full bg-app-surface-alt">
            <div class="nb-bar-fill h-full w-full rounded-full" style="transform: scaleX({voteFraction})"></div>
          </div>
          <span class="flex-none font-black text-app-primary">{votesIn} / {totalVoters}</span>
        </div>

        {#if voteConfirmed}
          <div class="nb-ok animate-pop-in flex items-center gap-3 rounded-2xl px-4 py-3 text-sm text-app-primary" data-testid="nb-vote-locked">
            <Icon name="check" size="1.5em" /> <span>Vote locked in for <span class="font-bold">{getPlayerName(myVote)}</span>.</span>
          </div>
        {:else if voteRejected}
          <p class="form-error" role="alert">{voteRejected}</p>
        {/if}

        {#if votingEntries.length === 0}
          <div class="panel p-5 text-center text-sm text-app-muted">
            Nothing to vote on from this phone. Sit tight while the newsroom tallies.
          </div>
        {:else}
          {#each votingEntries as entry (entry.playerId)}
            <button
              type="button"
              class="nb-tile-btn w-full overflow-hidden rounded-3xl border text-left"
              class:picked={myVote === entry.playerId}
              aria-pressed={myVote === entry.playerId}
              disabled={voteConfirmed || Boolean(myVote)}
              on:click={() => castVote(entry.playerId)}
              data-testid="nb-vote-option"
            >
              <span class="block h-28"><NewsBroadcastMedia media={entry.selectedMedia} variant="thumb" playing={myVote === entry.playerId} /></span>
              <span class="flex items-start gap-3 p-4">
                <PlayerIcon player={state.players.get(entry.playerId) ?? { name: entry.playerName, iconDesign: "", iconEmoji: "", iconText: "", iconBgColor: "" }} size={36} />
                <span class="min-w-0 flex-1">
                  <span class="block font-black text-app-primary">{entry.playerName}</span>
                  <span class="block text-sm font-semibold text-app-secondary">{entry.assignedHeadline}</span>
                </span>
                {#if myVote === entry.playerId}<Icon name="vote" size="1.6em" />{/if}
              </span>
            </button>
          {/each}
        {/if}
      </div>

    {:else if subPhase === "results"}
      {#if myResult?.isWinner}
        <Confetti />
      {/if}
      <div class="w-full max-w-md space-y-3" data-testid="nb-phone-results">
        <div class="text-center space-y-1">
          <p class="eyebrow">Broadcast results</p>
          <h2 class="text-2xl font-black text-app-primary">
            {#if myResult?.isWinner}You won the broadcast!{:else}The newsroom has spoken{/if}
          </h2>
          {#if winningEntries.length > 0}
            <p class="text-sm text-app-secondary">Winner{winningEntries.length === 1 ? "" : "s"}: {winningEntries.map((entry) => entry.playerName).join(", ")}</p>
          {:else}
            <p class="text-sm text-app-muted">No audience favorite this time.</p>
          {/if}
        </div>

        {#if myResult}
          <div class="panel p-5 space-y-2 text-center {myResult.isWinner ? 'nb-win' : ''}" data-testid="nb-my-result">
            <p class="text-4xl font-black text-app-primary tabular-nums" data-testid="nb-my-votes">{shownVotes}</p>
            <p class="text-sm font-semibold text-app-secondary">vote{myResult.voteCount === 1 ? "" : "s"} for your segment · +{results?.scores[myResult.playerId] ?? 0} pts</p>
            <p class="text-sm text-app-muted">“{myResult.assignedHeadline}”{#if myResult.headlineAuthorName} · headline by {myResult.headlineAuthorName}{/if}</p>
            {#if myResult.standIns && myResult.standIns.length > 0}
              <p class="text-xs text-app-muted">The newsroom stood in for your {describeParts(myResult.standIns)}.</p>
            {/if}
          </div>
        {/if}

        <ul class="space-y-2">
          {#each results?.entries ?? [] as entry, index (entry.playerId)}
            <li class="nb-row relative overflow-hidden rounded-2xl border px-4 py-3 {entry.isWinner ? 'nb-row-win' : 'border-app bg-app-surface'}">
              <span class="nb-row-bar absolute inset-y-0 left-0 w-full" style="transform: scaleX({entry.voteCount / maxVotes}); animation-delay: {index * 120}ms" aria-hidden="true"></span>
              <span class="relative flex items-start justify-between gap-3">
                <span class="min-w-0">
                  <span class="block text-xs font-semibold text-app-muted">#{index + 1}{#if entry.isWinner} · winner{/if}</span>
                  <span class="block font-black text-app-primary break-words">{entry.playerName}</span>
                  <span class="block text-sm text-app-secondary break-words">{entry.assignedHeadline}</span>
                  {#if entry.headlineAuthorName}<span class="block text-xs text-app-muted">Headline by {entry.headlineAuthorName}</span>{/if}
                </span>
                <span class="flex-none text-right text-sm">
                  <span class="flex items-center justify-end gap-1 font-bold text-app-primary"><Icon name="vote" /> {entry.voteCount}</span>
                  <span class="nb-ok-text block font-semibold">+{results?.scores[entry.playerId] ?? 0}</span>
                </span>
              </span>
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    {#if action}
      <div class="nb-actionbar sticky bottom-0 z-10 mt-auto w-full max-w-md pt-3">
        <button
          type="button"
          class="btn btn-lg btn-block {action.done ? 'btn-success' : 'btn-primary'}"
          disabled={action.disabled || action.busy || action.done}
          aria-busy={action.busy}
          on:click={action.run}
          data-testid={action.testid}
        >
          {#if action.busy}
            <span class="spinner !h-5 !w-5 !border-2" aria-hidden="true"></span> Sending to the newsroom…
          {:else if action.done}
            <Icon name="check" mono size="1.3em" /> {action.doneLabel}
          {:else}
            {action.label}
          {/if}
        </button>
      </div>
    {:else}
      <div class="h-4 flex-none" aria-hidden="true"></div>
    {/if}
  {/if}
</div>

<style>
  .nb-actionbar {
    padding-bottom: calc(env(safe-area-inset-bottom) + 0.75rem);
    background: linear-gradient(to top, var(--bg-surface) 65%, transparent);
  }

  .nb-timer { gap: 0.35rem; }
  .nb-timer.nb-hot { color: #f87171; border-color: color-mix(in srgb, var(--game-accent) 45%, transparent); }
  :global(.light) .nb-timer.nb-hot { color: #b91c1c; }

  .nb-last-call {
    color: var(--text-primary);
    background: color-mix(in srgb, #f97316 16%, var(--bg-surface));
    border: 1px solid color-mix(in srgb, #f97316 50%, transparent);
  }

  .nb-bar-fill {
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 400ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }

  .nb-story { border-left: 4px solid var(--game-accent); }

  .nb-ok {
    border: 1px solid color-mix(in srgb, #22c55e 45%, transparent);
    background: color-mix(in srgb, #22c55e 12%, var(--bg-surface));
  }
  .nb-ok-text { color: #4ade80; }
  :global(.light) .nb-ok-text { color: #15803d; }
  .nb-warn-text { color: #fbbf24; }
  :global(.light) .nb-warn-text { color: #b45309; }
  .nb-note {
    border: 1px dashed var(--border-default);
    background: var(--bg-surface);
  }

  .nb-choice,
  .nb-tile-btn {
    border-color: var(--border-default);
    background: var(--bg-surface);
    transition: border-color 150ms ease, transform 150ms ease;
  }
  .nb-tile-btn:active:not(:disabled),
  .nb-choice:active:not(:disabled) { transform: scale(0.98); }
  .nb-choice.picked,
  .nb-tile-btn.picked {
    border-color: var(--game-accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--game-accent) 45%, transparent);
  }

  /* Reveal: the assigned headline card flips in. */
  .nb-flip {
    animation: nb-flip 420ms 120ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
    transform-origin: center;
  }
  @keyframes nb-flip {
    from { opacity: 0; transform: perspective(800px) rotateY(90deg); }
    to { opacity: 1; transform: perspective(800px) rotateY(0); }
  }

  .nb-onair { background: #dc2626; }
  .nb-onair-dot {
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 9999px;
    background: #fff;
    animation: nb-pulse 1.1s ease-in-out infinite alternate;
  }
  @keyframes nb-pulse {
    from { opacity: 1; transform: scale(1); }
    to { opacity: 0.35; transform: scale(0.7); }
  }

  .nb-ring {
    position: absolute;
    inset: 0;
    border-radius: 9999px;
    border: 3px solid var(--game-accent);
    opacity: 0;
    animation: nb-ring 1.6s ease-out infinite;
  }
  @keyframes nb-ring {
    from { transform: scale(0.45); opacity: 0.7; }
    to { transform: scale(1); opacity: 0; }
  }

  .nb-win {
    border: 2px solid color-mix(in srgb, #f59e0b 65%, transparent);
  }
  .nb-row-win {
    border-color: color-mix(in srgb, #f59e0b 60%, transparent);
    background: color-mix(in srgb, #f59e0b 10%, var(--bg-surface));
  }
  .nb-row-bar {
    transform-origin: left center;
    background: color-mix(in srgb, var(--game-accent) 12%, transparent);
    animation: nb-grow 700ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  @keyframes nb-grow {
    from { transform: scaleX(0); }
  }

  /* Voice preview speaker: equaliser bars while playing, a ring when the
   * clip is ready but the browser wants another tap. */
  .nb-preview { position: relative; }
  .nb-preview-on {
    color: #fff;
    background-color: var(--game-accent);
    border-color: var(--game-accent);
  }
  @media (hover: hover) and (pointer: fine) {
    .nb-preview-on:hover { color: #fff; background-color: var(--game-accent-strong); }
  }
  .nb-preview-ready::after {
    content: "";
    position: absolute;
    inset: -4px;
    border-radius: 1.1rem;
    border: 2px solid var(--game-accent);
    animation: nb-ready 1.2s ease-out infinite;
    pointer-events: none;
  }
  @keyframes nb-ready {
    from { transform: scale(0.9); opacity: 0.9; }
    to { transform: scale(1.12); opacity: 0; }
  }
  .nb-eq {
    display: inline-flex;
    align-items: flex-end;
    gap: 3px;
    height: 1.1rem;
  }
  .nb-eq span {
    width: 4px;
    height: 100%;
    border-radius: 2px;
    background: currentColor;
    transform-origin: bottom;
    animation: nb-eq 0.9s ease-in-out infinite;
  }
  .nb-eq span:nth-child(2) { animation-delay: -0.3s; }
  .nb-eq span:nth-child(3) { animation-delay: -0.6s; }
  @keyframes nb-eq {
    0%, 100% { transform: scaleY(0.35); }
    50% { transform: scaleY(1); }
  }

  @media (prefers-reduced-motion: reduce) {
    .nb-flip { animation: nb-fade 200ms both; }
    .nb-ring, .nb-onair-dot { animation: none; }
    .nb-eq span { animation: none; transform: scaleY(0.7); }
    .nb-preview-ready::after { animation: none; opacity: 0.8; }
  }
  @keyframes nb-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }
</style>
