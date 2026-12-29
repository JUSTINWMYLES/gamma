<script lang="ts">
  /**
   * NewsBroadcastTV.svelte — the shared screen for News Broadcast.
   *
   *  - Creation stages (headline, script, visual, logo) are a live control
   *    room: a tile per producer that gets stamped when they turn in, the
   *    stage clock (a "last call" cut shakes it and turns it orange) and a
   *    newsroom ticker.
   *  - On air is the newsroom from the design: a BREAKING NEWS sting between
   *    stories, then the anchor desk — the producer's sticker as the anchor,
   *    their station logo on the desk and as the corner bug, the chosen
   *    visual in the over-the-shoulder monitor, and a lower third with the
   *    headline. The anchor reads the headline then the script: the TTS audio
   *    when there is some, otherwise captions typed out at a reading pace.
   *    The newsroom stays dark in both themes (it is TV footage).
   *  - Voting, then results with growing vote bars and the winner's card.
   *
   * Display only: never sends messages (the server pushes resyncs).
   */
  import { onDestroy, onMount, createEventDispatcher } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel, DEFAULT_PLAYER_STATE } from "../../../../shared/types";
  import { getServerHttpBaseUrl } from "../../../../shared/colyseusClient";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    installNewsAudioUnlock,
    newsSoundEnabled,
    playBreakingNewsSting,
    playBroadcastFanfare,
    setNewsSoundEnabled,
  } from "../shared/newsBroadcastFx";
  import type { IconName } from "../../lib/icons";
  import NewsBroadcastMedia from "../shared/NewsBroadcastMedia.svelte";
  import {
    audioProgress,
    captionsProgress,
    describeParts,
    splitWords,
    spokenWords,
    wordsReadAt,
    type MediaEntry,
    type SegmentCredits,
  } from "../shared/newsBroadcast";

  const dispatch = createEventDispatcher<{
    musictrackchange: { trackId: "celebration" | null };
  }>();

  export let room: Room;
  export let state: RoomState;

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

  type CreationStage = "headline_submission" | "script_voice_submission" | "gif_selection" | "logo_creation";

  interface Unsubscribe {
    (): void;
  }

  interface PresentationPreparePayload {
    index: number;
    total: number;
    upNext: {
      playerId: string;
      playerName: string;
      assignedHeadline: string;
      logoDesign?: string;
    };
    durationMs: number;
    serverTimestamp: number;
  }

  interface PresentationEntryPayload extends SegmentCredits {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    script: string;
    spokenText?: string;
    headlineWordCount?: number;
    voicePresetId: string;
    voiceLabel: string;
    selectedMedia: MediaEntry;
    logoDesign: string;
    estimatedSpeechMs: number;
    artifactJobId: string | null;
    /**
     * Per-pod routing: the clip's path through the pod that holds it (e.g.
     * /ws/p/1/api/tts/audio/<id>), on the same host. Null or absent: the
     * usual base URL reaches it.
     */
    artifactPath?: string | null;
    artifactReady: boolean;
    captionsOnly: boolean;
  }

  interface VotingEntry {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    selectedMedia: MediaEntry;
    logoDesign?: string;
  }

  interface ResultEntry extends SegmentCredits {
    playerId: string;
    playerName: string;
    assignedHeadline: string;
    script: string;
    voicePresetId: string;
    voiceLabel: string;
    selectedMedia: MediaEntry;
    logoDesign?: string;
    estimatedSpeechMs: number;
    voteCount: number;
    isWinner: boolean;
  }

  interface StageTimed {
    durationMs: number;
    serverTimestamp: number;
    lastCall?: boolean;
  }

  function buildLogoPlayer(logoDesign: string, name: string): PlayerState {
    return {
      ...DEFAULT_PLAYER_STATE,
      id: `news-logo-${name}`,
      name,
      isConnected: true,
      iconDesign: logoDesign,
    };
  }

  /** The producer's own sticker (the anchor); a name-only stand-in if they left. */
  function anchorFor(playerId: string, name: string): Pick<PlayerState, "name" | "iconDesign" | "iconEmoji" | "iconText" | "iconBgColor"> {
    return state.players.get(playerId) ?? { ...DEFAULT_PLAYER_STATE, name };
  }

  const CREATION_COPY: Record<CreationStage, {
    eyebrow: string;
    icon: IconName;
    title: string;
    sub: string;
    subNoTts?: string;
    stamp: string;
    pending: string;
  }> = {
    headline_submission: {
      eyebrow: "Newsroom pitch",
      icon: "pencil",
      title: "Pitch tonight's ridiculous breaking news",
      sub: "Everyone writes one fake headline on their phone. The newsroom shuffles them before the anchors go live.",
      stamp: "Headline in",
      pending: "Writing…",
    },
    script_voice_submission: {
      eyebrow: "Script desk",
      icon: "mic",
      title: "Writing the anchor scripts",
      sub: "Each producer writes what their anchor says about somebody else's headline, and picks the voice.",
      subNoTts: "Each producer writes what their anchor says about somebody else's headline.",
      stamp: "Script in",
      pending: "Typing…",
    },
    gif_selection: {
      eyebrow: "Visual desk",
      icon: "film",
      title: "Finding the footage",
      sub: "Producers pick the clip that plays over the anchor's shoulder.",
      stamp: "Visual in",
      pending: "Searching…",
    },
    logo_creation: {
      eyebrow: "Graphics desk",
      icon: "palette",
      title: "Designing station logos",
      sub: "Every segment gets its own station. The logo goes on the anchor desk.",
      stamp: "Logo in",
      pending: "Drawing…",
    },
  };

  const TICKER_LINES = [
    "Anchors are in makeup",
    "Satellite truck reported missing, again",
    "Weather team still looking for the weather",
    "Interns fact-checking absolutely nothing",
    "Coffee machine declares a state of emergency",
    "Teleprompter operator asks for a raise",
    "Studio lights warming up",
    "Sources say sources are saying things",
  ];

  // §8.3: server URL resolution is async (native Preferences / web fallback);
  // resolve in onMount before any TTS audio playback.
  let SERVER_HTTP_BASE_URL = "";

  let subPhase: SubPhase = "waiting";
  let roundSkipped = false;
  let skipReason = "";
  let ttsEnabled = false;

  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let lastCall = false;
  let unsubs: Unsubscribe[] = [];

  let submittedCount = 0;
  // Who has turned in this stage (sent with each progress count): their tile
  // gets stamped.
  let submittedIds = new Set<string>();
  let totalPlayers = 0;

  // ── On air ────────────────────────────────────────────────────────────────
  let prepareState: PresentationPreparePayload | null = null;
  let standBy = false;
  let standByTimer: ReturnType<typeof setTimeout> | null = null;
  let currentPresentation: { index: number; total: number; entry: PresentationEntryPayload } | null = null;
  /** performance.now() at the segment's start (back-dated on a resync). */
  let segmentStartedAt = 0;
  let segmentDurationMs = 1;
  let segmentProgress = 0;
  /** How far the anchor has read the headline + script (0–1). */
  let readProgress = 0;
  let raf = 0;

  let presentationAudio: HTMLAudioElement | null = null;
  let presentationAudioJobId = "";
  let audioPlaying = false;
  let audioStarted = false;
  /** Autoplay refused or the file failed: pace the captions by the clock. */
  let audioFailed = false;

  let votingEntries: VotingEntry[] = [];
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

  let viewportH = 720;
  let reducedMotion = false;

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  function startTimer(serverTimestamp: number, durationMs: number) {
    const endTime = serverTimestamp + durationMs;
    clearTimer();

    const tick = () => {
      timeLeft = Math.max(0, (endTime - Date.now()) / 1000);
    };

    tick();
    timerInterval = setInterval(tick, 100);
  }

  function startStageTimer(data: StageTimed) {
    lastCall = data.lastCall === true;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function buildPresentationAudioUrl(entry: PresentationEntryPayload & { artifactJobId: string }): string {
    if (entry.artifactPath?.startsWith("/")) {
      try {
        return new URL(entry.artifactPath, SERVER_HTTP_BASE_URL).toString();
      } catch {
        // Fall through to the base URL.
      }
    }
    return `${SERVER_HTTP_BASE_URL}/api/tts/audio/${encodeURIComponent(entry.artifactJobId)}`;
  }

  function stopPresentationAudio() {
    presentationAudioJobId = "";
    audioPlaying = false;
    if (!presentationAudio) return;

    const audio = presentationAudio;
    presentationAudio = null;
    audio.pause();
    audio.currentTime = 0;
    audio.removeAttribute("src");
    audio.load();
  }

  /**
   * @param offsetMs  GX-02: a TV that (re)joined mid-segment resumes the
   *                  read-out where the room is instead of from the start.
   */
  function playPresentationAudio(entry: PresentationEntryPayload, offsetMs = 0) {
    audioStarted = false;
    audioFailed = false;
    if (entry.captionsOnly || !entry.artifactReady || !entry.artifactJobId) {
      stopPresentationAudio();
      return;
    }

    if (presentationAudio && presentationAudioJobId === entry.artifactJobId) {
      presentationAudio.currentTime = offsetMs / 1000;
      presentationAudio.play().catch(() => {
        audioFailed = true;
      });
      return;
    }

    stopPresentationAudio();

    presentationAudioJobId = entry.artifactJobId;
    const audio = new Audio(buildPresentationAudioUrl({ ...entry, artifactJobId: entry.artifactJobId }));
    presentationAudio = audio;
    audio.preload = "auto";
    const mine = () => presentationAudio === audio;
    audio.addEventListener("playing", () => {
      if (!mine()) return;
      audioPlaying = true;
      audioStarted = true;
    });
    audio.addEventListener("pause", () => {
      if (mine()) audioPlaying = false;
    });
    audio.addEventListener("ended", () => {
      if (mine()) audioPlaying = false;
    });
    audio.addEventListener("error", () => {
      if (!mine()) return;
      audioPlaying = false;
      audioFailed = true;
    });
    if (offsetMs > 0) {
      audio.addEventListener("loadedmetadata", () => {
        const offsetSecs = offsetMs / 1000;
        if (!Number.isFinite(audio.duration) || offsetSecs < audio.duration) {
          audio.currentTime = offsetSecs;
        } else {
          audio.pause();
        }
      }, { once: true });
    }
    audio.autoplay = true;
    audio.play().catch(() => {
      if (mine()) audioFailed = true;
    });
  }

  function stopSegmentLoop() {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
  }

  /** Per frame while a segment is on air: the read-out and segment progress. */
  function segmentFrame() {
    raf = 0;
    const presentation = currentPresentation;
    if (!presentation) return;
    const elapsed = performance.now() - segmentStartedAt;
    segmentProgress = Math.min(1, Math.max(0, elapsed / segmentDurationMs));

    const usesAudio = presentation.entry.artifactReady && !presentation.entry.captionsOnly && !audioFailed;
    let next = readProgress;
    if (usesAudio && presentationAudio) {
      if (presentationAudio.ended) next = 1;
      else if (audioStarted) next = audioProgress(presentationAudio.currentTime, presentationAudio.duration) ?? next;
      // Nothing playing 2 s in (still loading, or blocked): use the clock.
      else if (elapsed > 2_000) audioFailed = true;
    } else {
      next = captionsProgress(elapsed, segmentDurationMs);
    }
    readProgress = Math.max(readProgress, next);
    raf = requestAnimationFrame(segmentFrame);
  }

  function clearStandBy() {
    standBy = false;
    if (standByTimer) {
      clearTimeout(standByTimer);
      standByTimer = null;
    }
  }

  function resetRoundState() {
    stopPresentationAudio();
    stopSegmentLoop();
    clearStandBy();
    roundSkipped = false;
    skipReason = "";
    lastCall = false;
    submittedCount = 0;
    submittedIds = new Set();
    totalPlayers = 0;
    prepareState = null;
    currentPresentation = null;
    votingEntries = [];
    votesIn = 0;
    totalVoters = 0;
    results = null;
  }

  function enterCreationStage(stage: CreationStage, data: StageTimed & { totalPlayers?: number }) {
    stopPresentationAudio();
    subPhase = stage;
    submittedCount = 0;
    submittedIds = new Set();
    totalPlayers = data.totalPlayers ?? totalPlayers;
    startStageTimer(data);
  }

  function onProgress(data: { submitted?: number; selected?: number; total: number; submittedIds?: string[] }) {
    submittedCount = data.submitted ?? data.selected ?? submittedCount;
    if (Array.isArray(data.submittedIds)) submittedIds = new Set(data.submittedIds);
    totalPlayers = data.total;
  }

  function onHeadlineSubmissionStart(data: StageTimed & { totalPlayers: number }) {
    resetRoundState();
    enterCreationStage("headline_submission", data);
  }

  function onHeadlineAssignmentReveal(data: StageTimed & { ttsEnabled?: boolean }) {
    stopPresentationAudio();
    subPhase = "assignment_reveal";
    ttsEnabled = data.ttsEnabled === true;
    startStageTimer(data);
  }

  function onScriptVoiceSubmissionStart(data: StageTimed & { totalPlayers: number; ttsEnabled?: boolean }) {
    ttsEnabled = data.ttsEnabled === true;
    enterCreationStage("script_voice_submission", data);
  }

  function onGifSelectionStart(data: StageTimed & { totalPlayers: number }) {
    enterCreationStage("gif_selection", data);
  }

  function onLogoCreationStart(data: StageTimed & { totalPlayers: number }) {
    enterCreationStage("logo_creation", data);
  }

  function onStageLastCall(data: { stage: string; durationMs: number; serverTimestamp: number }) {
    if (data.stage !== subPhase) return;
    lastCall = true;
    startTimer(data.serverTimestamp, data.durationMs);
  }

  function onBroadcastBufferingStart(data: StageTimed) {
    stopPresentationAudio();
    stopSegmentLoop();
    subPhase = "buffering";
    prepareState = null;
    currentPresentation = null;
    startStageTimer(data);
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setNewsSoundEnabled(soundOn);
  }

  function onPresentationPrepare(data: PresentationPreparePayload) {
    stopPresentationAudio();
    stopSegmentLoop();
    clearStandBy();
    subPhase = "presentation";
    prepareState = data;
    currentPresentation = null;
    playBreakingNewsSting();
    // The server may hold the sting while the next read-out finishes
    // rendering; past the sting's own length it says "Stand by".
    standByTimer = setTimeout(() => {
      standBy = true;
    }, Math.max(2_600, data.durationMs + 600));
    startStageTimer(data);
  }

  function onPresentationStart(data: {
    index: number;
    total: number;
    entry: PresentationEntryPayload;
    durationMs: number;
    serverTimestamp: number;
    /** Set on a resync snapshot: time already elapsed in this segment. */
    elapsedMs?: number;
  }) {
    clearStandBy();
    subPhase = "presentation";
    prepareState = null;
    currentPresentation = {
      index: data.index,
      total: data.total,
      entry: data.entry,
    };
    const elapsed = Math.max(0, data.elapsedMs ?? 0);
    segmentStartedAt = performance.now() - elapsed;
    segmentDurationMs = Math.max(1, elapsed + data.durationMs);
    segmentProgress = 0;
    readProgress = 0;
    startTimer(data.serverTimestamp, data.durationMs);
    playPresentationAudio(data.entry, elapsed);
    stopSegmentLoop();
    raf = requestAnimationFrame(segmentFrame);
  }

  function onPresentationEnd() {
    stopPresentationAudio();
    readProgress = 1;
    clearTimer();
  }

  function onVotingStart(data: StageTimed & { totalVoters: number; entries: VotingEntry[] }) {
    stopPresentationAudio();
    stopSegmentLoop();
    clearStandBy();
    subPhase = "voting";
    currentPresentation = null;
    prepareState = null;
    votingEntries = data.entries ?? [];
    votesIn = 0;
    totalVoters = data.totalVoters;
    startStageTimer(data);
  }

  function onVoteCountUpdate(data: { votesIn: number; totalVoters: number }) {
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
  }

  function onRoundResult(data: {
    winner: string | null;
    winners?: string[];
    scores: Record<string, number>;
    entries: ResultEntry[];
    presentationOrder: string[];
    totalVotes: number;
    participationPoints: number;
  }) {
    const fresh = subPhase !== "results";
    stopPresentationAudio();
    stopSegmentLoop();
    subPhase = "results";
    results = data;
    clearTimer();
    if (fresh) playBroadcastFanfare();
  }

  function onRoundSkipped(data: { reason: string }) {
    stopPresentationAudio();
    stopSegmentLoop();
    roundSkipped = true;
    skipReason = data.reason;
    clearTimer();
  }

  onMount(() => {
    soundOn = newsSoundEnabled();
    removeAudioUnlock = installNewsAudioUnlock();
    // §8.3: resolve the HTTP base URL for TTS audio playback (async now).
    void getServerHttpBaseUrl().then((url) => {
      SERVER_HTTP_BASE_URL = url;
    });

    let motionQuery: MediaQueryList | null = null;
    const onMotionChange = () => {
      reducedMotion = motionQuery?.matches ?? false;
    };
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
      onMotionChange();
      motionQuery.addEventListener?.("change", onMotionChange);
    }

    unsubs = [
      room.onMessage("headline_submission_start", onHeadlineSubmissionStart),
      room.onMessage("headline_submission_update", onProgress),
      room.onMessage("headline_assignment_reveal", onHeadlineAssignmentReveal),
      room.onMessage("script_voice_submission_start", onScriptVoiceSubmissionStart),
      room.onMessage("script_voice_update", onProgress),
      room.onMessage("gif_selection_start", onGifSelectionStart),
      room.onMessage("gif_select_update", onProgress),
      room.onMessage("logo_creation_start", onLogoCreationStart),
      room.onMessage("logo_submit_update", onProgress),
      room.onMessage("stage_last_call", onStageLastCall),
      room.onMessage("broadcast_buffering_start", onBroadcastBufferingStart),
      room.onMessage("presentation_prepare", onPresentationPrepare),
      room.onMessage("presentation_start", onPresentationStart),
      room.onMessage("presentation_end", onPresentationEnd),
      room.onMessage("voting_start", onVotingStart),
      room.onMessage("vote_count_update", onVoteCountUpdate),
      room.onMessage("round_result", onRoundResult),
      room.onMessage("round_skipped", onRoundSkipped),
      () => motionQuery?.removeEventListener?.("change", onMotionChange),
    ];
  });

  onDestroy(() => {
    stopPresentationAudio();
    stopSegmentLoop();
    clearStandBy();
    clearTimer();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: if (state.phase !== "in_round") {
    stopPresentationAudio();
  }

  $: creationStage = (subPhase === "headline_submission" || subPhase === "script_voice_submission" || subPhase === "gif_selection" || subPhase === "logo_creation")
    ? subPhase
    : null;
  $: creationCopy = creationStage ? CREATION_COPY[creationStage] : null;
  $: roster = [...state.players.values()];
  // Control-room monitor wall: one "monitor" per producer, sized so the wall
  // fills the space between the header and the ticker (≤ 3 → one row).
  $: roomCols = roster.length <= 3 ? Math.max(1, roster.length) : roster.length <= 8 ? 4 : Math.min(6, Math.ceil(roster.length / 3));
  $: roomRows = Math.max(1, Math.ceil(roster.length / roomCols));
  $: roomAvatar = Math.round(viewportH * Math.min(0.15, 0.36 / roomRows));
  $: tickerText = `Tonight: ${Math.max(roster.length, 1)} stories nobody asked for  •  ${TICKER_LINES.join("  •  ")}  •  `;

  // ── On-air derived state ─────────────────────────────────────────────────
  $: entry = currentPresentation?.entry ?? null;
  $: words = entry ? spokenWords(entry) : [];
  $: headlineSpokenCount = entry
    ? Math.min(words.length, Math.max(0, entry.headlineWordCount || splitWords(entry.assignedHeadline).length))
    : 0;
  $: wordsRead = reducedMotion ? words.length : wordsReadAt(readProgress, words.length);
  $: headlineWords = entry ? splitWords(entry.assignedHeadline) : [];
  $: headlineLit = headlineSpokenCount > 0
    ? Math.round((Math.min(wordsRead, headlineSpokenCount) / headlineSpokenCount) * headlineWords.length)
    : headlineWords.length;
  $: captionWords = words.slice(headlineSpokenCount, Math.max(headlineSpokenCount, wordsRead));
  $: usingAudio = !!entry && entry.artifactReady && !entry.captionsOnly && !audioFailed;
  $: anchorTalking = !reducedMotion && !!entry && (usingAudio ? audioPlaying : readProgress > 0 && readProgress < 1);
  $: anchorSize = Math.max(72, Math.round(viewportH * 0.25));
  $: bugSize = Math.max(36, Math.round(viewportH * 0.08));
  $: deskLogoSize = Math.max(32, Math.round(viewportH * 0.07));
  $: stingLogoSize = Math.max(56, Math.round(viewportH * 0.13));
  $: onAirTicker = entry ? buildOnAirTicker(entry) : "";

  function buildOnAirTicker(e: PresentationEntryPayload): string {
    const bits = [`Produced by ${e.playerName}`];
    if (e.headlineAuthorName) bits.push(`Headline by ${e.headlineAuthorName}`);
    else if (e.headlineFromWire) bits.push("Headline from the newsroom wire");
    if (e.captionsOnly) bits.push("Captions only tonight");
    else if (e.voiceLabel) bits.push(`Voice: ${e.voiceLabel}`);
    if (e.standIns && e.standIns.length > 0) bits.push(`Newsroom stand-in ${describeParts(e.standIns)}`);
    if (e.autoFiled && e.autoFiled.length > 0) bits.push(`Filed from the producer's draft: ${describeParts(e.autoFiled)}`);
    return `${bits.join("  •  ")}  •  `;
  }

  // ── Voting / results ─────────────────────────────────────────────────────
  // Voting: at most two rows of cards, more columns as the room grows.
  $: voteCols = votingEntries.length <= 3 ? Math.max(1, votingEntries.length) : votingEntries.length <= 6 ? 3 : votingEntries.length <= 8 ? 4 : 6;
  $: voteCompact = votingEntries.length > 8;

  $: winningEntries = results?.entries.filter((e) => e.isWinner) ?? [];
  $: resultEntries = results?.entries ?? [];
  $: featuredEntry = winningEntries[0] ?? null;
  $: maxVotes = Math.max(1, ...resultEntries.map((e) => e.voteCount));
  // A TV can't scroll: the standings list fills its space and ends in "+N more".
  // Small rooms get big rows; big rooms fall back to compact 44 px rows.
  $: resultRowPx = resultEntries.length <= 4 ? Math.max(44, Math.round(viewportH * 0.105)) : resultEntries.length <= 8 ? Math.max(44, Math.round(viewportH * 0.072)) : 44;
  $: resultRowBig = resultRowPx > 60;
  let resultsListH = 0;
  $: resultFits = resultsListH > 0 ? Math.max(1, Math.floor((resultsListH + 6) / (resultRowPx + 6))) : resultEntries.length;
  $: resultShown = resultEntries.length > resultFits ? resultEntries.slice(0, Math.max(1, resultFits - 1)) : resultEntries;
  $: resultHidden = resultEntries.length - resultShown.length;

  let activeMusicTrack: "celebration" | null = null;

  $: {
    const nextMusicTrack = !roundSkipped && (
      subPhase === "waiting" ||
      subPhase === "headline_submission" ||
      subPhase === "assignment_reveal" ||
      subPhase === "script_voice_submission" ||
      subPhase === "gif_selection" ||
      subPhase === "logo_creation"
    )
      ? "celebration"
      : null;
    if (nextMusicTrack !== activeMusicTrack) {
      activeMusicTrack = nextMusicTrack;
      dispatch("musictrackchange", { trackId: nextMusicTrack });
    }
  }
</script>

<svelte:window bind:innerHeight={viewportH} />

<div class="nb-tv relative flex-1 flex min-h-0 min-w-0 flex-col overflow-hidden" class:reduced={reducedMotion} style="--game-accent: #dc2626; --game-accent-strong: #b91c1c;" data-testid="news-broadcast-tv" data-subphase={subPhase}>
  {#if roundSkipped}
    <div class="flex flex-1 flex-col items-center justify-center gap-[2vh] text-center px-[5vw]">
      <IconTile name="close" size="12vh" />
      <h2 class="font-black text-app-primary text-[clamp(2rem,7vh,3.5rem)]">Round skipped</h2>
      <p class="text-app-secondary text-[clamp(1rem,3vh,1.5rem)]">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="flex flex-1 flex-col items-center justify-center gap-[2.5vh] text-center px-[5vw]">
      <div class="animate-pop-in"><IconTile name="mark-news-broadcast" size="16vh" /></div>
      <p class="eyebrow text-[clamp(0.8rem,2vh,1.1rem)]">Gamma Newsroom</p>
      <h2 class="nb-display text-app-primary text-[clamp(3rem,13vh,7rem)]">News Broadcast</h2>
      <p class="max-w-4xl text-app-secondary text-[clamp(1.1rem,3.2vh,1.6rem)]">Pitch an absurd headline, produce somebody else's story, then watch it air with your sticker behind the anchor desk.</p>
    </div>

  {:else if creationStage && creationCopy}
    <!-- Control room: who's in, the clock, and a newsroom ticker. -->
    <div class="flex min-h-0 flex-1 flex-col px-[4vw] pt-[4vh] pb-[2vh] gap-[2.5vh]" data-testid="nb-control-room" data-stage={creationStage}>
      <div class="flex flex-none items-start justify-between gap-[3vw]">
        <div class="min-w-0 space-y-[1vh]">
          <p class="flex items-center gap-2 eyebrow text-[clamp(0.8rem,2vh,1.1rem)]"><Icon name={creationCopy.icon} size="1.5em" /> {creationCopy.eyebrow} <span class="text-app-faint">· {getRoundProgressLabel(state)}</span></p>
          <h2 class="font-black leading-tight text-app-primary text-[clamp(2rem,7vh,3.75rem)]">{creationCopy.title}</h2>
          <p class="max-w-4xl text-app-secondary text-[clamp(1rem,3vh,1.5rem)]">{!ttsEnabled && creationCopy.subNoTts ? creationCopy.subNoTts : creationCopy.sub}</p>
        </div>
        <div class="flex-none text-right">
          {#key lastCall}
            <p class="nb-clock min-w-[3ch] font-black font-mono leading-none text-app-primary text-[clamp(3rem,11vh,5rem)]" class:last-call={lastCall} class:animate-shake={lastCall} class:urgent={!lastCall && timeLeft > 0 && timeLeft < 10} data-testid="nb-stage-timer">{Math.ceil(timeLeft)}</p>
          {/key}
          {#if lastCall}
            <p class="nb-last-call-label mt-[0.8vh] font-black uppercase tracking-[0.2em] text-[clamp(0.85rem,2.2vh,1.2rem)]" data-testid="nb-last-call">Last call!</p>
          {:else}
            <p class="eyebrow mt-[0.8vh]">seconds left</p>
          {/if}
          <p class="mt-[1vh] font-black text-app-primary text-[clamp(1.1rem,3.4vh,1.8rem)]">{submittedCount} / {totalPlayers} <span class="eyebrow">in</span></p>
        </div>
      </div>

      <div class="flex min-h-0 flex-1 items-center">
        <div
          class="nb-wall grid w-full gap-[1.6vh]"
          style="grid-template-columns: repeat({roomCols}, minmax(0, 1fr)); grid-template-rows: repeat({roomRows}, minmax(0, 1fr)); height: min(100%, {roomRows * 34}vh);"
        >
          {#each roster as player, i (player.id)}
            {@const done = submittedIds.has(player.id)}
            <div class="nb-tile nb-monitor-tile relative flex min-h-0 min-w-0 flex-col items-center justify-center gap-[1vh] overflow-hidden rounded-[1.6vh] border px-[1vw] py-[1.4vh] text-center {done ? 'nb-tile-done' : 'border-app bg-app-surface'}" data-testid="nb-room-tile" data-done={done}>
              <span class="nb-cam absolute left-[1vh] top-[0.8vh] flex items-center gap-[0.5vh] font-black uppercase tracking-[0.14em] text-[clamp(0.55rem,1.4vh,0.8rem)]" aria-hidden="true">
                <span class="nb-cam-dot" class:live={!done}></span>Cam {i + 1}
              </span>
              <span class="nb-tile-avatar" class:working={!done} style="--d: {(i % 5) * 0.18}s"><PlayerIcon {player} size={roomAvatar} /></span>
              <p class="max-w-full truncate font-black text-app-primary text-[clamp(0.95rem,{roomRows > 2 ? 2.4 : 3}vh,1.6rem)]">{player.name}</p>
              {#if done}
                {#key creationStage}
                  <p class="nb-stamp animate-pop-in inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 font-black uppercase tracking-[0.12em] text-[clamp(0.7rem,1.9vh,1rem)]"><Icon name="check" size="1.2em" /> {creationCopy.stamp}</p>
                {/key}
              {:else}
                <p class="flex items-center gap-[0.6vh] truncate text-app-muted text-[clamp(0.75rem,2.1vh,1.05rem)]">{creationCopy.pending}<span class="nb-dots" aria-hidden="true"><i></i><i></i><i></i></span></p>
              {/if}
            </div>
          {/each}
        </div>
      </div>

      <div class="nb-ticker flex flex-none items-stretch overflow-hidden rounded-xl border border-app" aria-hidden="true">
        <span class="nb-ticker-tag flex flex-none items-center px-[1.2vw] font-black uppercase tracking-[0.18em] text-[clamp(0.75rem,2vh,1rem)]">Newsroom</span>
        <div class="relative min-w-0 flex-1 overflow-hidden bg-app-surface">
          <div class="nb-ticker-track flex w-max whitespace-nowrap py-[1vh] font-semibold text-app-secondary text-[clamp(0.85rem,2.3vh,1.15rem)]">
            <span class="pr-8">{tickerText}</span><span class="pr-8">{tickerText}</span>
          </div>
        </div>
      </div>
    </div>

  {:else if subPhase === "assignment_reveal"}
    <div class="flex flex-1 flex-col items-center justify-center gap-[2.5vh] text-center px-[5vw]" data-testid="nb-reassign">
      <div class="nb-shuffle relative h-[18vh] w-[30vh]" aria-hidden="true">
        {#each [0, 1, 2, 3, 4] as i}
          <span class="nb-card" style="--i:{i}"></span>
        {/each}
        <span class="absolute inset-0 grid place-items-center"><IconTile name="swap" size="9vh" /></span>
      </div>
      <h2 class="font-black text-app-primary text-[clamp(2.25rem,8vh,4rem)]">Headlines reassigned</h2>
      <p class="max-w-4xl text-app-secondary text-[clamp(1.1rem,3.2vh,1.6rem)]">Nobody reads their own story. Every phone just got somebody else's breaking headline.</p>
      <p class="max-w-4xl font-semibold text-app-primary text-[clamp(1rem,2.8vh,1.4rem)]">Next: write the anchor script{ttsEnabled ? " and pick a voice" : ""}, then a visual, then your station logo.</p>
    </div>

  {:else if subPhase === "buffering"}
    <div class="flex flex-1 flex-col items-center justify-center gap-[3vh] text-center px-[5vw]" data-testid="nb-buffering">
      <div class="nb-beacon relative grid h-[22vh] w-[22vh] place-items-center" aria-hidden="true">
        <span class="nb-ring"></span><span class="nb-ring" style="animation-delay: 0.8s"></span>
        <IconTile name="broadcast" size="12vh" />
      </div>
      <h2 class="font-black text-app-primary text-[clamp(2.25rem,8vh,4rem)]">Cueing the reel</h2>
      <p class="max-w-4xl text-app-secondary text-[clamp(1.1rem,3.2vh,1.6rem)]">The control room is lining up tonight's segments. Eyes on this screen.</p>
      <div class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></div>
    </div>

  {:else if subPhase === "presentation"}
    <!-- The newsroom: dark in both themes (it is TV footage). -->
    <div class="nb-studio theme-dark relative flex min-h-0 flex-1 flex-col overflow-hidden" data-testid="nb-on-air">
      {#if prepareState && !currentPresentation}
        {#key prepareState.index}
          <div class="nb-sting relative flex flex-1 flex-col items-center justify-center gap-[2.5vh] text-center" data-testid="nb-sting">
            <div class="relative h-[10vh] w-full flex-none">
              <div class="nb-band absolute inset-0" aria-hidden="true"></div>
              <p class="nb-band-label relative flex h-full items-center justify-center font-black uppercase tracking-[0.3em] text-white text-[clamp(1.4rem,5vh,2.75rem)]">Breaking news</p>
            </div>
            <div class="nb-sting-logo relative">
              {#if prepareState.upNext.logoDesign}
                <PlayerIcon player={buildLogoPlayer(prepareState.upNext.logoDesign, `${prepareState.upNext.playerName} logo`)} size={stingLogoSize} />
              {:else}
                <IconTile name="broadcast" size="{stingLogoSize}px" />
              {/if}
            </div>
            <p class="animate-pop-in relative eyebrow text-[clamp(0.85rem,2.2vh,1.2rem)]" style="animation-delay: 250ms">Story {prepareState.index + 1} of {prepareState.total} · produced by {prepareState.upNext.playerName}</p>
            <h2 class="animate-pop-in relative mx-[5vw] max-w-5xl font-black leading-tight text-app-primary text-[clamp(2rem,7vh,3.75rem)] line-clamp-3" style="animation-delay: 350ms">{prepareState.upNext.assignedHeadline}</h2>
            {#if standBy}
              <p class="relative flex items-center gap-3 text-app-muted text-[clamp(1rem,2.6vh,1.3rem)]" data-testid="nb-stand-by">Stand by <span class="dots-loader" aria-hidden="true"><span></span><span></span><span></span></span></p>
            {/if}
          </div>
        {/key}
      {/if}

      {#if currentPresentation && entry}
        {#key currentPresentation.index}
          <div class="nb-desk-scene relative flex min-h-0 flex-1 flex-col" data-testid="nb-desk" data-captions-only={entry.captionsOnly}>
            <!-- Bugs: LIVE (top left) and the station logo (top right). -->
            <div class="flex flex-none items-center justify-between px-[3vw] pt-[3vh]">
              <div class="flex items-center gap-[1vw]">
                <span class="nb-live inline-flex items-center gap-2 rounded-md px-[0.9vw] py-[0.5vh] font-black uppercase tracking-[0.2em] text-white text-[clamp(0.8rem,2.2vh,1.15rem)]"><span class="nb-live-dot"></span>Live</span>
                <span class="font-semibold uppercase tracking-[0.2em] text-app-muted text-[clamp(0.75rem,2vh,1rem)]">Story {currentPresentation.index + 1} / {currentPresentation.total}</span>
              </div>
              <div class="nb-bug flex items-center gap-[0.8vw]" data-testid="nb-station-bug">
                <span class="max-w-[24vw] truncate text-right font-black uppercase tracking-[0.12em] text-app-secondary text-[clamp(0.75rem,2vh,1rem)]">{entry.playerName} News</span>
                {#if entry.logoDesign}
                  <PlayerIcon player={buildLogoPlayer(entry.logoDesign, `${entry.playerName} logo`)} size={bugSize} />
                {:else}
                  <IconTile name="broadcast" size="{bugSize}px" />
                {/if}
              </div>
            </div>

            <!-- Desk (anchor) and the over-the-shoulder monitor. -->
            <div class="flex min-h-0 flex-1 items-end gap-[3vw] px-[3vw] pt-[1.5vh]">
              <div class="flex h-full w-[30%] min-w-0 flex-col items-center justify-end">
                <div class="nb-anchor relative" class:talking={anchorTalking} class:breathing={!anchorTalking && !reducedMotion} data-testid="nb-anchor" data-talking={anchorTalking}>
                  <PlayerIcon player={anchorFor(entry.playerId, entry.playerName)} size={anchorSize} />
                  <span class="nb-waves" class:on={anchorTalking} aria-hidden="true"><span></span><span></span><span></span></span>
                </div>
                <div class="nb-desk relative -mt-[2vh] flex h-[13vh] w-full items-center justify-center" aria-hidden="true">
                  <span class="nb-desk-logo">
                    {#if entry.logoDesign}
                      <PlayerIcon player={buildLogoPlayer(entry.logoDesign, `${entry.playerName} logo`)} size={deskLogoSize} />
                    {:else}
                      <Icon name="broadcast" size="{deskLogoSize}px" />
                    {/if}
                  </span>
                </div>
              </div>
              <div class="flex h-full min-w-0 flex-1 items-center justify-end">
                <div class="nb-monitor relative overflow-hidden rounded-[1.6vh]" data-testid="nb-monitor">
                  <NewsBroadcastMedia media={entry.selectedMedia} variant="full" />
                  <span class="nb-monitor-tag absolute left-[1vh] top-[1vh] rounded px-2 py-0.5 font-black uppercase tracking-[0.18em] text-white text-[clamp(0.6rem,1.6vh,0.85rem)]">Live from the scene</span>
                </div>
              </div>
            </div>

            <!-- Captions: the script typed out as the anchor reads it. -->
            <div class="flex h-[12vh] flex-none items-end px-[3vw]">
              <p class="nb-captions w-full font-semibold text-white text-[clamp(1rem,3.2vh,1.7rem)]" class:whole={reducedMotion} data-testid="nb-captions">
                {#if reducedMotion}
                  {words.slice(headlineSpokenCount).join(" ")}
                {:else}
                  {#each captionWords as word, i (i)}<span class="nb-cap-word">{word} </span>{/each}
                {/if}
              </p>
            </div>

            <!-- Lower third: the headline (lit as it is read) and the credits ticker. -->
            <div class="nb-lower-third flex-none px-[3vw] pb-[2.5vh] pt-[1.2vh]" data-testid="nb-lower-third">
              <div class="flex items-stretch overflow-hidden rounded-[1vh]">
                <span class="nb-tag flex flex-none flex-col items-center justify-center px-[1.4vw] font-black uppercase leading-none text-white">
                  <span class="text-[clamp(0.85rem,2.4vh,1.3rem)] tracking-[0.12em]">Breaking</span>
                </span>
                <p class="nb-headline min-w-0 flex-1 px-[1.4vw] py-[1.2vh] font-black leading-tight text-[clamp(1.2rem,4.4vh,2.4rem)] line-clamp-2">
                  {#each headlineWords as word, i}<span class:lit={i < headlineLit}>{word}</span>{" "}{/each}
                </p>
              </div>
              <div class="nb-credits relative mt-[0.6vh] overflow-hidden rounded-[0.6vh]">
                <div class="nb-ticker-track flex w-max whitespace-nowrap py-[0.6vh] font-bold uppercase tracking-[0.08em] text-[clamp(0.75rem,2vh,1.05rem)]">
                  <span class="pr-8">{onAirTicker}</span><span class="pr-8">{onAirTicker}</span>
                </div>
              </div>
              <div class="nb-progress mt-[0.6vh] h-[0.6vh] overflow-hidden rounded-full" aria-hidden="true">
                <div class="nb-progress-fill h-full w-full" style="transform: scaleX({segmentProgress})"></div>
              </div>
            </div>
          </div>
        {/key}
      {/if}
    </div>

  {:else if subPhase === "voting"}
    <!-- At most two rows of cards, more columns as the room grows. -->
    <div class="flex min-h-0 flex-1 flex-col gap-[2.5vh] px-[4vw] pt-[4vh] pb-[3vh]" data-testid="nb-voting">
      <div class="flex flex-none items-start justify-between gap-[3vw]">
        <div class="min-w-0 space-y-[1vh]">
          <p class="flex items-center gap-2 eyebrow text-[clamp(0.8rem,2vh,1.1rem)]"><Icon name="vote" size="1.5em" /> Audience vote</p>
          <h2 class="font-black leading-tight text-app-primary text-[clamp(2rem,6.5vh,3.75rem)]">Which segment wins the night?</h2>
          <p class="text-app-secondary text-[clamp(1rem,3vh,1.5rem)]">Vote on your phone for the funniest complete broadcast. Not your own.</p>
        </div>
        <div class="flex-none text-right">
          <p class="nb-clock min-w-[3ch] font-black font-mono leading-none text-app-primary text-[clamp(3rem,10vh,4.5rem)]" class:urgent={timeLeft > 0 && timeLeft < 10}>{Math.ceil(timeLeft)}</p>
          <p class="eyebrow mt-[0.8vh]">seconds left</p>
          <p class="mt-[1vh] font-black text-app-primary text-[clamp(1.1rem,3.4vh,1.8rem)]" data-testid="nb-votes-in">{votesIn} / {totalVoters} <span class="eyebrow">votes in</span></p>
        </div>
      </div>

      <div class="grid min-h-0 flex-1 content-start {voteCompact ? 'gap-[1.2vh]' : 'gap-[2vh]'}" style="grid-template-columns: repeat({voteCols}, minmax(0, 1fr));">
        {#each votingEntries as ventry (ventry.playerId)}
          <div class="min-w-0 overflow-hidden rounded-[2vh] border border-app bg-app-surface" data-testid="nb-vote-card">
            <div class="{voteCompact ? 'h-[12vh]' : 'h-[19vh]'}">
              <NewsBroadcastMedia media={ventry.selectedMedia} variant="full" />
            </div>
            <div class="flex items-start gap-[0.8vw] {voteCompact ? 'px-[0.8vw] py-[0.8vh]' : 'px-[1vw] py-[1.2vh]'}">
              <PlayerIcon player={anchorFor(ventry.playerId, ventry.playerName)} size={Math.round(viewportH * (voteCompact ? 0.04 : 0.055))} />
              <div class="min-w-0 flex-1">
                <p class="truncate font-black text-app-primary {voteCompact ? 'text-[clamp(0.8rem,2vh,1rem)]' : 'text-[clamp(1rem,2.8vh,1.35rem)]'}">{ventry.playerName}</p>
                <p class="line-clamp-2 break-words font-semibold text-app-secondary {voteCompact ? 'text-[clamp(0.7rem,1.7vh,0.85rem)]' : 'text-[clamp(0.85rem,2.2vh,1.1rem)]'}">{ventry.assignedHeadline}</p>
              </div>
            </div>
          </div>
        {/each}
      </div>
    </div>

  {:else if subPhase === "results"}
    {#if winningEntries.length > 0}
      <Confetti />
    {/if}
    <div class="flex min-h-0 flex-1 flex-col gap-[2.5vh] px-[4vw] pt-[4vh] pb-[3vh]" data-testid="nb-results">
      <div class="flex-none space-y-[1vh]">
        <p class="flex items-center gap-2 eyebrow text-[clamp(0.8rem,2vh,1.1rem)]"><Icon name="trophy" size="1.5em" /> Final results</p>
        <h2 class="font-black leading-tight text-app-primary text-[clamp(2rem,6.5vh,3.75rem)] line-clamp-2" data-testid="nb-results-title">
          {#if winningEntries.length > 0}
            {winningEntries.map((e) => e.playerName).join(" & ")} won the broadcast
          {:else}
            No clear winner tonight
          {/if}
        </h2>
        <p class="text-app-secondary text-[clamp(1rem,3vh,1.5rem)]">{results?.totalVotes ?? 0} vote{(results?.totalVotes ?? 0) === 1 ? "" : "s"} cast. Every segment that aired earns +{results?.participationPoints ?? 0}.</p>
      </div>

      <div class="grid min-h-0 flex-1 grid-rows-1 gap-[3vw] {featuredEntry ? 'grid-cols-[minmax(0,0.85fr)_minmax(0,1.15fr)]' : 'grid-cols-1'}">
        {#if featuredEntry}
          <div class="nb-winner animate-pop-in flex min-h-0 flex-col overflow-hidden rounded-[2.5vh] border-2" style="animation-delay: {Math.min(8, resultEntries.length) * 120 + 300}ms" data-testid="nb-winner-card">
            <div class="relative min-h-0 flex-1 bg-[#05060a]">
              <!-- contain: the winner's visual is shown whole, never cropped (the stock frame has text at its edges). -->
              <NewsBroadcastMedia media={featuredEntry.selectedMedia} variant="full" fit="contain" />
              <span class="nb-live absolute left-[1.5vh] top-[1.5vh] inline-flex items-center gap-1.5 rounded-md px-2 py-0.5 font-black uppercase tracking-[0.18em] text-white text-[clamp(0.65rem,1.7vh,0.9rem)]"><Icon name="crown" size="1.3em" /> Winner</span>
            </div>
            <div class="flex-none space-y-[0.8vh] bg-app-surface px-[1.4vw] py-[1.6vh]">
              <div class="flex items-center gap-[0.8vw]">
                <PlayerIcon player={anchorFor(featuredEntry.playerId, featuredEntry.playerName)} size={Math.round(viewportH * 0.06)} />
                {#if featuredEntry.logoDesign}
                  <PlayerIcon player={buildLogoPlayer(featuredEntry.logoDesign, `${featuredEntry.playerName} logo`)} size={Math.round(viewportH * 0.045)} />
                {/if}
                <h3 class="min-w-0 flex-1 truncate font-black text-app-primary text-[clamp(1.1rem,3.4vh,1.75rem)]">{featuredEntry.playerName}</h3>
                <p class="flex flex-none items-center gap-1.5 font-black text-app-primary text-[clamp(1rem,3vh,1.5rem)]"><Icon name="vote" /> {featuredEntry.voteCount}</p>
              </div>
              <p class="line-clamp-2 break-words font-semibold text-app-primary text-[clamp(0.95rem,2.6vh,1.3rem)]">{featuredEntry.assignedHeadline}</p>
              {#if featuredEntry.headlineAuthorName}
                <p class="truncate text-app-muted text-[clamp(0.8rem,2vh,1rem)]">Headline by {featuredEntry.headlineAuthorName}</p>
              {/if}
            </div>
          </div>
        {/if}

        <ul class="min-h-0 space-y-[6px] overflow-hidden" bind:clientHeight={resultsListH}>
          {#each resultShown as rentry, index (rentry.playerId)}
            <li class="nb-row relative flex items-center overflow-hidden rounded-xl border {resultRowBig ? 'gap-[1.2vw] px-[1.4vw]' : 'gap-3 px-3'} {rentry.isWinner ? 'nb-row-win' : 'border-app bg-app-surface'}" style="height: {resultRowPx}px; font-size: {resultRowBig ? 'clamp(0.95rem, 2.6vh, 1.45rem)' : '0.875rem'}" data-testid="nb-result-row">
              <span class="nb-bar absolute inset-y-0 left-0 w-full" style="transform: scaleX({rentry.voteCount / maxVotes}); animation-delay: {index * 120}ms" aria-hidden="true"></span>
              <span class="relative w-[2.4em] flex-none font-black tabular-nums text-app-muted">#{index + 1}</span>
              <span class="relative flex-none"><PlayerIcon player={anchorFor(rentry.playerId, rentry.playerName)} size={Math.round(resultRowPx * 0.6)} /></span>
              {#if resultRowBig}
                <span class="relative min-w-0 flex-1">
                  <span class="block truncate font-black text-app-primary" style="font-size: 1.15em">{rentry.playerName}</span>
                  <span class="block truncate text-app-secondary" style="font-size: 0.8em">{rentry.assignedHeadline}{#if rentry.headlineAuthorName}<span class="text-app-muted"> · by {rentry.headlineAuthorName}</span>{/if}</span>
                </span>
              {:else}
                <span class="relative min-w-0 max-w-[30%] flex-none truncate font-bold text-app-primary">{rentry.playerName}</span>
                <span class="relative min-w-0 flex-1 truncate text-app-secondary">{rentry.assignedHeadline}{#if rentry.headlineAuthorName}<span class="text-app-muted"> · by {rentry.headlineAuthorName}</span>{/if}</span>
              {/if}
              <span class="relative flex flex-none items-center gap-1 font-bold text-app-primary"><Icon name="vote" /> {rentry.voteCount}</span>
              <span class="nb-points relative w-[3.6em] flex-none text-right font-black">+{results?.scores[rentry.playerId] ?? 0}</span>
            </li>
          {/each}
          {#if resultHidden > 0}
            <li class="flex items-center px-3 text-sm text-app-muted" style="height: {resultRowPx}px">+{resultHidden} more, full scores on everyone's phone</li>
          {/if}
        </ul>
      </div>
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="nb-tv-sound" on:click={toggleSound} />
</div>

<style>
  .nb-display {
    font-family: var(--font-display);
    font-weight: 400;
    letter-spacing: 0.04em;
    line-height: 0.95;
  }

  /* ── Control room ─────────────────────────────────────────────────────── */
  .nb-clock.urgent { color: var(--game-accent); }
  .nb-clock.last-call,
  .nb-last-call-label { color: var(--pop-orange); }
  :global(.light) .nb-clock.last-call,
  :global(.light) .nb-last-call-label { color: #c2410c; }

  .nb-tile { transition: border-color 200ms ease, background-color 200ms ease; }
  /* Monitor wall: faint scanlines, a camera label, a bobbing "at work" sticker. */
  .nb-monitor-tile::after {
    content: "";
    position: absolute;
    inset: 0;
    pointer-events: none;
    background: repeating-linear-gradient(to bottom, rgba(255, 255, 255, 0.025) 0 2px, transparent 2px 5px);
  }
  .nb-cam { color: var(--text-muted); }
  .nb-cam-dot { width: 0.9vh; height: 0.9vh; border-radius: 999px; background: #22c55e; }
  .nb-cam-dot.live { background: var(--game-accent); animation: nb-rec 1.2s ease-in-out infinite; }
  @keyframes nb-rec { 50% { opacity: 0.25; } }
  .nb-tile-avatar { display: block; }
  .nb-tile-avatar.working { animation: nb-wall-bob 1.6s ease-in-out infinite; animation-delay: var(--d, 0s); }
  @keyframes nb-wall-bob { 50% { transform: translateY(-0.8vh) rotate(-2deg); } }
  .nb-dots { display: inline-flex; gap: 0.35vh; }
  .nb-dots i { width: 0.7vh; height: 0.7vh; border-radius: 999px; background: currentColor; animation: nb-dot 1.1s ease-in-out infinite; }
  .nb-dots i:nth-child(2) { animation-delay: 0.15s; }
  .nb-dots i:nth-child(3) { animation-delay: 0.3s; }
  @keyframes nb-dot { 0%, 80%, 100% { opacity: 0.25; transform: none; } 40% { opacity: 1; transform: translateY(-0.4vh); } }
  .reduced .nb-tile-avatar.working,
  .reduced .nb-dots i,
  .reduced .nb-cam-dot.live { animation: none; }
  .nb-tile-done {
    border-color: color-mix(in srgb, #22c55e 55%, transparent);
    background-color: color-mix(in srgb, #22c55e 12%, var(--bg-surface));
  }
  .nb-stamp {
    color: #166534;
    background: #bbf7d0;
    box-shadow: inset 0 0 0 1px rgba(22, 101, 52, 0.35);
    transform-origin: left center;
  }

  .nb-ticker-tag { background: var(--game-accent); color: #fff; }
  .nb-ticker-track { animation: nb-ticker 36s linear infinite; }
  @keyframes nb-ticker {
    from { transform: translateX(0); }
    to { transform: translateX(-50%); }
  }

  /* ── Reassignment shuffle ─────────────────────────────────────────────── */
  .nb-card {
    position: absolute;
    left: 50%;
    top: 50%;
    width: 13vh;
    height: 16vh;
    margin: -8vh 0 0 -6.5vh;
    border-radius: 1.2vh;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    box-shadow: 0 0.6vh 1.6vh rgba(0, 0, 0, 0.18);
    animation: nb-shuffle 1.6s cubic-bezier(0.45, 0, 0.2, 1) infinite;
    animation-delay: calc(var(--i) * 0.12s);
  }
  @keyframes nb-shuffle {
    0%, 100% { transform: translateX(0) rotate(calc((var(--i) - 2) * 6deg)); }
    50% { transform: translateX(calc((var(--i) - 2) * 4.5vh)) rotate(calc((2 - var(--i)) * 8deg)); }
  }

  /* ── Buffering beacon ─────────────────────────────────────────────────── */
  .nb-ring {
    position: absolute;
    inset: 0;
    border-radius: 9999px;
    border: 0.5vh solid var(--game-accent);
    opacity: 0;
    animation: nb-ring 1.6s ease-out infinite;
  }
  @keyframes nb-ring {
    from { transform: scale(0.45); opacity: 0.7; }
    to { transform: scale(1); opacity: 0; }
  }

  /* ── Studio (always dark) ─────────────────────────────────────────────── */
  .nb-studio {
    background:
      radial-gradient(ellipse 70% 55% at 70% 35%, rgba(59, 91, 219, 0.35), transparent 70%),
      linear-gradient(180deg, #0b1640 0%, #101a4a 55%, #1a0f2e 100%);
  }
  .nb-studio::after {
    /* faint studio grid behind the desk */
    content: "";
    position: absolute;
    inset: 0;
    pointer-events: none;
    background-image:
      linear-gradient(rgba(255, 255, 255, 0.04) 1px, transparent 1px),
      linear-gradient(90deg, rgba(255, 255, 255, 0.04) 1px, transparent 1px);
    background-size: 6vh 6vh;
    mask-image: linear-gradient(180deg, black 0%, transparent 75%);
  }
  .nb-sting, .nb-desk-scene { z-index: 1; }

  .nb-band {
    background: linear-gradient(90deg, #b91c1c, #dc2626 60%, #f97316);
    transform-origin: left center;
    animation: nb-wipe 320ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .nb-band-label { animation: nb-fade 300ms 180ms both; }
  .nb-sting-logo { animation: nb-spin-in 600ms 200ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both; }
  @keyframes nb-wipe {
    from { transform: scaleX(0); }
    to { transform: scaleX(1); }
  }
  @keyframes nb-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @keyframes nb-spin-in {
    from { opacity: 0; transform: rotate(-90deg) scale(0.6); }
    to { opacity: 1; transform: rotate(0) scale(1); }
  }

  .nb-live { background: #dc2626; }
  .nb-live-dot {
    width: 0.7em;
    height: 0.7em;
    border-radius: 9999px;
    background: #fff;
    animation: nb-blink 1.1s steps(2, jump-none) infinite;
  }
  @keyframes nb-blink {
    0% { opacity: 1; }
    100% { opacity: 0.2; }
  }

  .nb-desk-scene { animation: nb-fade 260ms both; }

  .nb-anchor { transform-origin: 50% 100%; z-index: 1; }
  .nb-anchor.talking { animation: nb-bob 0.35s ease-in-out infinite alternate; }
  .nb-anchor.breathing { animation: nb-breathe 3.2s ease-in-out infinite alternate; }
  @keyframes nb-bob {
    from { transform: translateY(0); }
    to { transform: translateY(-1.5%); }
  }
  @keyframes nb-breathe {
    from { transform: scale(1); }
    to { transform: scale(1.015); }
  }
  .nb-waves {
    position: absolute;
    right: -3.2vh;
    top: 40%;
    display: flex;
    align-items: center;
    gap: 0.5vh;
    height: 4vh;
    opacity: 0;
    transition: opacity 200ms ease;
  }
  .nb-waves.on { opacity: 1; }
  .nb-waves > span {
    display: block;
    width: 0.6vh;
    height: 100%;
    border-radius: 9999px;
    background: var(--pop-yellow);
    transform: scaleY(0.3);
    animation: nb-wave 0.5s ease-in-out infinite alternate;
  }
  .nb-waves > span:nth-child(2) { animation-delay: 0.15s; }
  .nb-waves > span:nth-child(3) { animation-delay: 0.3s; }
  @keyframes nb-wave {
    from { transform: scaleY(0.3); }
    to { transform: scaleY(1); }
  }

  .nb-desk {
    background: linear-gradient(180deg, #2b3a80 0%, #1b2560 60%, #121a45 100%);
    clip-path: polygon(6% 0, 94% 0, 100% 100%, 0 100%);
    border-top: 0.5vh solid #dc2626;
    z-index: 2;
  }
  .nb-desk-logo {
    display: grid;
    place-items: center;
    filter: drop-shadow(0 0.4vh 0.8vh rgba(0, 0, 0, 0.45));
  }

  .nb-monitor {
    height: min(42vh, 34vw);
    aspect-ratio: 16 / 10;
    max-width: 100%;
    border: 0.8vh solid #0a0f2a;
    box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.12), 0 2vh 4vh rgba(0, 0, 0, 0.45);
    background: #0b1230;
    animation: nb-monitor-in 420ms 120ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  @keyframes nb-monitor-in {
    from { opacity: 0; transform: translateX(4vw) scale(0.96); }
    to { opacity: 1; transform: none; }
  }
  .nb-monitor-tag { background: rgba(10, 15, 42, 0.78); }

  .nb-captions {
    display: flex;
    flex-wrap: wrap;
    align-content: flex-end;
    max-height: calc(3 * 1.3em);
    overflow: hidden;
    line-height: 1.3;
    text-shadow: 0 0.2vh 0.6vh rgba(0, 0, 0, 0.8);
  }
  .nb-captions.whole { display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; }
  .nb-cap-word { white-space: pre; animation: nb-fade 180ms both; }

  .nb-lower-third { animation: nb-rise 260ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
  @keyframes nb-rise {
    from { transform: translateY(100%); opacity: 0; }
    to { transform: translateY(0); opacity: 1; }
  }
  .nb-tag { background: #dc2626; }
  .nb-headline { background: #f8fafc; color: #0b1640; }
  .nb-headline span { opacity: 0.55; transition: opacity 160ms ease; }
  .nb-headline span.lit { opacity: 1; }
  .nb-credits { background: #0a0f2a; color: var(--pop-yellow); }
  .nb-progress { background: rgba(255, 255, 255, 0.15); }
  .nb-progress-fill { background: #dc2626; transform-origin: left center; }

  /* ── Results ──────────────────────────────────────────────────────────── */
  .nb-winner { border-color: color-mix(in srgb, #f59e0b 65%, transparent); background: var(--bg-surface); }
  .nb-row-win {
    border-color: color-mix(in srgb, #f59e0b 60%, transparent);
    background: color-mix(in srgb, #f59e0b 10%, var(--bg-surface));
  }
  .nb-bar {
    transform-origin: left center;
    background: color-mix(in srgb, var(--game-accent) 16%, transparent);
    animation: nb-grow 700ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .nb-row-win .nb-bar { background: color-mix(in srgb, #f59e0b 24%, transparent); }
  @keyframes nb-grow {
    from { transform: scaleX(0); }
  }
  .nb-points { color: #4ade80; }
  :global(.light) .nb-points { color: #15803d; }

  /* Reduced motion: no wipes, bobs or tickers; captions show whole. */
  .reduced .nb-ticker-track,
  .reduced .nb-card,
  .reduced .nb-ring,
  .reduced .nb-live-dot { animation: none; }
  @media (prefers-reduced-motion: reduce) {
    .nb-ticker-track, .nb-card, .nb-ring, .nb-live-dot, .nb-anchor, .nb-waves > span { animation: none !important; }
    .nb-band, .nb-lower-third, .nb-monitor, .nb-sting-logo { animation: nb-fade 200ms both !important; }
  }
</style>
