<script lang="ts">
  /**
   * TV game component for "Sound Replication" (registry-06).
   *
   * Shows the round's target sound as its real waveform with a playhead while
   * it plays (2–3 times), each turn's 3-2-1-GO and the recorder's LIVE mic
   * level (relayed from their phone), then a reveal per player: the target's
   * loudness against the take's, the take itself played back, and the score
   * counting up. Round results are capped to fit a 720p screen.
   *
   * Server messages listened:
   *   sound_target_play, sound_turn_start, sound_recording_countdown,
   *   sound_recording_active, sound_level, sound_player_reviewing,
   *   sound_player_retry, sound_player_submitted, sound_turn_complete,
   *   sound_scoring, sound_result_reveal, sound_reveal_audio (view screens
   *   only), sound_round_leaderboard, round_skipped, sound_round_sync
   *   (GX-02: pushed by the server when this display (re)joins mid-round —
   *   displays never send messages)
   *
   * G06-4: if the browser blocks autoplay, the TV says so and plays the
   * target on the next click/keypress instead of failing silently.
   */
  import { onMount, onDestroy } from "svelte";
  import { tweened } from "svelte/motion";
  import { cubicOut } from "svelte/easing";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import TvSoundToggle from "../shared/TvSoundToggle.svelte";
  import {
    installSoundRepFxAudioUnlock,
    playLeaderboardFanfare,
    setSoundRepFxEnabled,
    soundRepFxEnabled,
  } from "../shared/soundReplicationFx";
  import SoundWave from "../shared/SoundReplicationWave.svelte";
  import SoundCompare from "../shared/SoundReplicationCompare.svelte";
  import {
    base64ToBlob,
    hintText,
    isPlayableTargetFile,
    playClip,
    verdictFor,
  } from "../shared/soundReplicationAudio";
  import type { ClipPlayback } from "../shared/soundReplicationAudio";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  const reducedMotion =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;

  let viewportH = 720;
  $: vh = viewportH / 100;

  // ── Timers ───────────────────────────────────────────────────────

  let timers: ReturnType<typeof setTimeout>[] = [];
  function later(fn: () => void, ms: number) {
    const t = setTimeout(() => {
      timers = timers.filter((x) => x !== t);
      fn();
    }, Math.max(0, ms));
    timers.push(t);
  }
  function clearLater() {
    for (const t of timers) clearTimeout(t);
    timers = [];
  }

  // ── Sub-phase ────────────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "target"
    | "prepare"
    | "countdown"
    | "recording"
    | "reviewing"
    | "submitted"
    | "turn_complete"
    | "scoring"
    | "reveal"
    | "leaderboard";

  let subPhase: SubPhase = "waiting";

  // ── Target ───────────────────────────────────────────────────────

  interface TargetInfo {
    id: string;
    label: string;
    hint: string;
    file: string;
    durationMs: number;
    waveform: number[];
  }

  let target: TargetInfo | null = null;
  let plays = 3;
  let gapMs = 750;
  let practice = false;
  let sittingOut: { id: string; name: string }[] = [];

  let targetPlayback: ClipPlayback | null = null;
  let targetProgress = -1;
  let targetPlayIndex = 0;
  /** How many plays the current run has (a replay after unlock is 1). */
  let playsThisRun = 3;
  let targetPlaying = false;
  /** Autoplay was refused: show a prompt and retry on the next interaction. */
  let audioBlocked = false;
  /** The target can't be played here at all (missing file / codec). */
  let audioUnavailable = false;

  function readTarget(raw: unknown): TargetInfo | null {
    if (!raw || typeof raw !== "object") return null;
    const t = raw as Record<string, unknown>;
    if (typeof t.id !== "string" || !isPlayableTargetFile(t.file)) return null;
    return {
      id: t.id,
      label: typeof t.label === "string" ? t.label : "Mystery sound",
      hint: typeof t.hint === "string" ? t.hint : "",
      file: t.file,
      durationMs: typeof t.durationMs === "number" ? t.durationMs : 500,
      waveform: Array.isArray(t.waveform) ? t.waveform.filter((v): v is number => typeof v === "number") : [],
    };
  }

  function playTarget(times: number, leadInMs = 0) {
    stopTarget();
    if (!target || times <= 0) return;
    audioBlocked = false;
    audioUnavailable = false;
    targetPlayIndex = 0;
    playsThisRun = times;
    targetProgress = 0;
    targetPlayback = playClip(target.file, {
      plays: times,
      gapMs,
      leadInMs,
      onProgress: (p, i) => { targetProgress = p; targetPlayIndex = i; },
      onPlayingChange: (playing) => { targetPlaying = playing; },
      onBlocked: () => { audioBlocked = true; },
      onUnavailable: () => { audioUnavailable = true; },
    });
  }

  function stopTarget() {
    targetPlayback?.stop();
    targetPlayback = null;
    targetPlaying = false;
  }

  /** A click/keypress grants autoplay; replay the target if it was blocked. */
  function unlockAudio() {
    if (!audioBlocked) return;
    audioBlocked = false;
    // Only replay while the target is being presented — never over a take.
    if (subPhase === "target") playTarget(1);
  }

  // ── Turns ────────────────────────────────────────────────────────

  let turnOrder: { id: string; name: string }[] = [];
  let completedIds: string[] = [];
  let skippedIds: string[] = [];
  let currentTurnPlayerId = "";
  let currentTurnPlayerName = "";
  let currentTurnIndex = 0;
  let totalTurns = 0;
  let nextPlayerName = "";
  let lastTurnSkipped = false;

  let countdownNumber = 3;
  let countdownTimer: ReturnType<typeof setInterval> | null = null;

  function startCountdown(durationMs: number) {
    stopCountdown();
    const endsAt = Date.now() + durationMs;
    countdownNumber = Math.max(1, Math.ceil(durationMs / 1000));
    countdownTimer = setInterval(() => {
      countdownNumber = Math.max(1, Math.ceil((endsAt - Date.now()) / 1000));
      if (Date.now() >= endsAt) stopCountdown();
    }, 100);
  }
  function stopCountdown() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = null;
  }

  // Recording / review clocks
  const TRACE_BARS = 40;
  let liveTrace: number[] = Array(TRACE_BARS).fill(0);
  let recordingEndTime = 0;
  let recordingTimeLeft = 0;
  let turnEndTime = 0;
  let reviewWindowMs = 10_000;
  let reviewFraction = 1;
  let clockTimer: ReturnType<typeof setInterval> | null = null;

  function startClock() {
    stopClock();
    clockTimer = setInterval(() => {
      const now = Date.now();
      recordingTimeLeft = Math.max(0, (recordingEndTime - now) / 1000);
      // P5: the recording window is over → they're listening back, even if
      // the phone's `recording_stopped` hasn't arrived.
      if (subPhase === "recording" && recordingTimeLeft <= 0 && turnEndTime > now) subPhase = "reviewing";
      if (subPhase === "reviewing") {
        reviewFraction = reviewWindowMs > 0 ? Math.min(1, Math.max(0, (turnEndTime - now) / reviewWindowMs)) : 0;
      }
    }, 100);
  }
  function stopClock() {
    if (clockTimer) clearInterval(clockTimer);
    clockTimer = null;
  }

  // ── Reveal ───────────────────────────────────────────────────────

  interface RevealData {
    playerId: string;
    playerName: string;
    similarityScore: number;
    points: number;
    rank: number;
    totalPlayers: number;
    revealIndex: number;
    isLast: boolean;
    hasAudio?: boolean;
    revealMs?: number;
    playToMs?: number;
    countUpAtMs?: number;
    targetLabel?: string;
    targetCurve?: number[];
    takeCurve?: number[];
    matchStartSec?: number;
    matchEndSec?: number;
    hint?: string;
  }

  let reveal: RevealData | null = null;
  let revealKey = 0;
  let revealShowTake = false;
  let revealProgress = -1;
  let verdictShown = false;
  let revealAudioPlaying = false;
  /** The take that arrived for this reveal (view screens only). */
  let pendingAudio: { revealIndex: number; url: string } | null = null;
  let takePlayback: ClipPlayback | null = null;
  let sweepRaf = 0;
  const shownScore = tweened(0, { duration: reducedMotion ? 0 : 900, easing: cubicOut });

  /** When the take starts playing on the TV (ms into the reveal). */
  const REVEAL_AUDIO_AT_MS = 900;

  function stopRevealMedia() {
    takePlayback?.stop();
    takePlayback = null;
    revealAudioPlaying = false;
    if (sweepRaf) cancelAnimationFrame(sweepRaf);
    sweepRaf = 0;
  }

  function dropPendingAudio() {
    if (pendingAudio) URL.revokeObjectURL(pendingAudio.url);
    pendingAudio = null;
  }

  /** Playhead over the chart for a moment in the take (s). */
  function chartProgress(tSec: number, r: RevealData): number {
    const a = r.matchStartSec ?? 0;
    const b = r.matchEndSec ?? 0;
    if (b <= a) return 0;
    return Math.min(1, Math.max(0, (tSec - a) / (b - a)));
  }

  /** No audio: sweep the take bars in so the chart still "plays". */
  function sweepTake(r: RevealData, key: number) {
    const span = Math.max(600, Math.min(1600, ((r.matchEndSec ?? 0) - (r.matchStartSec ?? 0)) * 1000));
    if (reducedMotion) { revealShowTake = true; revealProgress = -1; return; }
    const t0 = performance.now();
    revealShowTake = true;
    const step = () => {
      if (key !== revealKey) return;
      const p = (performance.now() - t0) / span;
      if (p >= 1) { revealProgress = -1; sweepRaf = 0; return; }
      revealProgress = p;
      sweepRaf = requestAnimationFrame(step);
    };
    sweepRaf = requestAnimationFrame(step);
  }

  function playRevealTake(r: RevealData, key: number) {
    const audio = pendingAudio && pendingAudio.revealIndex === r.revealIndex ? pendingAudio : null;
    if (!audio || !r.playToMs) { sweepTake(r, key); return; }
    revealShowTake = true;
    revealProgress = 0;
    const playToSec = r.playToMs / 1000;
    takePlayback = playClip(audio.url, {
      stopAtMs: r.playToMs,
      onProgress: (p) => {
        if (key !== revealKey) return;
        revealProgress = chartProgress(p * playToSec, r);
      },
      onPlayingChange: (playing) => { revealAudioPlaying = playing; },
      onDone: () => { if (key === revealKey) { revealProgress = -1; revealAudioPlaying = false; } },
      onBlocked: () => { if (key === revealKey) sweepTake(r, key); },
      onUnavailable: () => { if (key === revealKey) sweepTake(r, key); },
    });
  }

  function showReveal(data: RevealData, elapsedMs = 0) {
    stopRevealMedia();
    subPhase = "reveal";
    reveal = data;
    revealKey++;
    const key = revealKey;
    revealShowTake = false;
    revealProgress = -1;
    verdictShown = false;
    shownScore.set(0, { duration: 0 });

    if (elapsedMs > 0) {
      // Resync mid-reveal: no audio, show where it should be.
      revealShowTake = true;
    } else {
      later(() => { if (key === revealKey) playRevealTake(data, key); }, REVEAL_AUDIO_AT_MS);
    }
    const countUpAt = Math.max(0, (data.countUpAtMs ?? 1400) - elapsedMs);
    later(() => {
      if (key !== revealKey) return;
      shownScore.set(data.similarityScore);
      later(() => { if (key === revealKey) verdictShown = true; }, reducedMotion ? 0 : 950);
    }, countUpAt);
  }

  function onRevealAudio(data: { playerId: string; revealIndex: number; mimeType?: string; audioBase64?: string }) {
    if (typeof data?.audioBase64 !== "string" || data.audioBase64.length === 0) return;
    const blob = base64ToBlob(data.audioBase64, typeof data.mimeType === "string" ? data.mimeType : "");
    if (!blob) return;
    dropPendingAudio();
    pendingAudio = { revealIndex: data.revealIndex, url: URL.createObjectURL(blob) };
  }

  // ── Leaderboard ──────────────────────────────────────────────────

  interface LeaderRow { playerId: string; playerName: string; similarityScore: number; points: number; rank: number }
  let leaderboard: LeaderRow[] = [];
  const LEADERBOARD_ROWS = 6;
  $: shownRows = leaderboard.slice(0, LEADERBOARD_ROWS);
  $: moreRows = Math.max(0, leaderboard.length - shownRows.length);

  let roundSkipped = false;
  let skipReason = "";

  // ── Message handlers ─────────────────────────────────────────────

  function resetRound() {
    clearLater();
    stopCountdown();
    stopClock();
    stopTarget();
    stopRevealMedia();
    dropPendingAudio();
    reveal = null;
    roundSkipped = false;
  }

  function onTargetPlay(data: {
    round: number;
    practice?: boolean;
    target?: unknown;
    plays?: number;
    gapMs?: number;
    leadInMs?: number;
    durationMs: number;
    turnOrder: { id: string; name: string }[];
    sittingOut?: { id: string; name: string }[];
  }) {
    resetRound();
    subPhase = "target";
    target = readTarget(data.target);
    plays = typeof data.plays === "number" ? data.plays : 3;
    gapMs = typeof data.gapMs === "number" ? data.gapMs : 750;
    practice = !!data.practice;
    sittingOut = Array.isArray(data.sittingOut) ? data.sittingOut : [];
    turnOrder = data.turnOrder ?? [];
    totalTurns = turnOrder.length;
    completedIds = [];
    skippedIds = [];
    playTarget(plays, data.leadInMs ?? 0);
  }

  function onTurnStart(data: {
    playerId: string;
    playerName: string;
    turnIndex: number;
    totalTurns: number;
    nextPlayerName?: string;
  }) {
    stopTarget();
    stopClock();
    subPhase = "prepare";
    currentTurnPlayerId = data.playerId;
    currentTurnPlayerName = data.playerName;
    currentTurnIndex = data.turnIndex;
    totalTurns = data.totalTurns;
    nextPlayerName = data.nextPlayerName ?? "";
    liveTrace = Array(TRACE_BARS).fill(0);
  }

  function onRecordingCountdown(data: { durationMs?: number }) {
    stopTarget();
    subPhase = "countdown";
    startCountdown(data?.durationMs ?? 3000);
  }

  function beginRecording(durationMs: number, reviewMs: number) {
    stopTarget();
    stopCountdown();
    subPhase = "recording";
    liveTrace = Array(TRACE_BARS).fill(0);
    reviewWindowMs = reviewMs;
    recordingEndTime = Date.now() + durationMs;
    turnEndTime = recordingEndTime + reviewMs;
    recordingTimeLeft = durationMs / 1000;
    reviewFraction = 1;
    startClock();
  }

  function onRecordingActive(data: { playerId: string; durationMs: number; reviewDurationMs?: number }) {
    beginRecording(data.durationMs, data.reviewDurationMs ?? reviewWindowMs);
  }

  function onLevel(data: { playerId: string; v: number }) {
    if (data.playerId !== currentTurnPlayerId || subPhase !== "recording") return;
    const v = typeof data.v === "number" ? Math.min(1, Math.max(0, data.v / 15)) : 0;
    liveTrace = [...liveTrace.slice(1), v];
  }

  function onPlayerReviewing(data: { playerId: string; remainingMs?: number }) {
    if (data.playerId !== currentTurnPlayerId) return;
    if (typeof data.remainingMs === "number") turnEndTime = Date.now() + data.remainingMs;
    reviewFraction = reviewWindowMs > 0 ? Math.min(1, (turnEndTime - Date.now()) / reviewWindowMs) : 0;
    subPhase = "reviewing";
  }

  function onPlayerRetry(data: { playerId: string; durationMs?: number }) {
    if (data.playerId !== currentTurnPlayerId) return;
    beginRecording(typeof data.durationMs === "number" ? data.durationMs : 4000, reviewWindowMs);
  }

  function onPlayerSubmitted(data: { playerId: string }) {
    if (data.playerId !== currentTurnPlayerId) return;
    stopClock();
    subPhase = "submitted";
  }

  function onTurnComplete(data: { playerId: string; submitted?: boolean; skipped?: boolean; nextPlayerName?: string }) {
    stopClock();
    stopCountdown();
    if (data.skipped) {
      if (!skippedIds.includes(data.playerId)) skippedIds = [...skippedIds, data.playerId];
    } else if (!completedIds.includes(data.playerId)) {
      completedIds = [...completedIds, data.playerId];
    }
    nextPlayerName = data.nextPlayerName ?? "";
    lastTurnSkipped = !!data.skipped;
    if (data.skipped) currentTurnPlayerName = turnOrder.find((t) => t.id === data.playerId)?.name ?? "";
    // Keep "Take submitted!" up for the submitter; otherwise say the turn's over.
    if (!(subPhase === "submitted" && data.playerId === currentTurnPlayerId)) subPhase = "turn_complete";
  }

  function onScoring() {
    stopClock();
    stopCountdown();
    subPhase = "scoring";
  }

  let soundOn = true;
  let removeAudioUnlock: (() => void) | null = null;
  function toggleSound(): void {
    soundOn = !soundOn;
    setSoundRepFxEnabled(soundOn);
  }

  function onLeaderboard(data: { round: number; results: LeaderRow[] }) {
    const fresh = subPhase !== "leaderboard";
    stopRevealMedia();
    dropPendingAudio();
    subPhase = "leaderboard";
    leaderboard = data.results ?? [];
    if (fresh && leaderboard.length > 0) playLeaderboardFanfare();
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  type SyncStage =
    | "idle" | "target" | "prepare" | "countdown" | "recording"
    | "turn_complete" | "scoring" | "reveal" | "leaderboard" | "skipped";

  /**
   * GX-02: idempotent round snapshot the server pushes to a display that
   * joined or refreshed mid-round (it missed the one-shot broadcasts).
   */
  function onRoundSync(data: {
    stage: SyncStage;
    practice?: boolean;
    target?: unknown;
    plays?: number;
    gapMs?: number;
    targetRemainingMs?: number;
    turnOrder: { id: string; name: string }[];
    sittingOut?: { id: string; name: string }[];
    currentPlayerId: string;
    currentPlayerName: string;
    turnIndex: number;
    totalTurns: number;
    nextPlayerName?: string;
    completedPlayerIds?: string[];
    skippedPlayerIds?: string[];
    recordingRemainingMs?: number;
    submissionRemainingMs?: number;
    submitted: boolean;
    reviewing?: boolean;
    reveal: RevealData | null;
    revealElapsedMs?: number;
    leaderboard: { round: number; results: LeaderRow[] } | null;
    skipReason: string;
  }) {
    clearLater();
    stopCountdown();
    stopClock();
    target = readTarget(data.target) ?? target;
    plays = data.plays ?? plays;
    gapMs = data.gapMs ?? gapMs;
    practice = !!data.practice;
    sittingOut = data.sittingOut ?? [];
    turnOrder = data.turnOrder ?? [];
    totalTurns = data.totalTurns ?? turnOrder.length;
    completedIds = data.completedPlayerIds ?? [];
    skippedIds = data.skippedPlayerIds ?? [];
    currentTurnPlayerId = data.currentPlayerId ?? "";
    currentTurnPlayerName = data.currentPlayerName ?? "";
    currentTurnIndex = data.turnIndex ?? 0;
    nextPlayerName = data.nextPlayerName ?? "";

    switch (data.stage) {
      case "skipped":
        onRoundSkipped({ reason: data.skipReason });
        break;
      case "target": {
        subPhase = "target";
        // Nobody records during the target window, so (re)playing is safe —
        // once, if there's room left for it.
        const leftMs = data.targetRemainingMs ?? 0;
        if (!targetPlayback && target && leftMs > target.durationMs + 300) playTarget(1);
        break;
      }
      case "prepare":
        subPhase = "prepare";
        break;
      case "countdown":
        subPhase = "countdown";
        startCountdown(3000);
        break;
      case "recording": {
        stopTarget();
        const recMs = data.recordingRemainingMs ?? 0;
        const subMs = data.submissionRemainingMs ?? 0;
        beginRecording(recMs, Math.max(0, subMs - recMs));
        if (data.submitted) { stopClock(); subPhase = "submitted"; }
        else if (data.reviewing || recMs <= 0) {
          turnEndTime = Date.now() + subMs;
          subPhase = "reviewing";
        }
        break;
      }
      case "turn_complete":
        subPhase = "turn_complete";
        break;
      case "scoring":
        subPhase = "scoring";
        break;
      case "reveal":
        if (data.reveal) showReveal(data.reveal, data.revealElapsedMs ?? 1);
        break;
      case "leaderboard":
        if (data.leaderboard) onLeaderboard(data.leaderboard);
        break;
    }
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  onMount(() => {
    soundOn = soundRepFxEnabled();
    removeAudioUnlock = installSoundRepFxAudioUnlock();
    unsubs = [
      room.onMessage("sound_target_play", onTargetPlay),
      room.onMessage("sound_turn_start", onTurnStart),
      room.onMessage("sound_recording_countdown", onRecordingCountdown),
      room.onMessage("sound_recording_active", onRecordingActive),
      room.onMessage("sound_level", onLevel),
      room.onMessage("sound_player_reviewing", onPlayerReviewing),
      room.onMessage("sound_player_retry", onPlayerRetry),
      room.onMessage("sound_player_submitted", onPlayerSubmitted),
      room.onMessage("sound_turn_complete", onTurnComplete),
      room.onMessage("sound_scoring", onScoring),
      room.onMessage("sound_result_reveal", (d: RevealData) => showReveal(d)),
      room.onMessage("sound_reveal_audio", onRevealAudio),
      room.onMessage("sound_round_leaderboard", onLeaderboard),
      room.onMessage("round_skipped", onRoundSkipped),
      room.onMessage("sound_round_sync", onRoundSync),
    ];
  });

  onDestroy(() => {
    clearLater();
    stopCountdown();
    stopClock();
    stopTarget();
    stopRevealMedia();
    dropPendingAudio();
    removeAudioUnlock?.();
    removeAudioUnlock = null;
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ──────────────────────────────────────────────────────

  $: roundLabel = getRoundProgressLabel(state);
  $: turnPlayer = state.players.get(currentTurnPlayerId);
  $: revealPlayer = reveal ? state.players.get(reveal.playerId) : undefined;
  $: rosterShown = turnOrder.slice(0, 12);
  $: rosterMore = Math.max(0, turnOrder.length - rosterShown.length);

  function scoreTone(score: number): string {
    return score >= 65 ? "text-green-400" : score >= 40 ? "text-yellow-400" : "text-red-400";
  }

  /** Mirrored bars for the live trace: newest on the right. */
  $: tracePeak = Math.max(...liveTrace);
</script>

<svelte:window bind:innerHeight={viewportH} on:pointerdown={unlockAudio} on:keydown={unlockAudio} />

<div
  class="sr-tv flex-1 min-h-0 w-full flex flex-col items-center justify-center gap-[2.4vh] px-[4vw] py-[3vh]"
  style="--game-accent: #8b5cf6; --game-accent-strong: #7c3aed;"
  data-testid="sound-replication-tv"
>
  <div class="flex items-center gap-[1vw]">
    <span class="eyebrow tv-eyebrow">Sound Replication · {roundLabel}</span>
    {#if target && subPhase !== "waiting" && !roundSkipped}
      <span class="chip chip-accent tv-chip" data-testid="sr-tv-target-chip"><Icon name="music" class="chip-icon" />{target.label}</span>
    {/if}
  </div>

  {#if roundSkipped}
    <div class="text-center flex flex-col items-center gap-[2vh]" data-testid="sr-tv-skipped">
      <IconTile name="mic" size="14vh" />
      <h1 class="tv-h1 text-yellow-400">Round skipped</h1>
      <p class="tv-body text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center flex flex-col items-center gap-[2vh]">
      <Icon name="mark-sound-replication" size="18vh" />
      <h1 class="display-title tv-title">Sound <span class="pop">Replication</span></h1>
      <p class="tv-body text-app-secondary">Listen. Copy. Match.</p>
    </div>

  {:else if subPhase === "target"}
    <div class="w-full max-w-[80vw] text-center flex flex-col items-center gap-[2.2vh]" data-testid="sr-tv-target">
      <h1 class="display-title tv-title">Listen <span class="pop">closely!</span></h1>
      {#if target}
        <p class="tv-sub text-app-primary font-bold">{target.label}{#if target.hint}<span class="text-app-muted font-normal"> · {target.hint}</span>{/if}</p>
        <SoundWave bars={target.waveform} progress={targetProgress} height="24vh" testid="sr-tv-target-wave" label="The target sound" />
      {/if}

      {#if audioBlocked}
        <div class="form-error justify-center tv-body" role="alert" data-testid="sound-tv-audio-blocked">
          <Icon name="speaker-off" size="1.3em" />
          The browser blocked the sound — click or press any key on this screen to play it.
        </div>
      {:else if audioUnavailable}
        <div class="form-error justify-center tv-body" role="alert" data-testid="sound-tv-audio-unavailable">
          <Icon name="speaker-off" size="1.3em" />
          This screen can't play the sound — players can tap "Hear it on my phone".
        </div>
      {:else}
        <div class="flex items-center gap-[1vw]">
          <span class="chip tv-chip" data-testid="sr-tv-play-count">
            <Icon name="speaker" class="chip-icon" />
            {targetPlaying ? `Playing ${targetPlayIndex + 1} of ${playsThisRun}` : `Plays ${plays} times`}
          </span>
          {#if sittingOut.length > 0}
            <span class="chip tv-chip" data-testid="sr-tv-sitting-out">{sittingOut.length} without a mic sit this one out</span>
          {/if}
        </div>
      {/if}

      <div class="flex flex-col items-center gap-[1vh]">
        <p class="eyebrow tv-eyebrow">Turn order</p>
        <div class="flex gap-[0.8vw] justify-center flex-wrap max-w-[80vw]">
          {#each rosterShown as t, i (t.id)}
            <span class="roster-pill animate-rise-in" style="animation-delay: {Math.min(i, 11) * 50}ms">
              <span class="text-app-faint font-bold tabular-nums">{i + 1}</span>
              <PlayerIcon player={state.players.get(t.id)} size={Math.round(vh * 3.6)} />
              <span class="truncate">{t.name}</span>
            </span>
          {/each}
          {#if rosterMore > 0}<span class="roster-pill text-app-muted">+{rosterMore} more</span>{/if}
        </div>
      </div>
    </div>

  {:else if subPhase === "prepare" || subPhase === "countdown"}
    <div class="w-full text-center flex flex-col items-center gap-[2.4vh]" data-testid="sr-tv-turn">
      <p class="eyebrow tv-eyebrow">Turn {currentTurnIndex + 1} of {totalTurns}</p>
      {#key currentTurnPlayerId}
        <div class="animate-pop-in"><PlayerIcon player={turnPlayer} size={Math.round(vh * 16)} /></div>
      {/key}
      <h1 class="tv-h1 text-app-primary">{currentTurnPlayerName}</h1>
      {#if subPhase === "countdown"}
        {#key countdownNumber}
          <p class="tv-count text-app-primary" aria-live="polite" data-testid="sr-tv-countdown">{countdownNumber}</p>
        {/key}
      {:else}
        <p class="tv-sub text-app-secondary">Get ready to make the {target?.label ?? "target"} sound…</p>
      {/if}
    </div>

  {:else if subPhase === "recording" || subPhase === "reviewing" || subPhase === "submitted"}
    <div class="w-full max-w-[80vw] text-center flex flex-col items-center gap-[2.2vh]" data-testid="sr-tv-recording">
      <div class="flex items-center gap-[1.2vw]">
        <PlayerIcon player={turnPlayer} size={Math.round(vh * 9)} />
        <h1 class="tv-h1 text-app-primary">{currentTurnPlayerName}</h1>
      </div>
      {#if subPhase === "recording"}
        <span class="rec-pill" data-testid="sr-tv-rec"><span class="rec-dot" aria-hidden="true"></span>REC · {Math.ceil(recordingTimeLeft)}s</span>
        <SoundWave
          bars={liveTrace}
          tone="live"
          fromBottom
          height="28vh"
          testid="sr-tv-live-level"
          label="{currentTurnPlayerName}'s microphone level"
        />
        <p class="tv-body text-app-muted">{tracePeak > 0.05 ? "Live from their phone's mic" : "Waiting for sound…"}</p>
      {:else if subPhase === "reviewing"}
        <SoundWave bars={liveTrace} tone="muted" fromBottom height="28vh" />
        <p class="tv-sub text-app-secondary" data-testid="sr-tv-reviewing">Listening back to the take…</p>
        <div class="w-[40vw] h-[1.2vh] bg-app-surface-dim rounded-full overflow-hidden">
          <div class="h-full w-full bg-game-accent rounded-full origin-left" style="transform: scaleX({reviewFraction})"></div>
        </div>
      {:else}
        <div class="animate-pop-in"><IconTile name="check" size="14vh" /></div>
        <p class="tv-sub text-green-400 font-bold" data-testid="sr-tv-submitted">Take submitted!</p>
        {#if nextPlayerName}<p class="tv-body text-app-muted">Up next: {nextPlayerName}</p>{/if}
      {/if}
    </div>

  {:else if subPhase === "turn_complete"}
    <div class="text-center flex flex-col items-center gap-[2vh]" data-testid="sr-tv-turn-complete">
      {#if lastTurnSkipped}
        <h1 class="tv-h1 text-app-secondary">{currentTurnPlayerName || "A player"} is offline — skipped</h1>
      {:else}
        <h1 class="tv-h1 text-app-primary">Turn over</h1>
      {/if}
      <p class="tv-body text-app-muted">{completedIds.length} of {totalTurns} done{nextPlayerName ? ` · up next: ${nextPlayerName}` : ""}</p>
    </div>

  {:else if subPhase === "scoring"}
    <div class="text-center flex flex-col items-center gap-[3vh]" data-testid="sr-tv-scoring">
      <h1 class="display-title tv-title">Comparing <span class="pop">takes…</span></h1>
      <div class="dots-loader tv-dots" aria-hidden="true"><span></span><span></span><span></span></div>
      <p class="tv-body text-app-muted">Matching each take's rise and fall against the {target?.label ?? "target"}</p>
    </div>

  {:else if subPhase === "reveal" && reveal}
    {#key revealKey}
      <div
        class="reveal-card w-full max-w-[76vw] text-center flex flex-col items-center gap-[1.6vh] animate-pop-in"
        class:best={reveal.isLast && reveal.similarityScore > 0}
        data-testid="sr-tv-reveal"
      >
        {#if reveal.isLast && reveal.similarityScore > 0 && verdictShown}
          <Confetti count={90} />
        {/if}
        <p class="eyebrow tv-eyebrow">{reveal.isLast ? "Best match!" : `Rank ${reveal.rank} of ${reveal.totalPlayers}`}</p>
        <div class="flex items-center gap-[1.2vw]">
          <PlayerIcon player={revealPlayer} size={Math.round(vh * 8)} />
          <h1 class="tv-h1 text-app-primary">{reveal.playerName}</h1>
          {#if revealAudioPlaying}
            <span class="chip tv-chip animate-pop-in" data-testid="sr-tv-take-playing"><Icon name="speaker" class="chip-icon" />Their take</span>
          {/if}
        </div>
        {#if (reveal.targetCurve?.length ?? 0) > 0}
          <SoundCompare
            target={reveal.targetCurve ?? []}
            take={reveal.takeCurve ?? []}
            showTake={revealShowTake}
            progress={revealProgress}
            height="26vh"
            testid="sr-tv-compare"
          />
          <div class="flex justify-center gap-[2vw] tv-small text-app-muted">
            <span class="flex items-center gap-[0.5vw]"><span class="key key-target"></span>{reveal.targetLabel ?? "Target"}</span>
            <span class="flex items-center gap-[0.5vw]"><span class="key key-take"></span>{reveal.playerName}</span>
          </div>
        {:else}
          <div class="no-take tv-body text-app-muted">{hintText(reveal.hint) || "No take this round."}</div>
        {/if}
        <div class="flex items-baseline justify-center gap-[2vw]">
          <p class="tv-score tabular-nums {scoreTone(reveal.similarityScore)}" data-testid="sr-tv-score">{Math.round($shownScore)}%</p>
          {#if verdictShown}
            <div class="text-left animate-pop-in">
              <p class="tv-sub font-black text-app-primary">{verdictFor(reveal.similarityScore)}</p>
              <p class="tv-body text-app-secondary">+{reveal.points} points{practice ? " (practice)" : ""}</p>
            </div>
          {/if}
        </div>
        {#if verdictShown && (reveal.targetCurve?.length ?? 0) > 0 && hintText(reveal.hint)}
          <p class="tv-body text-app-muted animate-pop-in">{hintText(reveal.hint)}</p>
        {/if}
      </div>
    {/key}

  {:else if subPhase === "leaderboard"}
    <div class="w-full max-w-[64vw] flex flex-col gap-[1.4vh]" data-testid="sr-tv-leaderboard">
      <h1 class="display-title tv-title text-center">Round <span class="pop">results</span></h1>
      <ol class="flex flex-col gap-[1vh]">
        {#each shownRows as entry, i (entry.playerId)}
          <li
            class="lb-row animate-rise-in"
            class:lb-top={i === 0}
            style="animation-delay: {(shownRows.length - 1 - i) * 90}ms"
            data-testid="sr-tv-leaderboard-row"
          >
            <span class="lb-rank {i === 0 ? 'text-yellow-400' : 'text-app-faint'}">{entry.rank}</span>
            <PlayerIcon player={state.players.get(entry.playerId)} size={Math.round(vh * 5)} />
            <span class="flex-1 truncate font-bold text-app-primary">{entry.playerName}</span>
            <span class="lb-bar" aria-hidden="true"><span class="lb-fill" style="transform: scaleX({entry.similarityScore / 100})"></span></span>
            <span class="w-[7vw] text-right font-black tabular-nums {scoreTone(entry.similarityScore)}">{entry.similarityScore}%</span>
            <span class="w-[8vw] text-right font-bold tabular-nums text-app-primary">+{entry.points}</span>
          </li>
        {/each}
      </ol>
      {#if moreRows > 0}
        <p class="tv-body text-center text-app-muted" data-testid="sr-tv-leaderboard-more">+{moreRows} more</p>
      {/if}
    </div>
  {/if}
  <TvSoundToggle {soundOn} testid="sr-tv-sound" on:click={toggleSound} />
</div>

<style>
  .sr-tv { position: relative; overflow: hidden; }
  .tv-eyebrow { font-size: clamp(0.8rem, 2vh, 1.2rem); }
  .tv-chip { font-size: clamp(0.85rem, 2.1vh, 1.3rem); padding: 0.6vh 1.1vw; }
  .tv-title { font-size: clamp(2.5rem, 9vh, 6rem); line-height: 1; }
  .tv-h1 { font-size: clamp(1.75rem, 6vh, 4rem); font-weight: 900; line-height: 1.05; }
  .tv-sub { font-size: clamp(1.1rem, 3.4vh, 2.2rem); }
  .tv-body { font-size: clamp(0.95rem, 2.6vh, 1.6rem); }
  .tv-small { font-size: clamp(0.8rem, 2vh, 1.2rem); }
  .tv-score {
    font-family: var(--font-display);
    font-size: clamp(3rem, 14vh, 9rem);
    line-height: 1;
  }
  .tv-count {
    font-family: var(--font-display);
    font-size: clamp(4rem, 26vh, 16rem);
    line-height: 1;
    animation: count-pop 520ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  .tv-dots { transform: scale(1.8); }

  .roster-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.6vw;
    max-width: 18vw;
    padding: 0.6vh 1vw;
    border-radius: 999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-weight: 700;
    font-size: clamp(0.85rem, 2.2vh, 1.3rem);
    color: var(--text-primary);
  }

  .rec-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.6vw;
    padding: 0.8vh 1.4vw;
    border-radius: 999px;
    background: #dc2626;
    color: #fff;
    font-weight: 800;
    letter-spacing: 0.08em;
    font-size: clamp(0.9rem, 2.6vh, 1.5rem);
  }
  .rec-dot {
    width: 1.4vh;
    height: 1.4vh;
    border-radius: 999px;
    background: #fff;
    animation: blink 1s ease-in-out infinite;
  }

  .reveal-card {
    position: relative;
    padding: 2vh 2vw;
    border-radius: 1.5rem;
    border: 3px solid transparent;
  }
  .reveal-card.best {
    border-color: var(--pop-yellow);
    background: color-mix(in srgb, var(--pop-yellow) 8%, transparent);
    box-shadow: 0 0 40px -10px var(--pop-yellow);
  }
  .no-take {
    width: 100%;
    height: 26vh;
    display: grid;
    place-items: center;
    border-radius: 1rem;
    background: var(--bg-surface-alt);
    border: 1px dashed var(--border-default);
  }
  .key {
    display: inline-block;
    width: 1.6vh;
    height: 1.6vh;
    border-radius: 3px;
  }
  .key-target {
    background: color-mix(in srgb, var(--game-accent) 30%, transparent);
    border: 2px solid var(--game-accent);
  }
  .key-take { background: var(--pop-pink); }

  .lb-row {
    display: flex;
    align-items: center;
    gap: 1.2vw;
    padding: 1.1vh 1.6vw;
    border-radius: 1rem;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    font-size: clamp(1rem, 3vh, 1.9rem);
  }
  .lb-top {
    border-color: var(--pop-yellow);
    box-shadow: 0 0 24px -10px var(--pop-yellow);
  }
  .lb-rank {
    width: 3vw;
    text-align: center;
    font-family: var(--font-display);
    font-size: 1.3em;
  }
  .lb-bar {
    width: 12vw;
    height: 1.4vh;
    border-radius: 999px;
    overflow: hidden;
    background: var(--bg-surface-dim);
  }
  .lb-fill {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: 999px;
    background: var(--game-accent);
    transform-origin: left;
  }

  @keyframes count-pop {
    0% { opacity: 0; transform: scale(1.6); }
    60% { opacity: 1; transform: scale(0.94); }
    100% { opacity: 1; transform: scale(1); }
  }
  @keyframes blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.3; }
  }
  @media (prefers-reduced-motion: reduce) {
    .tv-count { animation: fade-in 200ms ease both; }
    .rec-dot { animation: none; }
    @keyframes fade-in { from { opacity: 0; } }
  }
</style>
