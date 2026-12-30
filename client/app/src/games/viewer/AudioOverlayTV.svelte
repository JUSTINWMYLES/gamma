<script lang="ts">
  /**
   * TV game component for "Audio Overlay" (registry-26).
   *
   *   category_selection → category_reveal → gif_selection →
   *   recording_prepare / recording (a curtain: "Cover your ears!") →
   *   playback ("Dub #n": 3 · 2 · 1 · DUB! then the clip restarts from its
   *   first frame together with the audio, ON AIR light, real level meter) →
   *   voting (the dubs replay back to back as a numbered reel) →
   *   results (names revealed, the winner's dub plays once more; with
   *   several rounds, each row also shows the game's running total) →
   *   final (after the last of several rounds: the champion, the final
   *   scores and every round's winning clip)
   *
   * Rounds: "Round 2 of 3" sits on the category, clip-pick and results
   * screens; categories played earlier in the game are greyed out.
   *
   * The TV keeps each dub (DubAudio, blob URLs) after it plays, for the reel
   * and the encore. A TV that (re)joins after some dubs played gets their
   * audio from the server's round-state push (`dub_audio`, before the phase
   * snapshot). If the browser refuses to autoplay, it says so and starts
   * the sound on the next click or key press.
   *
   * Server messages listened:
   *   category_selection_start, category_chosen,
   *   gif_selection_start, gif_selection_update,
   *   recording_prepare, recording_turn, recording_submitted,
   *   playback_entry, playback_done, dub_audio,
   *   voting_start, vote_count_update,
   *   round_result, game_final, round_skipped
   *
   * Display-only (GX-02): never sends. When the TV (re)joins mid-round the
   * server pushes the current phase snapshot to it via `sendRoundStateSync`.
   */
  import { onMount, onDestroy, createEventDispatcher } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getServerHttpBaseUrl } from "../../../../shared/colyseusClient";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    audioOverlaySoundEnabled,
    installAudioOverlayAudioUnlock,
    playClapperSnap,
    playOverlayFanfare,
    playVotePop,
    setAudioOverlaySoundEnabled,
  } from "../shared/audioOverlayFx";
  import ClipMedia from "../shared/audioOverlay/ClipMedia.svelte";
  import CategoryBadge from "../shared/audioOverlay/CategoryBadge.svelte";
  import LevelMeter from "../shared/audioOverlay/LevelMeter.svelte";
  import CoverEars from "../shared/audioOverlay/CoverEars.svelte";
  import { DubAudio } from "../shared/audioOverlay/dubAudio";
  import type { DubSource } from "../shared/audioOverlay/dubAudio";
  import {
    leadInStep,
    localDeadline,
    localPhaseStart,
    reelFinished,
    reelSchedule,
    reelSlotAt,
    secondsLeft,
  } from "../shared/audioOverlay/timing";

  export let room: Room;
  export let state: RoomState;

  const dispatch = createEventDispatcher<{
    musictrackchange: { trackId: "two_finger_johnny" | null };
  }>();
  // §8.3: server URL resolution is async (native Preferences / web fallback).
  let SERVER_HTTP_BASE_URL = "";
  const dub = new DubAudio(() => SERVER_HTTP_BASE_URL);

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  type SubPhase =
    | "waiting"
    | "category_selection"
    | "category_reveal"
    | "gif_selection"
    | "recording_prepare"
    | "recording"
    | "playback"
    | "playback_done"
    | "voting"
    | "results"
    | "final";

  let subPhase: SubPhase = "waiting";

  // ── Rounds ───────────────────────────────────────────────────────
  /** Display round (0 = practice) and how many the host picked. */
  let roundNumber = 0;
  let totalRounds = 1;
  let practiceRound = false;

  function applyRound(data: { round?: number; totalRounds?: number; practice?: boolean }) {
    if (typeof data.round === "number") roundNumber = data.round;
    if (typeof data.totalRounds === "number") totalRounds = Math.max(1, data.totalRounds);
    if (typeof data.practice === "boolean") practiceRound = data.practice;
  }

  /** One clock for every countdown (CLI-17: deadlines are local). */
  let now = Date.now();
  let ticker: ReturnType<typeof setInterval> | null = null;

  function fmt(secs: number): string {
    const s = Math.ceil(secs);
    return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}` : String(s);
  }

  // ── Category ─────────────────────────────────────────────────────

  interface CategoryInfo {
    id: string;
    name: string;
    icon: string;
    description: string;
    /** Played earlier in this game (spent). */
    played?: boolean;
    /** The round it was played in (0 = practice). */
    playedRound?: number;
  }

  let categories: CategoryInfo[] = [];
  let categoryChooserName = "";
  let categoryDeadline = 0;
  let chosenCategory: CategoryInfo | null = null;

  // ── Clip selection ───────────────────────────────────────────────

  let gifDeadline = 0;
  let gifDurationMs = 1;
  let selectionsSubmitted = 0;
  let selectionsTotal = 0;
  let selectorIds = new Set<string>();
  let gifCategoryInfo: CategoryInfo | null = null;

  // ── Recording ────────────────────────────────────────────────────

  let recorderName = "";
  let prepareDeadline = 0;
  let turnDeadline = 0;
  let turnDurationMs = 1;
  let recorderSubmitted = false;
  let turnNumber = 0;
  let turnCount = 0;
  let upNext: string[] = [];

  // ── Playback ─────────────────────────────────────────────────────

  let playbackEntryNumber = 0;
  let playbackEntryCount = 0;
  let playbackGifUrl = "";
  let playbackGifLabel = "";
  let playbackHasAudio = false;
  let introStartLocal = 0;
  let introMs = 0;
  let playbackStage: "intro" | "dub" = "intro";
  let lastLeadStep: 3 | 2 | 1 | "dub" | null = null;
  let clipRestart = 0;
  let clipPlaying = true;
  let onAir = false;
  let clipFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  /** The browser refused to start sound: ask for a click. */
  let audioBlocked = false;

  // ── Voting ───────────────────────────────────────────────────────

  interface VoteEntry {
    playerId: string;
    entryNumber: number;
    gifUrl: string;
    gifLabel: string;
    audioDurationMs: number;
  }

  let votingEntries: VoteEntry[] = [];
  let votingStartLocal = 0;
  let votingDeadline = 0;
  let reelStartDelayMs = 1500;
  let reelGapMs = 1500;
  let reelStarted = new Set<number>();
  let reelRestart: Record<number, number> = {};
  let votesIn = 0;
  let totalVoters = 0;

  // ── Results ──────────────────────────────────────────────────────

  interface ResultEntry {
    playerId: string;
    playerName: string;
    entryNumber?: number;
    gifUrl: string;
    gifLabel: string;
    voteCount: number;
  }

  interface StandingRow {
    playerId: string;
    playerName: string;
    roundPoints: number;
    total: number;
    rank: number;
  }

  let results: {
    winner: string | null;
    scores: Record<string, number>;
    category: string;
    entries: ResultEntry[];
    round?: number;
    totalRounds?: number;
    practice?: boolean;
    finalRound?: boolean;
    totals?: Record<string, number>;
    standings?: StandingRow[];
  } | null = null;

  // ── Final standings (after the last of several rounds) ───────────

  interface RoundHistoryEntry {
    round: number;
    category: { id: string; name: string; icon: string };
    winnerIds: string[];
    winnerNames: string[];
    gifUrl: string | null;
    gifLabel: string | null;
    entryNumber: number | null;
    votes: number;
  }

  let finalStandings: {
    totalRounds: number;
    standings: (Omit<StandingRow, "roundPoints"> & { roundsWon: number })[];
    champions: string[];
    history: RoundHistoryEntry[];
  } | null = null;
  let barsShown = false;
  let encoreRestart = 0;
  let encoreTimer: ReturnType<typeof setTimeout> | null = null;
  let barsTimer: ReturnType<typeof setTimeout> | null = null;

  let roundSkipped = false;
  let skipReason = "";

  // ── Derived ──────────────────────────────────────────────────────

  $: categoryLeft = secondsLeft(categoryDeadline, now);
  $: gifLeft = secondsLeft(gifDeadline, now);
  $: prepareLeft = secondsLeft(prepareDeadline, now);
  $: turnLeft = secondsLeft(turnDeadline, now);
  $: votingLeft = secondsLeft(votingDeadline, now);
  $: turnFraction = turnDeadline ? Math.min(1, Math.max(0, (turnLeft * 1000) / turnDurationMs)) : 1;
  $: gifFraction = gifDeadline ? Math.min(1, Math.max(0, (gifLeft * 1000) / gifDurationMs)) : 1;
  $: leadStep = subPhase === "playback" && playbackStage === "intro" ? leadInStep(now - introStartLocal, introMs) : null;
  $: reelSlots = reelSchedule(votingEntries, reelStartDelayMs, reelGapMs);
  $: reelElapsed = votingStartLocal ? now - votingStartLocal : 0;
  $: reelNow = subPhase === "voting" ? (reelSlotAt(reelSlots, reelElapsed)?.entryNumber ?? null) : null;
  $: reelDone = subPhase === "voting" && reelFinished(reelSlots, reelElapsed);
  $: voteCols = votingEntries.length <= 2 ? Math.max(1, votingEntries.length) : votingEntries.length <= 4 ? 2 : votingEntries.length <= 6 ? 3 : 4;
  $: voteRows = Math.max(1, Math.ceil(votingEntries.length / voteCols));
  $: tileH = voteRows >= 3 ? 17 : voteRows === 2 ? 25 : 36;

  const readDubLevels = (out: Float32Array): boolean => dub.readLevels(out);

  // ── Audio ────────────────────────────────────────────────────────

  function clearClipFallback() {
    if (clipFallbackTimer) { clearTimeout(clipFallbackTimer); clipFallbackTimer = null; }
  }

  /** Start the clip from its first frame (now, in step with the sound). */
  function rollClip() {
    clearClipFallback();
    clipPlaying = true;
    clipRestart += 1;
  }

  /** DUB! — the sound starts, and the clip restarts the moment it does. */
  async function startDub() {
    playbackStage = "dub";
    const entry = playbackEntryNumber;
    if (!playbackHasAudio && !dub.has(entry)) {
      rollClip();
      return;
    }
    // Slow to start? Don't leave the clip frozen.
    clearClipFallback();
    clipFallbackTimer = setTimeout(() => { if (!clipPlaying) rollClip(); }, 1500);
    const outcome = await dub.play(entry, {
      onPlaying: () => {
        if (subPhase !== "playback" || playbackEntryNumber !== entry) return;
        onAir = true;
        rollClip();
      },
      onEnded: () => { if (playbackEntryNumber === entry) onAir = false; },
    });
    if (subPhase !== "playback" || playbackEntryNumber !== entry) return;
    if (outcome !== "playing") {
      onAir = false;
      if (!clipPlaying) rollClip();
      if (outcome === "blocked") audioBlocked = true;
    }
  }

  function playReelEntry(entryNumber: number) {
    const bump = () => { reelRestart = { ...reelRestart, [entryNumber]: (reelRestart[entryNumber] ?? 0) + 1 }; };
    if (!dub.has(entryNumber)) {
      bump();
      return;
    }
    void dub.play(entryNumber, {
      onPlaying: () => { if (subPhase === "voting") bump(); },
    }).then((outcome) => {
      if (outcome === "blocked") audioBlocked = true;
      if (outcome !== "playing") bump();
    });
  }

  /** A click / key press on the TV lets the browser play sound. */
  function unlockAudio() {
    dub.unlock();
    if (!audioBlocked) return;
    audioBlocked = false;
    // Replay what's on screen now (the reel moves on by itself).
    if (subPhase === "playback" && playbackStage === "dub") {
      clipPlaying = false;
      void startDub();
    }
  }

  // ── Clock ────────────────────────────────────────────────────────

  function onTick() {
    now = Date.now();
    if (subPhase === "playback" && playbackStage === "intro") {
      const step = leadInStep(now - introStartLocal, introMs);
      if (step !== lastLeadStep) {
        lastLeadStep = step;
        if (step === "dub") void startDub();
        else if (step !== null) dub.blip(step);
      }
    }
    if (subPhase === "voting" && votingStartLocal) {
      const t = now - votingStartLocal;
      const slot = reelSlotAt(reelSlots, t);
      if (slot && !reelStarted.has(slot.entryNumber)) {
        reelStarted.add(slot.entryNumber);
        // Joined part-way through a replay: show it, don't start the sound late.
        if (t - slot.startMs < 500) playReelEntry(slot.entryNumber);
      }
    }
  }

  // ── Message handlers ─────────────────────────────────────────────

  function onCategorySelectionStart(data: {
    chooserId: string;
    chooserName: string;
    categories: CategoryInfo[];
    durationMs: number;
    elapsedMs?: number;
    round?: number;
    totalRounds?: number;
    practice?: boolean;
  }) {
    applyRound(data);
    subPhase = "category_selection";
    categories = data.categories;
    categoryChooserName = data.chooserName;
    chosenCategory = null;
    categoryDeadline = localDeadline(data.durationMs, data.elapsedMs);
  }

  function onCategoryChosen(data: { category: CategoryInfo; chooserName: string }) {
    subPhase = "category_reveal";
    chosenCategory = data.category;
    categoryChooserName = data.chooserName;
  }

  function onGifSelectionStart(data: {
    category: CategoryInfo;
    durationMs: number;
    elapsedMs?: number;
    totalSelectors?: number;
    selectorIds?: string[];
    round?: number;
    totalRounds?: number;
    practice?: boolean;
  }) {
    applyRound(data);
    subPhase = "gif_selection";
    gifCategoryInfo = data.category;
    gifDeadline = localDeadline(data.durationMs, data.elapsedMs);
    gifDurationMs = Math.max(1, data.durationMs);
    selectionsSubmitted = 0;
    selectorIds = new Set(Array.isArray(data.selectorIds) ? data.selectorIds : []);
    selectionsTotal = data.totalSelectors ?? selectorIds.size;
  }

  function onGifSelectionUpdate(data: { submitted: number; total: number }) {
    selectionsSubmitted = data.submitted;
    selectionsTotal = data.total;
  }

  function onRecordingPrepare(data: {
    playerName: string;
    durationMs: number;
    elapsedMs?: number;
    turnNumber?: number;
    turnCount?: number;
    upNext?: string[];
  }) {
    subPhase = "recording_prepare";
    recorderName = data.playerName;
    recorderSubmitted = false;
    prepareDeadline = localDeadline(data.durationMs, data.elapsedMs);
    turnDeadline = 0;
    turnNumber = data.turnNumber ?? 0;
    turnCount = data.turnCount ?? 0;
    upNext = Array.isArray(data.upNext) ? data.upNext : [];
  }

  function onRecordingTurn(data: {
    playerName: string;
    durationMs: number;
    elapsedMs?: number;
    turnNumber?: number;
    turnCount?: number;
    upNext?: string[];
  }) {
    subPhase = "recording";
    recorderName = data.playerName;
    recorderSubmitted = false;
    turnDeadline = localDeadline(data.durationMs, data.elapsedMs);
    turnDurationMs = Math.max(1, data.durationMs);
    turnNumber = data.turnNumber ?? turnNumber;
    turnCount = data.turnCount ?? turnCount;
    upNext = Array.isArray(data.upNext) ? data.upNext : upNext;
  }

  function onRecordingSubmitted() {
    recorderSubmitted = true;
    turnDeadline = 0;
  }

  function onPlaybackEntry(data: DubSource & {
    playerId: string;
    entryNumber?: number;
    entryCount?: number;
    gifUrl: string;
    gifLabel: string;
    audioDurationMs: number;
    introDurationMs: number;
  }) {
    const entryNumber = data.entryNumber ?? 0;
    const hasAudio = !!(data.audioClipPath || data.audioBase64);
    // A TV that just joined gets the round state twice; a repeat push without
    // audio must not restart (and silence) the entry that's already playing.
    if (subPhase === "playback" && entryNumber === playbackEntryNumber && !hasAudio) return;

    subPhase = "playback";
    dub.stop();
    clearClipFallback();
    onAir = false;
    playbackEntryNumber = entryNumber;
    playbackEntryCount = data.entryCount ?? 0;
    playbackGifUrl = data.gifUrl;
    playbackGifLabel = data.gifLabel;
    playbackHasAudio = hasAudio;
    // Decode now so DUB! starts without a gap; kept for the reel and encore.
    if (hasAudio) void dub.cache(entryNumber, data);

    introMs = Math.max(0, data.introDurationMs);
    introStartLocal = Date.now();
    lastLeadStep = null;
    if (introMs > 0) {
      playbackStage = "intro";
      // Hold the clip on its first frame through the lead-in.
      clipPlaying = false;
      clipRestart += 1;
      playClapperSnap();
    } else {
      // Joined after the lead-in: no sound for this one, just the clip.
      playbackStage = "dub";
      playbackHasAudio = false;
      rollClip();
    }
  }

  /** A dub that played before this TV (re)joined: keep it for the reel and encore. */
  function onDubAudio(data: DubSource & { entryNumber?: number }) {
    const entryNumber = data?.entryNumber ?? 0;
    if (entryNumber > 0 && (data.audioClipPath || data.audioBase64)) void dub.cache(entryNumber, data);
  }

  function onPlaybackDone() {
    subPhase = "playback_done";
    dub.stop();
    clearClipFallback();
    onAir = false;
    playbackGifUrl = "";
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setAudioOverlaySoundEnabled(soundOn);
  }

  function onVotingStart(data: {
    durationMs: number;
    elapsedMs?: number;
    totalVoters: number;
    reelStartDelayMs?: number;
    reelGapMs?: number;
    entries: VoteEntry[];
  }) {
    dub.stop();
    onAir = false;
    subPhase = "voting";
    votingEntries = [...data.entries].sort((a, b) => a.entryNumber - b.entryNumber);
    votingStartLocal = localPhaseStart(data.elapsedMs);
    votingDeadline = votingStartLocal + Math.max(0, data.durationMs);
    reelStartDelayMs = data.reelStartDelayMs ?? reelStartDelayMs;
    reelGapMs = data.reelGapMs ?? reelGapMs;
    reelStarted = new Set();
    reelRestart = {};
    votesIn = 0;
    totalVoters = data.totalVoters;
  }

  function onVoteCountUpdate(data: { votesIn: number; totalVoters: number }) {
    const prevVotes = votesIn;
    votesIn = data.votesIn;
    totalVoters = data.totalVoters;
    if (subPhase === "voting" && reelDone && data.votesIn > prevVotes) playVotePop();
  }

  function onRoundResult(data: typeof results) {
    const fresh = subPhase !== "results";
    subPhase = "results";
    results = data;
    if (data) applyRound(data);
    dub.stop();
    onAir = false;
    barsShown = false;
    if (barsTimer) clearTimeout(barsTimer);
    barsTimer = setTimeout(() => { barsShown = true; }, 120);
    if (fresh) playOverlayFanfare();
    // Encore: the winning dub once more, after the crown lands. A TV that
    // just rejoined may still be fetching it: `play` waits for that, and
    // does nothing when this TV has no copy at all.
    if (encoreTimer) clearTimeout(encoreTimer);
    const winner = data?.winner ? data.entries.find((e) => e.playerId === data.winner) : undefined;
    const encoreNumber = winner?.entryNumber;
    if (encoreNumber) {
      encoreTimer = setTimeout(() => {
        if (subPhase !== "results") return;
        void dub.play(encoreNumber, {
          onPlaying: () => { onAir = true; encoreRestart += 1; },
          onEnded: () => { onAir = false; },
        });
      }, 1200);
    }
  }

  function onGameFinal(data: typeof finalStandings) {
    if (!data) return;
    subPhase = "final";
    finalStandings = data;
    totalRounds = Math.max(1, data.totalRounds);
    if (encoreTimer) clearTimeout(encoreTimer);
    dub.stop();
    onAir = false;
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
    dub.stop();
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  onMount(() => {
    soundOn = audioOverlaySoundEnabled();
    removeAudioUnlock = installAudioOverlayAudioUnlock();
    // §8.3: resolve the HTTP base URL for clip playback (async).
    void getServerHttpBaseUrl().then((url) => {
      SERVER_HTTP_BASE_URL = url;
    });
    ticker = setInterval(onTick, 100);

    // GX-02: no request here — displays never send; the server pushes the
    // current phase to a TV that joins mid-round (handlers below catch it).
    unsubs = [
      room.onMessage("category_selection_start", onCategorySelectionStart),
      room.onMessage("category_chosen", onCategoryChosen),
      room.onMessage("gif_selection_start", onGifSelectionStart),
      room.onMessage("gif_selection_update", onGifSelectionUpdate),
      room.onMessage("recording_prepare", onRecordingPrepare),
      room.onMessage("recording_turn", onRecordingTurn),
      room.onMessage("recording_submitted", onRecordingSubmitted),
      room.onMessage("playback_entry", onPlaybackEntry),
      room.onMessage("playback_done", onPlaybackDone),
      room.onMessage("dub_audio", onDubAudio),
      room.onMessage("voting_start", onVotingStart),
      room.onMessage("vote_count_update", onVoteCountUpdate),
      room.onMessage("round_result", onRoundResult),
      room.onMessage("game_final", onGameFinal),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
    clearClipFallback();
    if (encoreTimer) clearTimeout(encoreTimer);
    if (barsTimer) clearTimeout(barsTimer);
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    dub.dispose();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  const RESULTS_SHOWN = 8;
  const PIPS_SHOWN = 8;
  $: sortedResults = results?.entries
    ? [...results.entries].sort((a, b) => (results?.scores[b.playerId] ?? 0) - (results?.scores[a.playerId] ?? 0) || b.voteCount - a.voteCount)
    : [];
  $: topScore = Math.max(1, ...sortedResults.map((e) => results?.scores[e.playerId] ?? 0));
  $: winnerEntry = results?.winner ? results.entries.find((e) => e.playerId === results?.winner) : undefined;
  $: playerList = [...state.players.values()];
  /** "Round 2 of 3" (or "Practice round"); empty for a one-round game. */
  $: roundLabel = practiceRound ? "Practice round" : totalRounds > 1 && roundNumber > 0 ? `Round ${roundNumber} of ${totalRounds}` : "";
  $: showTotals = totalRounds > 1 && !practiceRound && !!results?.totals;
  const FINAL_ROWS = 6;
  $: championRows = finalStandings ? finalStandings.standings.filter((row) => finalStandings?.champions.includes(row.playerId)) : [];

  let activeMusicTrack: "two_finger_johnny" | null = null;

  $: {
    const nextMusicTrack = !roundSkipped && (subPhase === "waiting" || subPhase === "category_selection" || subPhase === "category_reveal" || subPhase === "gif_selection")
      ? "two_finger_johnny"
      : null;
    if (nextMusicTrack !== activeMusicTrack) {
      activeMusicTrack = nextMusicTrack;
      dispatch("musictrackchange", { trackId: nextMusicTrack });
    }
  }
</script>

<svelte:window on:pointerdown={unlockAudio} on:keydown={unlockAudio} />

<div class="ao-tv flex-1 min-h-0 w-full flex flex-col items-center justify-center gap-[2.5vh] px-[4vw] py-[3vh]" style="--game-accent: #a855f7; --game-accent-strong: #9333ea;" data-testid="audio-overlay-tv">

  {#if audioBlocked}
    <div class="sound-prompt animate-pop-in" role="alert" data-testid="audio-overlay-tv-audio-blocked">
      <Icon name="speaker" size="1.4em" />
      The browser blocked the sound. Click anywhere or press any key on this screen to turn it on.
    </div>
  {/if}

  {#if roundSkipped}
    <div class="text-center space-y-[2vh]" data-testid="audio-overlay-tv-skipped">
      <h1 class="tv-title">Round <span class="pop">skipped</span></h1>
      <p class="tv-sub text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-[2vh]">
      <h1 class="tv-title">Audio <span class="pop">Overlay</span></h1>
      <p class="tv-sub text-app-secondary">Getting ready…</p>
    </div>

  {:else if subPhase === "category_selection"}
    <div class="w-full max-w-[150vh] text-center flex flex-col items-center gap-[3vh]" data-testid="audio-overlay-tv-category">
      {#if roundLabel}<span class="chip tv-chip chip-accent" data-testid="audio-overlay-tv-round">{roundLabel}</span>{/if}
      <h1 class="tv-title">Choose a <span class="pop">category</span></h1>
      <p class="tv-sub text-app-secondary">
        <span class="font-bold text-app-primary">{categoryChooserName}</span> is picking the theme · <span class="font-mono font-black text-app-primary">{fmt(categoryLeft)}</span>
      </p>
      <div class="grid grid-cols-4 gap-[2vh] w-full">
        {#each categories as cat, i (cat.id)}
          <div class="cat-card animate-rise-in" class:played={cat.played} style="animation-delay:{i * 60}ms" data-played={cat.played ? "true" : "false"}>
            <span class="cat-badge"><CategoryBadge icon={cat.icon} size="9vh" /></span>
            <p class="cat-name">{cat.name}</p>
            {#if cat.played}
              <p class="cat-played">{cat.playedRound ? `Played in round ${cat.playedRound}` : "Played in practice"}</p>
            {:else}
              <p class="cat-desc">{cat.description}</p>
            {/if}
          </div>
        {/each}
      </div>
    </div>

  {:else if subPhase === "category_reveal"}
    <div class="text-center flex flex-col items-center gap-[2.5vh]" data-testid="audio-overlay-tv-category-reveal">
      <p class="tv-sub text-app-muted">{categoryChooserName} chose…</p>
      {#if chosenCategory}
        <div class="animate-pop-in"><CategoryBadge icon={chosenCategory.icon} size="24vh" /></div>
        <h1 class="tv-title big">{chosenCategory.name}</h1>
        <p class="tv-sub text-app-secondary">{chosenCategory.description}</p>
      {/if}
    </div>

  {:else if subPhase === "gif_selection"}
    <div class="w-full max-w-[150vh] text-center flex flex-col items-center gap-[2.5vh]" data-testid="audio-overlay-tv-clip-pick">
      {#if roundLabel}<span class="chip tv-chip chip-accent" data-testid="audio-overlay-tv-round">{roundLabel}</span>{/if}
      <h1 class="tv-title">Pick your <span class="pop">clips!</span></h1>
      {#if gifCategoryInfo}
        <p class="tv-sub flex items-center gap-[1vw] text-app-secondary">
          <CategoryBadge icon={gifCategoryInfo.icon} size="5vh" /> {gifCategoryInfo.name}
        </p>
      {/if}
      <p class="tv-timer font-mono">{fmt(gifLeft)}</p>
      <div class="flex gap-[1.2vh] justify-center flex-wrap max-w-full">
        {#each playerList as p (p.id)}
          {@const picking = selectorIds.size === 0 || selectorIds.has(p.id)}
          <div class="pick-chip" class:done={picking && p.isReady} class:watching={!picking}>
            <PlayerIcon player={p} size={28} />
            <span class="truncate max-w-[16vw] font-semibold">{p.name}</span>
            <span class="pick-state">{!picking ? "Watching" : p.isReady ? "Picked!" : "Picking…"}</span>
          </div>
        {/each}
      </div>
      <div class="w-full max-w-[70vh]">
        <div class="flex justify-between text-app-muted tv-small mb-[0.8vh]">
          <span>Picks in</span>
          <span>{selectionsSubmitted} / {selectionsTotal}</span>
        </div>
        <div class="bar-track">
          <span class="bar-fill" style="transform:scaleX({selectionsTotal > 0 ? selectionsSubmitted / selectionsTotal : 0})"></span>
        </div>
        <div class="bar-track thin mt-[1vh]" aria-hidden="true">
          <span class="bar-fill time" style="transform:scaleX({gifFraction.toFixed(3)})"></span>
        </div>
      </div>
    </div>

  {:else if subPhase === "recording_prepare" || subPhase === "recording"}
    <div class="w-full flex flex-col items-center gap-[2vh]" data-testid="audio-overlay-tv-recording" data-stage={subPhase}>
      {#if turnCount > 0}
        <span class="chip tv-chip">Dubber {turnNumber} of {turnCount}</span>
      {/if}
      <div class="stage">
        <div class="curtain left" class:closed={subPhase === "recording"} aria-hidden="true"></div>
        <div class="curtain right" class:closed={subPhase === "recording"} aria-hidden="true"></div>
        <div class="stage-content" class:on-curtain={subPhase === "recording"}>
          {#if subPhase === "recording_prepare"}
            <p class="tv-eyebrow">Up next</p>
            <h1 class="tv-title">{recorderName}</h1>
            <p class="tv-sub">Grab your phone and find a quiet corner</p>
            <p class="tv-timer font-mono">{Math.ceil(prepareLeft)}</p>
          {:else if recorderSubmitted}
            <span class="done-badge animate-pop-in" aria-hidden="true"><Icon name="check" size="6vh" /></span>
            <h1 class="tv-title">Dub in the can!</h1>
            <p class="tv-sub">{recorderName} is done. You can listen again.</p>
          {:else}
            <CoverEars size="18vh" />
            <h1 class="tv-title">Cover your ears!</h1>
            <p class="tv-sub"><b>{recorderName}</b> is recording in secret</p>
            <div class="drain" aria-hidden="true"><span style="transform:scaleX({turnFraction.toFixed(3)})"></span></div>
            <p class="tv-sub font-mono font-black">{fmt(turnLeft)}</p>
          {/if}
        </div>
      </div>
      {#if upNext.length > 0}
        <p class="tv-small text-app-muted flex items-center gap-[1vw] flex-wrap justify-center">
          <span class="uppercase tracking-widest">Then</span>
          {#each upNext as name}<span class="chip">{name}</span>{/each}
        </p>
      {/if}
    </div>

  {:else if subPhase === "playback"}
    <div class="w-full flex flex-col items-center gap-[2vh]" data-testid="audio-overlay-tv-playback" data-stage={playbackStage}>
      <div class="flex items-center gap-[2vw]">
        <h1 class="tv-title">Dub <span class="pop">#{playbackEntryNumber}</span>{#if playbackEntryCount > 0}<span class="of"> of {playbackEntryCount}</span>{/if}</h1>
        <span class="on-air" class:live={onAir} data-testid="audio-overlay-tv-on-air"><span class="on-air-dot"></span>ON AIR</span>
      </div>
      <div class="screen" class:dimmed={playbackStage === "intro"}>
        {#if playbackGifUrl}
          <ClipMedia
            src={playbackGifUrl}
            label={playbackGifLabel}
            playing={clipPlaying}
            restartKey={clipRestart}
            preloadRestart={playbackStage === "intro"}
            fit="contain"
          />
        {/if}
        {#if leadStep !== null}
          {#key leadStep}
            <span class="lead-in" class:dub={leadStep === "dub"} data-testid="audio-overlay-tv-lead-in">
              {leadStep === "dub" ? "DUB!" : leadStep}
            </span>
          {/key}
        {:else if playbackStage === "dub" && now - introStartLocal - introMs < 700 && introMs > 0}
          <span class="lead-in dub fade" aria-hidden="true">DUB!</span>
        {/if}
      </div>
      <LevelMeter read={readDubLevels} bars={28} label="Dub level" testid="audio-overlay-tv-meter" class="tv-meter" />
      {#if playbackStage === "intro"}
        <p class="tv-small text-app-muted">Watch the clip — the dub starts with it</p>
      {/if}
    </div>

  {:else if subPhase === "playback_done"}
    <div class="text-center space-y-[2vh]">
      <h1 class="tv-title">That's every <span class="pop">dub!</span></h1>
      <p class="tv-sub text-app-secondary">Time to vote…</p>
    </div>

  {:else if subPhase === "voting"}
    <div class="w-full flex flex-col items-center gap-[2vh]" data-testid="audio-overlay-tv-vote">
      <div class="flex items-center gap-[2vw]">
        <h1 class="tv-title">Vote on your <span class="pop">phones!</span></h1>
        <span class="chip tv-chip font-mono" class:urgent={votingLeft <= 5}>{fmt(votingLeft)}</span>
        <span class="chip tv-chip">{votesIn} / {totalVoters} voted</span>
      </div>
      <div class="vote-grid" style="--cols:{voteCols};--tile-h:{tileH}vh">
        {#each votingEntries as entry (entry.entryNumber)}
          <div
            class="vote-tile"
            class:current={reelNow === entry.entryNumber}
            class:dim={reelNow !== null && reelNow !== entry.entryNumber}
            data-testid="audio-overlay-tv-entry-{entry.entryNumber}"
          >
            <ClipMedia src={entry.gifUrl} label={entry.gifLabel} restartKey={reelRestart[entry.entryNumber] ?? 0} />
            <span class="tile-num">#{entry.entryNumber}</span>
            {#if reelNow === entry.entryNumber}
              <span class="tile-live"><Icon name="speaker" size="1.1em" /> Replaying</span>
            {/if}
          </div>
        {/each}
      </div>
      <div class="flex items-center gap-[2vw] h-[6vh]">
        {#if reelNow !== null}
          <p class="tv-small text-app-secondary whitespace-nowrap">Replaying <b class="text-app-primary">Dub #{reelNow}</b></p>
          <LevelMeter read={readDubLevels} bars={20} label="Dub level" class="tv-meter small" />
        {:else if reelDone}
          <p class="tv-small text-app-secondary">That's the reel. Get your votes in!</p>
        {:else}
          <p class="tv-small text-app-secondary">The replays start in a moment…</p>
        {/if}
      </div>
      <div class="bar-track w-full max-w-[70vh]" aria-hidden="true">
        <span class="bar-fill" style="transform:scaleX({totalVoters > 0 ? votesIn / totalVoters : 0})"></span>
      </div>
    </div>

  {:else if subPhase === "results"}
    {#if winnerEntry}<Confetti />{/if}
    <!-- A TV can't scroll: the winner sits beside the scores, which stop at
         eight rows. The overall standings follow on the round-end screen. -->
    <div class="flex min-h-0 w-full max-w-[170vh] flex-col gap-[2.5vh]" data-testid="audio-overlay-tv-results">
      <div class="flex items-center justify-center gap-[2vw]">
        {#if roundLabel}<span class="chip tv-chip chip-accent" data-testid="audio-overlay-tv-round">{roundLabel}</span>{/if}
        <h1 class="tv-title text-center">The <span class="pop">results</span></h1>
      </div>
      {#if results}
        <div class="grid min-h-0 items-center gap-[4vw] {winnerEntry ? 'grid-cols-[minmax(0,0.95fr)_minmax(0,1.05fr)]' : ''}">
          {#if winnerEntry}
            <div class="flex flex-col items-center gap-[1.5vh] text-center" data-testid="audio-overlay-tv-winner">
              <div class="gold-frame">
                <span class="crown-drop" aria-hidden="true"><Icon name="crown" size="8vh" /></span>
                <div class="gold-screen">
                  <ClipMedia src={winnerEntry.gifUrl} label={winnerEntry.gifLabel} restartKey={encoreRestart} />
                </div>
              </div>
              <p class="tv-small uppercase tracking-widest text-app-muted">Best dub{winnerEntry.entryNumber ? ` · #${winnerEntry.entryNumber}` : ""}</p>
              <p class="winner-name truncate max-w-full">{winnerEntry.playerName}</p>
              <p class="tv-sub text-app-secondary">{winnerEntry.voteCount} vote{winnerEntry.voteCount === 1 ? "" : "s"}</p>
            </div>
          {/if}

          <div class="panel p-[2.5vh]">
            <div class="flex flex-col gap-[1.2vh]">
              {#each sortedResults.slice(0, RESULTS_SHOWN) as entry, i (entry.playerId)}
                {@const score = results.scores[entry.playerId] ?? 0}
                {@const isWinner = entry.playerId === results.winner}
                {@const resultPlayer = state.players.get(entry.playerId)}
                <div class="score-row" class:with-total={showTotals} data-testid="audio-overlay-tv-score-row">
                  <span class="row-num font-mono">{entry.entryNumber ? `#${entry.entryNumber}` : `${i + 1}.`}</span>
                  {#if resultPlayer}
                    <PlayerIcon player={resultPlayer} size={30} />
                  {:else}
                    <span class="row-avatar"></span>
                  {/if}
                  <span class="row-name">
                    <span class="truncate">{entry.playerName}</span>
                    {#if isWinner}<Icon name="crown" size="1.1em" />{/if}
                  </span>
                  <span class="row-bar">
                    <span
                      class="row-fill"
                      class:gold={isWinner}
                      style="transform:scaleX({barsShown ? score / topScore : 0});transition-delay:{i * 50}ms"
                    ></span>
                  </span>
                  <span class="row-pips" aria-label="{entry.voteCount} votes">
                    {#each Array.from({ length: Math.min(entry.voteCount, PIPS_SHOWN) }, (_, k) => k) as k}
                      <span class="pip" style="animation-delay:{300 + i * 50 + k * 60}ms"></span>
                    {/each}
                    {#if entry.voteCount > PIPS_SHOWN}<span class="tv-small text-app-muted">+{entry.voteCount - PIPS_SHOWN}</span>{/if}
                  </span>
                  <span class="row-score font-mono" class:gain={score > 0}>+{score}</span>
                  {#if showTotals}
                    <span class="row-total font-mono" data-testid="audio-overlay-tv-total">{results.totals?.[entry.playerId] ?? score}</span>
                  {/if}
                </div>
              {/each}
            </div>
            {#if showTotals}
              <p class="mt-[1.2vh] text-right tv-small text-app-muted">
                {results.finalRound ? "Game totals after the last round" : `Game totals after round ${roundNumber}`}
              </p>
            {/if}
            {#if sortedResults.length > RESULTS_SHOWN}
              <p class="mt-[1vh] text-center tv-small text-app-muted">+{sortedResults.length - RESULTS_SHOWN} more</p>
            {/if}
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "final"}
    {#if championRows.length > 0}<Confetti />{/if}
    <!-- After the last of several rounds. Fits 1280×720: the champion and
         the top six totals on the left, one row per round on the right. -->
    <div class="flex min-h-0 w-full max-w-[170vh] flex-col gap-[2.5vh]" data-testid="audio-overlay-tv-final">
      <div class="flex items-center justify-center gap-[2vw]">
        <span class="chip tv-chip chip-accent">After {totalRounds} rounds</span>
        <h1 class="tv-title text-center">Final <span class="pop">standings</span></h1>
      </div>
      {#if finalStandings}
        <div class="grid min-h-0 grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] items-start gap-[3vw]">
          <div class="flex min-h-0 flex-col gap-[2vh]">
            <div class="champion-card animate-pop-in" data-testid="audio-overlay-tv-champion">
              <span class="crown-drop" aria-hidden="true"><Icon name="trophy" size="7vh" /></span>
              {#if championRows.length > 0}
                <div class="flex items-center justify-center gap-[1vw]">
                  {#each championRows.slice(0, 3) as row (row.playerId)}
                    {@const champ = state.players.get(row.playerId)}
                    {#if champ}<PlayerIcon player={champ} size={48} />{/if}
                  {/each}
                </div>
                <p class="tv-small uppercase tracking-widest text-app-muted">{championRows.length > 1 ? "Joint champions" : "Champion"}</p>
                <p class="winner-name truncate max-w-full">{championRows.map((row) => row.playerName).join(" & ")}</p>
                <p class="tv-sub text-app-secondary">
                  {championRows[0].total} points · won {championRows[0].roundsWon} of {finalStandings.totalRounds} round{finalStandings.totalRounds === 1 ? "" : "s"}
                </p>
              {:else}
                <p class="winner-name">No champion</p>
                <p class="tv-sub text-app-secondary">Nobody scored this game.</p>
              {/if}
            </div>
            <div class="panel p-[2vh]" data-testid="audio-overlay-tv-final-scores">
              <div class="flex flex-col gap-[0.7vh]">
                {#each finalStandings.standings.slice(0, FINAL_ROWS) as row, i (row.playerId)}
                  {@const finalPlayer = state.players.get(row.playerId)}
                  <div class="final-row animate-rise-in" class:top={row.rank === 1} style="animation-delay:{300 + i * 70}ms">
                    <span class="row-num font-mono">{row.rank}.</span>
                    {#if finalPlayer}<PlayerIcon player={finalPlayer} size={24} />{:else}<span class="row-avatar"></span>{/if}
                    <span class="row-name"><span class="truncate">{row.playerName}</span>{#if row.rank === 1 && row.total > 0}<Icon name="crown" size="1.1em" />{/if}</span>
                    <span class="row-score gain font-mono">{row.total}</span>
                  </div>
                {/each}
              </div>
              {#if finalStandings.standings.length > FINAL_ROWS}
                <p class="mt-[0.8vh] text-center tv-small text-app-muted">+{finalStandings.standings.length - FINAL_ROWS} more</p>
              {/if}
            </div>
          </div>

          <div class="panel flex min-h-0 flex-col gap-[1.2vh] p-[2vh]" data-testid="audio-overlay-tv-round-winners">
            <p class="tv-small uppercase tracking-widest text-app-muted">Round by round</p>
            {#each finalStandings.history.slice(0, 5) as entry, i (entry.round)}
              <div class="history-row animate-rise-in" style="animation-delay:{500 + i * 120}ms">
                <span class="history-round font-mono">R{entry.round}</span>
                <span class="history-clip">
                  {#if entry.gifUrl}
                    <ClipMedia src={entry.gifUrl} label={entry.gifLabel ?? entry.category.name} />
                  {:else}
                    <CategoryBadge icon={entry.category.icon} size="6vh" />
                  {/if}
                </span>
                <span class="min-w-0 flex-1">
                  <span class="flex items-center gap-[0.5vw] tv-small text-app-muted">
                    <CategoryBadge icon={entry.category.icon} size="2.6vh" /> {entry.category.name}
                  </span>
                  <span class="block truncate font-bold text-app-primary history-name">
                    {entry.winnerNames.length > 0 ? entry.winnerNames.join(" & ") : "No votes"}
                  </span>
                </span>
                <span class="tv-small text-app-secondary whitespace-nowrap">{entry.votes} vote{entry.votes === 1 ? "" : "s"}</span>
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="ao-tv-sound" on:click={toggleSound} />
</div>

<style>
  .ao-tv { position: relative; }
  .tv-title {
    font-family: var(--font-display);
    font-size: clamp(2.4rem, 8vh, 5rem);
    line-height: 0.95;
    letter-spacing: 0.035em;
    color: var(--text-primary);
  }
  .tv-title.big { font-size: clamp(3rem, 12vh, 7rem); }
  .tv-title .pop { background-image: var(--pop-gradient); -webkit-background-clip: text; background-clip: text; color: transparent; }
  .tv-title .of { font-size: 0.5em; color: var(--text-muted); }
  .tv-sub { font-size: clamp(1.1rem, 3vh, 1.8rem); }
  .tv-small { font-size: clamp(0.85rem, 2.1vh, 1.2rem); }
  .tv-eyebrow { font-size: clamp(0.9rem, 2.4vh, 1.3rem); letter-spacing: 0.3em; text-transform: uppercase; font-weight: 800; }
  .tv-timer { font-size: clamp(3rem, 11vh, 6.5rem); font-weight: 900; line-height: 1; color: var(--text-primary); }
  .tv-chip { font-size: clamp(0.9rem, 2.2vh, 1.25rem); padding: 0.35em 0.9em; }
  .chip.urgent { color: #ffffff; background-color: #dc2626; border-color: #dc2626; }

  .sound-prompt {
    position: absolute;
    top: 2vh;
    left: 50%;
    z-index: 30;
    display: flex;
    align-items: center;
    gap: 0.6em;
    max-width: 90vw;
    margin-left: -35vw;
    width: 70vw;
    justify-content: center;
    padding: 1.2vh 2vw;
    border-radius: 9999px;
    font-size: clamp(1rem, 2.6vh, 1.5rem);
    font-weight: 700;
    color: #ffffff;
    background: #dc2626;
    box-shadow: 0 1.5vh 4vh -1vh rgba(0, 0, 0, 0.5);
  }

  /* Category cards */
  .cat-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1vh;
    padding: 2.2vh 1.2vw;
    border-radius: 2.4vh;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .cat-name { font-weight: 800; font-size: clamp(1rem, 2.6vh, 1.5rem); color: var(--text-primary); }
  .cat-card.played { opacity: 0.45; }
  .cat-card.played .cat-badge { filter: grayscale(1); }
  .cat-played {
    font-size: clamp(0.75rem, 1.8vh, 1rem);
    font-weight: 800;
    letter-spacing: 0.06em;
    text-transform: uppercase;
    color: var(--text-muted);
  }
  .cat-desc {
    font-size: clamp(0.75rem, 1.8vh, 1rem);
    color: var(--text-muted);
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }

  /* Clip picking */
  .pick-chip {
    display: inline-flex;
    align-items: center;
    gap: 0.6vw;
    padding: 0.8vh 1.1vw;
    border-radius: 9999px;
    font-size: clamp(0.85rem, 2.1vh, 1.15rem);
    color: var(--text-primary);
    background: var(--bg-surface-alt);
    border: 2px solid var(--border-default);
  }
  .pick-chip .pick-state { color: var(--text-muted); font-weight: 700; }
  .pick-chip.done { border-color: #22c55e; }
  .pick-chip.done .pick-state { color: #16a34a; }
  :global(:root:not(.light)) .pick-chip.done .pick-state { color: #4ade80; }
  .pick-chip.watching { opacity: 0.6; }
  .bar-track {
    display: block;
    height: 1.6vh;
    border-radius: 9999px;
    overflow: hidden;
    background: var(--bg-surface-dim);
  }
  .bar-track.thin { height: 0.8vh; }
  .bar-fill {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: inherit;
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 400ms ease;
  }
  .bar-fill.time { background: var(--text-faint); transition: transform 100ms linear; }

  /* Recording: the curtain */
  .stage {
    position: relative;
    width: min(92vw, 150vh);
    height: 56vh;
    border-radius: 3vh;
    overflow: hidden;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .curtain {
    position: absolute;
    top: 0;
    bottom: 0;
    width: 50.5%;
    background:
      repeating-linear-gradient(90deg, rgba(0, 0, 0, 0.18) 0 2vw, rgba(255, 255, 255, 0.05) 2vw 4vw),
      linear-gradient(180deg, #b3123a, #6d0a24);
    transition: transform 900ms cubic-bezier(0.6, 0, 0.2, 1);
  }
  .curtain.left { left: 0; transform: translateX(-92%); }
  .curtain.right { right: 0; transform: translateX(92%); }
  .curtain.closed { transform: translateX(0); }
  .stage-content {
    position: relative;
    z-index: 2;
    height: 100%;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1.5vh;
    padding: 3vh 4vw;
    text-align: center;
    color: var(--text-primary);
  }
  .stage-content.on-curtain { color: #ffffff; }
  .stage-content.on-curtain .tv-title { color: #ffffff; }
  .drain {
    width: min(60vh, 70%);
    height: 1.2vh;
    border-radius: 9999px;
    overflow: hidden;
    background: rgba(255, 255, 255, 0.22);
  }
  .drain span {
    display: block;
    width: 100%;
    height: 100%;
    background: #ffffff;
    transform-origin: left center;
    transition: transform 100ms linear;
  }
  .done-badge {
    display: grid;
    place-items: center;
    width: 11vh;
    height: 11vh;
    border-radius: 9999px;
    background: rgba(255, 255, 255, 0.92);
  }

  /* Playback */
  .on-air {
    display: inline-flex;
    align-items: center;
    gap: 0.5em;
    padding: 0.5vh 1.2vw;
    border-radius: 1vh;
    font-weight: 900;
    letter-spacing: 0.12em;
    font-size: clamp(1rem, 2.8vh, 1.6rem);
    color: #ffffff;
    background: #7f1d1d;
    opacity: 0.35;
    transition: opacity 250ms ease;
  }
  .on-air.live { opacity: 1; background: #dc2626; }
  .on-air-dot { width: 0.7em; height: 0.7em; border-radius: 9999px; background: #ffffff; }
  .on-air.live .on-air-dot { animation: blink 1s ease-in-out infinite; }
  @keyframes blink { 0%, 100% { opacity: 1; } 50% { opacity: 0.2; } }
  .screen {
    position: relative;
    flex-shrink: 0;
    height: 58vh;
    aspect-ratio: 16 / 10;
    max-width: 92vw;
    border-radius: 2.4vh;
    overflow: hidden;
    background: #1c1530;
    box-shadow: 0 3vh 6vh -3vh rgba(0, 0, 0, 0.6);
  }
  .screen::after {
    content: "";
    position: absolute;
    inset: 0;
    background: rgba(10, 6, 24, 0.55);
    opacity: 0;
    transition: opacity 300ms ease;
    pointer-events: none;
  }
  .screen.dimmed::after { opacity: 1; }
  .lead-in {
    position: absolute;
    inset: 0;
    z-index: 2;
    display: grid;
    place-items: center;
    font-family: var(--font-display);
    font-size: 26vh;
    line-height: 1;
    color: #ffffff;
    text-shadow: 0 0.6vh 0 rgba(0, 0, 0, 0.35);
    animation: count 900ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
    pointer-events: none;
  }
  .lead-in.dub { color: var(--pop-yellow); font-size: 20vh; }
  .lead-in.fade { animation: dub-out 700ms ease-out both; }
  @keyframes count {
    0% { opacity: 0; transform: scale(0.6); }
    25% { opacity: 1; transform: scale(1.08); }
    70% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(0.96); }
  }
  @keyframes dub-out {
    0% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(1.3); }
  }
  :global(.tv-meter) { --meter-height: 6vh; --meter-bar: 1.1vw; --meter-color: var(--pop-pink); width: min(70vh, 60vw); }
  :global(.tv-meter.small) { --meter-height: 4.5vh; width: 30vh; }

  /* Voting reel */
  .vote-grid {
    display: grid;
    grid-template-columns: repeat(var(--cols), calc(var(--tile-h) * 1.6));
    gap: 2vh;
    justify-content: center;
  }
  .vote-tile {
    position: relative;
    height: var(--tile-h);
    border-radius: 1.8vh;
    overflow: hidden;
    border: 0.4vh solid var(--border-default);
    background: #1c1530;
    transition: transform 300ms ease, opacity 300ms ease, border-color 300ms ease;
  }
  .vote-tile.current { transform: scale(1.05); border-color: var(--game-accent); z-index: 1; box-shadow: 0 0 0 0.5vh var(--game-accent); }
  .vote-tile.dim { opacity: 0.6; }
  .tile-num {
    position: absolute;
    left: 1vh;
    bottom: 1vh;
    padding: 0 1.2vh;
    border-radius: 1.2vh;
    font-family: var(--font-display);
    font-size: clamp(1.6rem, 5.5vh, 3.4rem);
    line-height: 1.15;
    color: #ffffff;
    background: rgba(20, 12, 40, 0.8);
  }
  .tile-live {
    position: absolute;
    top: 1vh;
    left: 1vh;
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    padding: 0.3vh 1vh;
    border-radius: 9999px;
    font-size: clamp(0.8rem, 1.9vh, 1.1rem);
    font-weight: 800;
    color: #ffffff;
    background: #dc2626;
  }

  /* Results */
  .gold-frame {
    position: relative;
    padding: 1vh;
    border-radius: 2.6vh;
    background: linear-gradient(135deg, #ffe58a, #f5b301 45%, #ffd84d 70%, #c98a00);
    box-shadow: 0 3vh 6vh -3vh rgba(201, 138, 0, 0.6);
  }
  .gold-screen {
    position: relative;
    height: 34vh;
    aspect-ratio: 16 / 10;
    border-radius: 1.8vh;
    overflow: hidden;
    background: #1c1530;
  }
  .crown-drop {
    position: absolute;
    top: -5.5vh;
    left: 50%;
    z-index: 2;
    margin-left: -4vh;
    animation: crown-drop 600ms 300ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  @keyframes crown-drop {
    from { opacity: 0; transform: translateY(-20px); }
    to { opacity: 1; transform: translateY(0); }
  }
  .winner-name { font-family: var(--font-display); font-size: clamp(2rem, 7vh, 4.2rem); line-height: 1; color: var(--text-primary); }
  .score-row {
    display: grid;
    grid-template-columns: 3.2em auto minmax(0, 9em) minmax(0, 1fr) auto 4em;
    align-items: center;
    gap: 1vw;
    font-size: clamp(0.9rem, 2.3vh, 1.3rem);
  }
  .row-num { color: var(--text-faint); }
  .row-avatar { width: 30px; height: 30px; border-radius: 9999px; background: var(--bg-surface-dim); }
  .row-name { display: inline-flex; align-items: center; gap: 0.35em; min-width: 0; font-weight: 700; color: var(--text-primary); }
  .row-bar { display: block; height: 2.2vh; border-radius: 9999px; overflow: hidden; background: var(--bg-surface-dim); }
  .row-fill {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: inherit;
    background: var(--game-accent);
    transform-origin: left center;
    transition: transform 700ms cubic-bezier(0.2, 0.8, 0.2, 1);
  }
  .row-fill.gold { background: var(--pop-yellow); }
  .row-pips { display: inline-flex; align-items: center; gap: 0.3vw; min-width: 6vw; }
  .pip {
    width: 1.4vh;
    height: 1.4vh;
    border-radius: 9999px;
    background: var(--pop-pink);
    animation: pop-pip 300ms cubic-bezier(0.2, 0.9, 0.3, 1.4) both;
  }
  @keyframes pop-pip { from { opacity: 0; transform: scale(0); } to { opacity: 1; transform: scale(1); } }
  .score-row.with-total { grid-template-columns: 3.2em auto minmax(0, 9em) minmax(0, 1fr) auto 4em 4.5em; }
  .row-total {
    justify-self: end;
    min-width: 3.6em;
    padding: 0.1em 0.5em;
    border-radius: 9999px;
    text-align: center;
    font-weight: 900;
    color: var(--text-primary);
    background: var(--bg-surface-dim);
  }
  .row-score { text-align: right; color: var(--text-faint); }
  .row-score.gain { color: var(--text-primary); font-weight: 800; }

  /* Final standings */
  .champion-card {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 1vh;
    padding: 4vh 2vw 2vh;
    border-radius: 2.6vh;
    text-align: center;
    background: var(--bg-surface);
    border: 0.5vh solid #f5b301;
    box-shadow: 0 3vh 6vh -3vh rgba(201, 138, 0, 0.55);
  }
  .champion-card .crown-drop { top: -4vh; margin-left: -3.5vh; }
  .champion-card .winner-name { font-size: clamp(1.6rem, 5.5vh, 3.2rem); }
  .final-row {
    display: grid;
    grid-template-columns: 2.2em auto minmax(0, 1fr) auto;
    align-items: center;
    gap: 1vw;
    font-size: clamp(0.9rem, 2.3vh, 1.3rem);
  }
  .final-row.top .row-name { color: var(--text-primary); }
  .history-row {
    display: flex;
    align-items: center;
    gap: 1.2vw;
    min-height: 0;
  }
  .history-round {
    font-weight: 900;
    font-size: clamp(1rem, 2.6vh, 1.5rem);
    color: var(--text-muted);
    min-width: 2.2em;
  }
  .history-clip {
    position: relative;
    display: grid;
    place-items: center;
    flex-shrink: 0;
    height: 8.5vh;
    aspect-ratio: 16 / 10;
    border-radius: 1.2vh;
    overflow: hidden;
    background: #1c1530;
  }
  .history-name { font-size: clamp(1rem, 2.6vh, 1.45rem); }

  @media (prefers-reduced-motion: reduce) {
    .curtain { transition: opacity 300ms ease; }
    .vote-tile.current { transform: none; }
    .lead-in { animation: none; }
    .lead-in.fade { display: none; }
  }
</style>
