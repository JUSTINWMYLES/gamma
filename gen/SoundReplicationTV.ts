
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
  import type { RoomState } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/shared/types";
  import { getRoundProgressLabel } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/shared/types";
  import { isIconName } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/lib/icons";
  import Icon from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/components/Icon.svelte";
  import IconTile from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/components/IconTile.svelte";
  import PlayerIcon from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/components/PlayerIcon.svelte";
  import Confetti from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/components/Confetti.svelte";
  import SoundWave from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/shared/SoundReplicationWave.svelte";
  import SoundCompare from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/shared/SoundReplicationCompare.svelte";
  import {
    base64ToBlob,
    hintText,
    isPlayableTargetFile,
    playClip,
    verdictFor,
  } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/shared/soundReplicationAudio";
  import type { ClipPlayback } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/shared/soundReplicationAudio";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  const reducedMotion =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;

  /** Drawn by the `speaker-off` icon once it exists in lib/icons.ts (NEEDS). */
  const SPEAKER_OFF: string = "speaker-off";
  $: speakerOffIcon = isIconName(SPEAKER_OFF) ? SPEAKER_OFF : null;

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

  function onLeaderboard(data: { round: number; results: LeaderRow[] }) {
    stopRevealMedia();
    dropPendingAudio();
    subPhase = "leaderboard";
    leaderboard = data.results ?? [];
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
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ──────────────────────────────────────────────────────

  $: roundLabel = getRoundProgressLabel(state);
  $: turnPlayer = state.players.get(currentTurnPlayerId);
  $: revealPlayer = reveal ? state.players.get(reveal.playerId) : undefined;
  $: rosterShown = turnOrder.slice(0, 12);
  $: rosterMore = Math.max(0, turnOrder.length - rosterShown.length);

  function rosterState(id: string): "done" | "skipped" | "now" | "waiting" {
    if (skippedIds.includes(id)) return "skipped";
    if (completedIds.includes(id)) return "done";
    if (id === currentTurnPlayerId && subPhase !== "target") return "now";
    return "waiting";
  }

  function scoreTone(score: number): string {
    return score >= 65 ? "text-green-400" : score >= 40 ? "text-yellow-400" : "text-red-400";
  }

  /** Mirrored bars for the live trace: newest on the right. */
  $: tracePeak = Math.max(...liveTrace);

export {};
