<script lang="ts">
  /**
   * Phone game component for "Sound Replication" (registry-06).
   *
   * Each round has a target sound (clap, shout, whoosh, whip crack). The TV
   * plays it a few times — or this phone does, when there is no TV — then
   * players take turns: get ready → 3-2-1-GO → record (live level meter) →
   * listen back → Submit, or Retry once.
   *
   * While recording, the phone measures the take's loudness envelope with a
   * Web Audio analyser (`shared/soundReplicationAudio.ts`) and sends it with
   * the audio. The server scores the envelope; the audio is only for playback
   * (here in review, and on the TV during the reveal). Live levels are relayed
   * so the TV and the other phones show the real meter.
   *
   * Server messages listened:
   *   sound_target_play, sound_turn_start, sound_prepare, sound_countdown,
   *   sound_recording_countdown, sound_record_start, sound_recording_active,
   *   sound_level, sound_player_reviewing, sound_player_retry,
   *   sound_player_submitted, sound_submit_confirmed, sound_submit_rejected,
   *   sound_turn_complete, sound_scoring, sound_result_reveal,
   *   sound_round_leaderboard, sound_round_sync (mid-round snapshot after a
   *   refresh), round_skipped
   * Sends (game_input): submit_recording {envelope, brightness, durationSecs,
   *   audioBase64?, mimeType?}, retry_recording, recording_stopped, level {v}
   *
   * After a background or a call (lib/mediaResume.ts): a mic track the phone
   * ended is dropped and re-acquired for the next take (straight away when
   * it's our turn next), asking for a tap when the phone wants one; the
   * shared AudioContext is resumed.
   */
  import { onMount, onDestroy } from "svelte";
  import { tweened } from "svelte/motion";
  import { cubicOut } from "svelte/easing";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import { releaseMicStream } from "../../lib/permissions";
  import {
    ensureMicStream,
    resumeAudioContext,
    watchMediaResume,
    type MediaResumeReport,
    type MediaResumeWatcher,
    type MicStreamStatus,
  } from "../../lib/mediaResume";
  import { createMediaRecorder, pickRecorderMimeType } from "../../lib/recorder";
  import { errorHaptic, impactHaptic, selectionHaptic, successHaptic, warningHaptic } from "../../lib/haptics";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import SoundWave from "../shared/SoundReplicationWave.svelte";
  import SoundCompare from "../shared/SoundReplicationCompare.svelte";
  import {
    ENVELOPE_HZ,
    closeAudioContext,
    decodeEnvelope,
    displayCurve,
    getAudioContext,
    installAudioUnlock,
    isPlayableTargetFile,
    levelStep,
    meterLevel,
    playClip,
    startEnvelopeCapture,
    takeQuality,
    unlockAudio,
    verdictFor,
    hintText,
  } from "../shared/soundReplicationAudio";
  import type { ClipPlayback, EnvelopeCapture } from "../shared/soundReplicationAudio";

  export let room: Room;
  export let me: PlayerState | undefined;
  export let state: RoomState | undefined = undefined;

  $: micGranted = me?.micPermission === "granted";
  $: roomState = state ?? (room?.state as RoomState | undefined);
  $: tvConnected = !!roomState?.viewScreenConnected;
  $: roundLabel = roomState ? getRoundProgressLabel(roomState) : "";

  /** C9: per-handler unsubscribe fns so onDestroy deregisters every handler. */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];
  let removeUnlock: () => void = () => {};

  const reducedMotion =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;

  // ── Timers (all cleared on destroy) ─────────────────────────────

  let timers: ReturnType<typeof setTimeout>[] = [];
  function later(fn: () => void, ms: number) {
    const t = setTimeout(() => {
      timers = timers.filter((x) => x !== t);
      fn();
    }, Math.max(0, ms));
    timers.push(t);
    return t;
  }
  function clearLater() {
    for (const t of timers) clearTimeout(t);
    timers = [];
  }

  // ── Sub-phase ────────────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "listening"
    | "watching_others"
    | "preparing"
    | "countdown"
    | "recording"
    | "mic_error"
    | "review"
    | "turn_timeout"
    | "submitted"
    | "scoring"
    | "results"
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

  let targetPlayback: ClipPlayback | null = null;
  let targetPlaying = false;
  let targetProgress = -1;
  let targetPlayIndex = 0;
  /** "blocked" = autoplay refused (tap to play); "unavailable" = can't play here. */
  let targetAudioIssue: "" | "blocked" | "unavailable" = "";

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

  /** Play the target here: `times` plays (the full set when there's no TV). */
  function playTargetLocally(times = 1, leadInMs = 0) {
    stopTargetLocally();
    if (!target) return;
    unlockAudio();
    targetAudioIssue = "";
    targetPlayIndex = 0;
    targetProgress = 0;
    targetPlayback = playClip(target.file, {
      plays: times,
      gapMs,
      leadInMs,
      onProgress: (p, i) => { targetProgress = p; targetPlayIndex = i; },
      onPlayingChange: (playing) => { targetPlaying = playing; },
      onBlocked: () => { targetAudioIssue = "blocked"; targetProgress = -1; },
      onUnavailable: () => { targetAudioIssue = "unavailable"; targetProgress = -1; },
      onDone: () => { targetPlaying = false; },
    });
  }

  function stopTargetLocally() {
    targetPlayback?.stop();
    targetPlayback = null;
    targetPlaying = false;
    targetProgress = -1;
  }

  // ── Turns ────────────────────────────────────────────────────────

  let turnOrder: { id: string; name: string }[] = [];
  let currentTurnPlayerId = "";
  let currentTurnPlayerName = "";
  let currentTurnIndex = 0;
  let totalTurns = 0;
  let nextPlayerId = "";
  let nextPlayerName = "";
  let completedIds: string[] = [];
  /** What the current recorder is doing (shown on the other phones). */
  let othersStage: "prepare" | "countdown" | "recording" | "reviewing" | "submitted" | "done" = "prepare";
  /** Live level trace of the current recorder (relayed, 0–1). */
  let liveTrace: number[] = Array(28).fill(0);

  $: myTurnIndex = turnOrder.findIndex((t) => t.id === me?.id);
  $: myTurnDone = !!me?.id && completedIds.includes(me.id);
  $: turnPlayer = roomState?.players?.get(currentTurnPlayerId);

  function ordinal(n: number): string {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
  }

  // ── Countdown ────────────────────────────────────────────────────

  let countdownNumber = 3;
  let countdownTimer: ReturnType<typeof setInterval> | null = null;

  function startCountdown(durationMs: number, isMine: boolean) {
    stopCountdown();
    const endsAt = Date.now() + durationMs;
    const update = () => {
      const left = Math.max(1, Math.ceil((endsAt - Date.now()) / 1000));
      if (left !== countdownNumber && isMine) selectionHaptic();
      countdownNumber = left;
      if (Date.now() >= endsAt) stopCountdown();
    };
    countdownNumber = Math.max(1, Math.ceil(durationMs / 1000));
    countdownTimer = setInterval(update, 100);
  }

  function stopCountdown() {
    if (countdownTimer) clearInterval(countdownTimer);
    countdownTimer = null;
  }

  // ── Recording ────────────────────────────────────────────────────

  let maxRetries = 1;
  let retriesUsed = 0;

  /** When the server's recording window closes (local clock). */
  let recordingEndTime = 0;
  let recordingWindowMs = 0;
  let recordingProgress = 0;
  let recordingSecsLeft = 0;
  /** The REAL submission deadline (recording + review) — 2.7. */
  let turnEndTime = 0;
  let turnTimeLeft = 0;
  let reviewWindowMs = 10_000;
  let tickTimer: ReturnType<typeof setInterval> | null = null;

  let isRecording = false;
  let processingTake = false;
  let recordingSubmitted = false;
  let showGo = false;
  let micError = "";
  /** Bumped on every start so callbacks from an older take are ignored. */
  let recordSession = 0;

  let mediaStream: MediaStream | null = null;
  let mediaRecorder: MediaRecorder | null = null;
  let recorderMime = "";
  let chunks: Blob[] = [];
  let capture: EnvelopeCapture | null = null;
  let captured: { envelope: number[]; brightness: number[]; durationSecs: number; coverage: number } | null = null;
  let stopTimer: ReturnType<typeof setTimeout> | null = null;

  // Meter
  let meter = 0;
  let meterTrace: number[] = Array(28).fill(0);
  let meterRaf = 0;
  let lastTraceAt = 0;
  let lastLevelSentAt = 0;
  let loudestSoFar = 0;
  let recordStartedLocal = 0;
  let tooQuiet = false;

  // The take
  let takeEnvelope: number[] = [];
  /** Brightness per envelope frame (sent only when it lines up with the envelope). */
  let takeBrightness: number[] = [];
  let takeUrl = "";
  let takeMime = "";
  let audioBase64 = "";
  let takePlayback: ClipPlayback | null = null;
  let takeProgress = -1;
  $: takeCurve = displayCurve(takeEnvelope, 40);
  $: quality = takeQuality(takeEnvelope);

  /** Server rejected the last submission (reason shown on the review screen). */
  let submitError = "";
  /** Retry sent; waiting for the fresh `sound_record_start`. */
  let retryPending = false;

  /** The phone took the mic back (background, a call) and wants a tap to reopen it. */
  let micNeedsTap = false;
  let media: MediaResumeWatcher | null = null;

  /**
   * A live mic stream in `mediaStream`: ours if still live, the shared cached
   * one (no second prompt mid-game), or a new one, cached so later turns
   * reuse it (C23). `fromGesture`: the player tapped for it.
   */
  async function requestMic(fromGesture = false): Promise<MicStreamStatus> {
    if (!micGranted && !fromGesture) return "denied";
    const got = await ensureMicStream({ current: mediaStream, cache: true, fromGesture });
    if (got.status === "ok" && got.stream) {
      if (mediaStream && mediaStream !== got.stream) media?.unwatchStream(mediaStream);
      mediaStream = got.stream;
      media?.watchStream(mediaStream);
      micNeedsTap = false;
    } else if (got.status === "needs-gesture") {
      micNeedsTap = true;
    }
    return got.status;
  }

  function resetTake() {
    stopTakePlayback();
    if (takeUrl) URL.revokeObjectURL(takeUrl);
    takeUrl = "";
    takeMime = "";
    takeEnvelope = [];
    takeBrightness = [];
    audioBase64 = "";
    captured = null;
    chunks = [];
    submitError = "";
    processingTake = false;
  }

  async function startRecording() {
    const session = ++recordSession;
    resetTake();
    micError = "";
    tooQuiet = false;
    loudestSoFar = 0;
    meter = 0;
    meterTrace = Array(28).fill(0);

    // A refreshed phone keeps no stream, and a background can end the one we
    // had: check it each take (reused when still live, no prompt).
    const status = await requestMic();
    if (session !== recordSession) return;
    if (status !== "ok" || !mediaStream) {
      micError = status === "needs-gesture" ? "" : "Couldn't open the microphone.";
      subPhase = "mic_error";
      if (status === "needs-gesture") warningHaptic();
      else errorHaptic();
      return;
    }
    const stream: MediaStream = mediaStream;
    media?.watchContext(getAudioContext());

    capture = await startEnvelopeCapture(stream);
    if (session !== recordSession) {
      capture?.stop();
      capture = null;
      return;
    }

    // The audio is for playback only; a phone without MediaRecorder still plays.
    recorderMime = pickRecorderMimeType() ?? "";
    chunks = [];
    mediaRecorder = null;
    if (typeof MediaRecorder !== "undefined") {
      try {
        const recorder = createMediaRecorder(stream);
        recorder.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data); };
        recorder.onstop = () => onRecorderStopped(session, recorder);
        recorder.start(100);
        mediaRecorder = recorder;
      } catch {
        mediaRecorder = null;
      }
    }

    isRecording = true;
    recordStartedLocal = performance.now();
    impactHaptic("medium");
    startMeterLoop();
    if (stopTimer) clearTimeout(stopTimer);
    stopTimer = setTimeout(() => stopRecording(), Math.max(300, recordingEndTime - Date.now()));
  }

  function stopRecording() {
    if (!isRecording) return;
    isRecording = false;
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
    stopMeterLoop();
    captured = capture?.stop() ?? null;
    capture = null;
    processingTake = true;
    if (subPhase === "recording") subPhase = "review";
    room.send("game_input", { action: "recording_stopped" });
    const session = recordSession;
    if (mediaRecorder && mediaRecorder.state === "recording") {
      try { mediaRecorder.stop(); } catch { void finalizeTake(session, null); }
    } else {
      void finalizeTake(session, null);
    }
  }

  function onRecorderStopped(session: number, recorder: MediaRecorder) {
    const type = recorder.mimeType || recorderMime;
    const blob = chunks.length > 0 ? new Blob(chunks, type ? { type } : undefined) : null;
    void finalizeTake(session, blob);
  }

  async function finalizeTake(session: number, blob: Blob | null) {
    if (session !== recordSession) return;
    let envelope = captured?.envelope ?? [];
    let brightness = captured?.brightness ?? [];
    // The analyser never ran (context kept suspended): measure the clip.
    if ((!captured || captured.coverage < 0.5) && blob) {
      const decoded = await decodeEnvelope(blob);
      if (session !== recordSession) return;
      if (decoded && decoded.envelope.length >= envelope.length * 0.5) {
        envelope = decoded.envelope;
        brightness = decoded.brightness;
      }
    }
    let b64 = "";
    if (blob) {
      try { b64 = await blobToBase64(blob); } catch { b64 = ""; }
      if (session !== recordSession) return;
    }
    takeEnvelope = envelope;
    takeBrightness = brightness.length === envelope.length ? brightness : [];
    audioBase64 = b64.length >= 344 ? b64 : "";
    takeMime = blob?.type || recorderMime;
    if (blob && audioBase64) takeUrl = URL.createObjectURL(blob);
    processingTake = false;
    if (envelope.length < 8) submitError = "We couldn't measure that take — try again.";
  }

  function stopRecordingEarly() {
    stopRecording();
  }

  function startMeterLoop() {
    stopMeterLoop();
    const loop = () => {
      if (!isRecording || !capture) return;
      const rms = capture.rms();
      const lvl = meterLevel(rms);
      meter = Math.max(lvl, meter * 0.86);
      loudestSoFar = Math.max(loudestSoFar, rms);
      const now = performance.now();
      if (now - lastTraceAt >= 80) {
        lastTraceAt = now;
        meterTrace = [...meterTrace.slice(1), meter];
      }
      if (now - lastLevelSentAt >= 125) {
        lastLevelSentAt = now;
        room.send("game_input", { action: "level", v: levelStep(rms) });
      }
      tooQuiet = now - recordStartedLocal > 1600 && loudestSoFar < 0.02;
      recordingSecsLeft = Math.max(0, Math.ceil((recordingEndTime - Date.now()) / 1000));
      recordingProgress = recordingWindowMs > 0
        ? Math.min(1, 1 - (recordingEndTime - Date.now()) / recordingWindowMs)
        : 0;
      meterRaf = requestAnimationFrame(loop);
    };
    meterRaf = requestAnimationFrame(loop);
  }

  function stopMeterLoop() {
    if (meterRaf) cancelAnimationFrame(meterRaf);
    meterRaf = 0;
    meter = 0;
  }

  function stopEverythingRecording() {
    recordSession++;
    isRecording = false;
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
    stopMeterLoop();
    capture?.stop();
    capture = null;
    if (mediaRecorder && mediaRecorder.state === "recording") {
      try { mediaRecorder.stop(); } catch { /* already stopped */ }
    }
    mediaRecorder = null;
  }

  /** From the mic-error screen: a real tap, so the browser may prompt again. */
  async function retryMic() {
    unlockAudio();
    micError = "";
    if ((await requestMic(true)) !== "ok") {
      micError = "No mic access — check browser permissions.";
      errorHaptic();
      return;
    }
    continueTurnWithMic();
  }

  /** The mic is back mid-turn: record in what's left of the window. */
  function continueTurnWithMic() {
    if (subPhase !== "mic_error") return;
    if (recordingEndTime - Date.now() < 1_000) {
      micError = "Not enough time left in this turn.";
      return;
    }
    subPhase = "recording";
    void startRecording();
  }

  /** "Tap to turn the mic back on" before our take starts. */
  async function wakeMic() {
    unlockAudio();
    if ((await requestMic(true)) !== "ok") errorHaptic();
  }

  /** Back from the background / an interruption (lib/mediaResume.ts). */
  function onMediaResume(r: MediaResumeReport) {
    if (mediaStream && r.endedStreams.includes(mediaStream)) {
      // The phone ended the track: drop it; the next take opens a new one.
      media?.unwatchStream(mediaStream);
      mediaStream = null;
      if (isRecording) stopRecording(); // keep what was caught; Retry is on the review screen
    }
    if (r.resumed && micGranted && !mediaStream) {
      if (subPhase === "preparing" || subPhase === "countdown") {
        void requestMic(); // our take is next: be ready for GO, or ask for the tap now
      } else if (subPhase === "mic_error" && micNeedsTap) {
        void requestMic().then((status) => {
          if (status === "ok") continueTurnWithMic();
        });
      }
    }
    if (r.resumed || r.stalledContexts.length > 0) void resumeAudioContext(getAudioContext());
  }

  function playMyTake() {
    if (!takeUrl) return;
    stopTakePlayback();
    unlockAudio();
    takeProgress = 0;
    takePlayback = playClip(takeUrl, {
      onProgress: (p) => { takeProgress = p; },
      onDone: () => { takeProgress = -1; },
      onBlocked: () => { takeProgress = -1; },
      onUnavailable: () => { takeProgress = -1; submitError = "This phone can't play the take back."; },
    });
  }

  function stopTakePlayback() {
    takePlayback?.stop();
    takePlayback = null;
    takeProgress = -1;
  }

  function blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === "string" ? reader.result : "";
        resolve(result.split(",")[1] ?? "");
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  // ── Actions ──────────────────────────────────────────────────────

  function submitRecording() {
    if (takeEnvelope.length < 8 || recordingSubmitted) return;
    stopTakePlayback();
    recordingSubmitted = true;
    submitError = "";
    const payload: Record<string, unknown> = {
      action: "submit_recording",
      envelope: takeEnvelope,
      durationSecs: takeEnvelope.length / ENVELOPE_HZ,
    };
    // What kind of sound it was (spectral brightness); scored with the shape.
    if (takeBrightness.length === takeEnvelope.length) payload.brightness = takeBrightness;
    if (audioBase64) {
      payload.audioBase64 = audioBase64;
      payload.mimeType = takeMime;
    }
    room.send("game_input", payload);
  }

  function retryRecording() {
    if (retriesUsed >= maxRetries || recordingSubmitted) return;
    resetTake();
    retryPending = true;
    room.send("game_input", { action: "retry_recording" });
  }

  // ── Turn timers ──────────────────────────────────────────────────

  function startTurnTicker() {
    stopTurnTicker();
    tickTimer = setInterval(() => {
      turnTimeLeft = Math.max(0, (turnEndTime - Date.now()) / 1000);
      if (turnTimeLeft <= 0 && !recordingSubmitted && (subPhase === "review" || subPhase === "recording" || subPhase === "mic_error")) {
        stopTurnTicker();
        stopEverythingRecording();
        stopTakePlayback();
        subPhase = "turn_timeout";
        warningHaptic();
      }
    }, 100);
  }

  function stopTurnTicker() {
    if (tickTimer) clearInterval(tickTimer);
    tickTimer = null;
  }

  // ── Results ──────────────────────────────────────────────────────

  interface RevealData {
    playerId: string;
    playerName: string;
    similarityScore: number;
    points: number;
    rank: number;
    totalPlayers: number;
    revealIndex: number;
    isLast: boolean;
    revealMs?: number;
    countUpAtMs?: number;
    targetLabel?: string;
    targetCurve?: number[];
    takeCurve?: number[];
    hint?: string;
  }

  let reveal: RevealData | null = null;
  let revealKey = 0;
  let verdictShown = false;
  const shownScore = tweened(0, { duration: reducedMotion ? 0 : 900, easing: cubicOut });

  interface LeaderRow { playerId: string; playerName: string; similarityScore: number; points: number; rank: number }
  let leaderboard: LeaderRow[] = [];

  let roundSkipped = false;
  let skipReason = "";

  function scoreTone(score: number): string {
    return score >= 65 ? "text-green-400" : score >= 40 ? "text-yellow-400" : "text-red-400";
  }

  // ── Message handlers ─────────────────────────────────────────────

  interface TargetPlayData {
    round: number;
    practice?: boolean;
    target?: unknown;
    plays?: number;
    gapMs?: number;
    leadInMs?: number;
    durationMs: number;
    turnOrder: { id: string; name: string }[];
    sittingOut?: { id: string; name: string }[];
  }

  function onTargetPlay(data: TargetPlayData) {
    subPhase = "listening";
    roundSkipped = false;
    target = readTarget(data.target);
    plays = typeof data.plays === "number" ? data.plays : 3;
    gapMs = typeof data.gapMs === "number" ? data.gapMs : 750;
    practice = !!data.practice;
    turnOrder = data.turnOrder ?? [];
    totalTurns = turnOrder.length;
    completedIds = [];
    // G06-4: no TV to play it — the phone is the speaker.
    if (!tvConnected) playTargetLocally(plays, data.leadInMs ?? 0);
  }

  interface TurnStartData {
    playerId: string;
    playerName: string;
    turnIndex: number;
    totalTurns: number;
    nextPlayerId?: string;
    nextPlayerName?: string;
  }

  function onTurnStart(data: TurnStartData) {
    stopTargetLocally();
    currentTurnPlayerId = data.playerId;
    currentTurnPlayerName = data.playerName;
    currentTurnIndex = data.turnIndex;
    totalTurns = data.totalTurns;
    nextPlayerId = data.nextPlayerId ?? "";
    nextPlayerName = data.nextPlayerName ?? "";
    othersStage = "prepare";
    liveTrace = Array(28).fill(0);
    if (data.playerId !== me?.id) subPhase = "watching_others";
    // Mine: `sound_prepare` follows.
  }

  function onPrepare() {
    stopTargetLocally();
    resetTake();
    subPhase = "preparing";
    recordingSubmitted = false;
    retriesUsed = 0;
    impactHaptic("light");
    // Pre-warm the mic before the countdown finishes so recording never stalls or prompts mid-take.
    if (micGranted && !mediaStream) void requestMic();
  }

  function onCountdown(data: { durationMs?: number }) {
    // Never let a replay bleed into the take.
    stopTargetLocally();
    subPhase = "countdown";
    startCountdown(data?.durationMs ?? 3000, true);
    if (micGranted && !mediaStream) void requestMic();
  }

  function onRecordingCountdown(data: { playerId: string; durationMs?: number }) {
    if (data.playerId === me?.id) return;
    othersStage = "countdown";
    startCountdown(data.durationMs ?? 3000, false);
  }

  function onRecordStart(data: {
    durationMs: number;
    maxRetries: number;
    retriesUsed?: number;
    reviewDurationMs?: number;
    endsAt?: number;
    remainingMs?: number;
  }) {
    stopTargetLocally();
    stopCountdown();
    stopEverythingRecording();
    subPhase = "recording";
    submitError = "";
    retryPending = false;
    recordingSubmitted = false;
    maxRetries = data.maxRetries;
    if (data.retriesUsed !== undefined) retriesUsed = data.retriesUsed;
    reviewWindowMs = data.reviewDurationMs ?? 10_000;

    recordingWindowMs = data.durationMs;
    recordingEndTime = Date.now() + data.durationMs;
    recordingProgress = 0;
    recordingSecsLeft = Math.ceil(data.durationMs / 1000);

    // 2.7: the real turn deadline (recording + review) drives the review
    // countdown and the "didn't submit in time" timeout. `remainingMs` is
    // clock-skew-proof; `endsAt` is the server's epoch deadline.
    turnEndTime = typeof data.remainingMs === "number"
      ? Date.now() + data.remainingMs
      : data.endsAt ?? (Date.now() + data.durationMs + reviewWindowMs);
    turnTimeLeft = Math.max(0, (turnEndTime - Date.now()) / 1000);
    startTurnTicker();

    showGo = true;
    later(() => { showGo = false; }, 750);
    void startRecording();
  }

  function onRecordingActive(data: { playerId: string }) {
    stopCountdown();
    if (data.playerId !== me?.id) {
      othersStage = "recording";
      liveTrace = Array(28).fill(0);
    }
  }

  function onLevel(data: { playerId: string; v: number }) {
    if (data.playerId !== currentTurnPlayerId || data.playerId === me?.id) return;
    liveTrace = [...liveTrace.slice(1), Math.min(1, Math.max(0, data.v / 15))];
  }

  function onPlayerReviewing(data: { playerId: string }) {
    if (data.playerId === currentTurnPlayerId) othersStage = "reviewing";
  }

  function onPlayerRetry(data: { playerId: string }) {
    if (data.playerId !== me?.id) {
      othersStage = "recording";
      liveTrace = Array(28).fill(0);
    }
    // Mine: the fresh `sound_record_start` carries retriesUsed.
  }

  function onPlayerSubmitted(data: { playerId: string }) {
    if (data.playerId === currentTurnPlayerId) othersStage = "submitted";
  }

  function onSubmitConfirmed() {
    subPhase = "submitted";
    submitError = "";
    stopTurnTicker();
    successHaptic();
  }

  /** GX-11: the server refused the take — re-enable Submit/Retry and say why. */
  function onSubmitRejected(data: { reason?: string }) {
    recordingSubmitted = false;
    submitError = typeof data?.reason === "string" && data.reason ? data.reason : "Submission rejected";
    errorHaptic();
  }

  /**
   * The server finished a turn (submitted, timed out, or skipped). The
   * submitter keeps "Submitted!" until the next turn starts (P4).
   */
  function onTurnComplete(data: {
    playerId: string;
    submitted?: boolean;
    skipped?: boolean;
    nextPlayerId?: string;
    nextPlayerName?: string;
  }) {
    if (!completedIds.includes(data.playerId)) completedIds = [...completedIds, data.playerId];
    nextPlayerId = data.nextPlayerId ?? "";
    nextPlayerName = data.nextPlayerName ?? "";
    stopCountdown();
    if (data.playerId === me?.id) {
      stopTurnTicker();
      stopEverythingRecording();
      stopTakePlayback();
      if (subPhase !== "submitted") {
        subPhase = "turn_timeout";
        warningHaptic();
      }
    } else {
      othersStage = data.skipped ? "done" : data.submitted ? "submitted" : "done";
      if (subPhase !== "submitted" && subPhase !== "turn_timeout") subPhase = "watching_others";
    }
  }

  function onScoring() {
    stopEverythingRecording();
    stopTurnTicker();
    subPhase = "scoring";
  }

  function onResultReveal(data: RevealData, elapsedMs = 0) {
    subPhase = "results";
    reveal = data;
    revealKey++;
    verdictShown = false;
    shownScore.set(0, { duration: 0 });
    const countUpAt = Math.max(0, (data.countUpAtMs ?? 1400) - elapsedMs);
    const key = revealKey;
    later(() => {
      if (key !== revealKey) return;
      shownScore.set(data.similarityScore);
      later(() => {
        if (key !== revealKey) return;
        verdictShown = true;
        if (data.playerId === me?.id) {
          if (data.isLast && data.similarityScore > 0) successHaptic();
          else impactHaptic("light");
        }
      }, reducedMotion ? 0 : 950);
    }, countUpAt);
  }

  function onLeaderboard(data: { round: number; results: LeaderRow[] }) {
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
   * M21 / GX-02: idempotent snapshot sent after a refresh. The current
   * recorder additionally receives `sound_record_start` right after this to
   * resume their recording/review window.
   */
  function onRoundSync(data: {
    stage: SyncStage;
    practice?: boolean;
    target?: unknown;
    plays?: number;
    gapMs?: number;
    sittingOut?: { id: string; name: string }[];
    turnOrder: { id: string; name: string }[];
    currentPlayerId: string;
    currentPlayerName: string;
    turnIndex: number;
    totalTurns: number;
    nextPlayerId?: string;
    nextPlayerName?: string;
    completedPlayerIds?: string[];
    submitted: boolean;
    reviewing?: boolean;
    retriesUsed: number;
    maxRetries: number;
    reveal: RevealData | null;
    revealElapsedMs?: number;
    leaderboard: { round: number; results: LeaderRow[] } | null;
    skipReason: string;
  }) {
    target = readTarget(data.target) ?? target;
    plays = data.plays ?? plays;
    gapMs = data.gapMs ?? gapMs;
    practice = !!data.practice;
    turnOrder = data.turnOrder ?? [];
    totalTurns = data.totalTurns ?? turnOrder.length;
    currentTurnPlayerId = data.currentPlayerId ?? "";
    currentTurnPlayerName = data.currentPlayerName ?? "";
    currentTurnIndex = data.turnIndex ?? 0;
    nextPlayerId = data.nextPlayerId ?? "";
    nextPlayerName = data.nextPlayerName ?? "";
    completedIds = data.completedPlayerIds ?? [];
    const isMe = !!me?.id && data.currentPlayerId === me.id;
    if (isMe) {
      retriesUsed = data.retriesUsed ?? 0;
      maxRetries = data.maxRetries ?? maxRetries;
    }

    switch (data.stage) {
      case "skipped":
        onRoundSkipped({ reason: data.skipReason });
        break;
      case "target":
        subPhase = "listening";
        break;
      case "prepare":
        othersStage = "prepare";
        subPhase = isMe ? "preparing" : "watching_others";
        if (isMe && micGranted && !mediaStream) void requestMic();
        break;
      case "countdown":
        othersStage = "countdown";
        subPhase = isMe ? "countdown" : "watching_others";
        if (isMe && micGranted && !mediaStream) void requestMic();
        break;
      case "recording":
        othersStage = data.submitted ? "submitted" : data.reviewing ? "reviewing" : "recording";
        if (!isMe) subPhase = "watching_others";
        else if (data.submitted) subPhase = "submitted";
        // else: sound_record_start follows and resumes the window.
        break;
      case "turn_complete":
        othersStage = "done";
        subPhase = "watching_others";
        break;
      case "scoring":
        subPhase = "scoring";
        break;
      case "reveal":
        if (data.reveal) onResultReveal(data.reveal, data.revealElapsedMs ?? 0);
        break;
      case "leaderboard":
        if (data.leaderboard) onLeaderboard(data.leaderboard);
        break;
    }
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  onMount(() => {
    removeUnlock = installAudioUnlock();
    media = watchMediaResume({ onResume: onMediaResume });
    unsubs = [
      room.onMessage("sound_target_play", onTargetPlay),
      room.onMessage("sound_turn_start", onTurnStart),
      room.onMessage("sound_prepare", onPrepare),
      room.onMessage("sound_countdown", onCountdown),
      room.onMessage("sound_recording_countdown", onRecordingCountdown),
      room.onMessage("sound_record_start", onRecordStart),
      room.onMessage("sound_recording_active", onRecordingActive),
      room.onMessage("sound_level", onLevel),
      room.onMessage("sound_player_reviewing", onPlayerReviewing),
      room.onMessage("sound_player_retry", onPlayerRetry),
      room.onMessage("sound_player_submitted", onPlayerSubmitted),
      room.onMessage("sound_submit_confirmed", onSubmitConfirmed),
      room.onMessage("sound_submit_rejected", onSubmitRejected),
      room.onMessage("sound_turn_complete", onTurnComplete),
      room.onMessage("sound_scoring", onScoring),
      room.onMessage("sound_result_reveal", (d: RevealData) => onResultReveal(d)),
      room.onMessage("sound_round_leaderboard", onLeaderboard),
      room.onMessage("round_skipped", onRoundSkipped),
      room.onMessage("sound_round_sync", onRoundSync),
    ];

    // M21 (theme #1): a refresh mid-turn missed the one-shot broadcasts; ask
    // the server for a snapshot (handlers above are already registered).
    requestRoundState(room);
  });

  onDestroy(() => {
    clearLater();
    stopCountdown();
    stopTurnTicker();
    stopTargetLocally();
    stopTakePlayback();
    stopEverythingRecording();
    if (takeUrl) URL.revokeObjectURL(takeUrl);
    removeUnlock();
    media?.stop();
    media = null;
    // C9: deregister every room.onMessage handler.
    for (const unsub of unsubs) unsub();
    unsubs = [];

    // P7: the mic stream is cached across rounds (no re-prompt mid-game) but
    // must not stay open after the game: release it unless another round of
    // this game follows (between rounds the phase is round_end/countdown).
    const s = room?.state as RoomState | undefined;
    const betweenRounds = s?.phase === "round_end" || s?.phase === "countdown";
    const lastRound = !!s && !s.isPracticeRound && s.currentRound >= s.gameConfig.roundCount;
    mediaStream = null;
    if (!betweenRounds || lastRound) {
      releaseMicStream();
      closeAudioContext();
    }
  });

  $: watchingCountdown = subPhase === "watching_others" && othersStage === "countdown";
  $: deadlineFraction = reviewWindowMs > 0 ? Math.min(1, turnTimeLeft / (reviewWindowMs / 1000)) : 0;
  $: revealPlayer = reveal ? roomState?.players?.get(reveal.playerId) : undefined;
  $: revealIsMe = !!reveal && reveal.playerId === me?.id;
  $: firstTurn = turnOrder[0] ?? null;
  $: myLeaderRow = leaderboard.find((e) => e.playerId === me?.id) ?? null;
</script>

<div class="sr-root flex-1 flex flex-col items-center justify-center gap-5 p-5" style="--game-accent: #8b5cf6; --game-accent-strong: #7c3aed;" data-testid="sound-replication">

  {#if subPhase !== "waiting" && !roundSkipped}
    <div class="flex flex-wrap items-center justify-center gap-2">
      <span class="chip">{roundLabel}</span>
      {#if target}
        <span class="chip chip-accent" data-testid="sr-target-chip"><Icon name="music" class="chip-icon" />{target.label}</span>
      {/if}
    </div>
  {/if}

  {#if roundSkipped}
    <div class="text-center space-y-3" data-testid="sr-round-skipped">
      <IconTile name="mic" size="4rem" />
      <h2 class="text-xl font-black text-yellow-400">Round skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
      <p class="text-sm text-app-muted">Enable your mic in the lobby next time.</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-3">
      <h2 class="display-title">Sound <span class="pop">Replication</span></h2>
      <p class="text-app-muted">Listen, then copy the sound.</p>
    </div>

  {:else if subPhase === "listening"}
    <div class="w-full max-w-sm text-center space-y-4" data-testid="sr-listening">
      <p class="eyebrow">Listen carefully</p>
      {#if target}
        <h2 class="display-title">{target.label}</h2>
        {#if target.hint}<p class="text-app-secondary">{target.hint}</p>{/if}
        <SoundWave bars={target.waveform} progress={targetProgress} height="4.5rem" testid="sr-target-wave" label="The target sound" />
      {/if}
      <p class="text-sm text-app-muted" aria-live="polite">
        {#if targetPlaying}
          Playing on your phone · {targetPlayIndex + 1}/{plays}
        {:else if tvConnected}
          Playing on the TV
        {:else}
          Plays {plays} times
        {/if}
      </p>

      <!-- G06-4: replay on this phone (nobody is recording yet) -->
      <button
        type="button"
        class="btn {targetAudioIssue === 'blocked' ? 'btn-primary' : 'btn-secondary'}"
        on:click={() => playTargetLocally(1)}
        disabled={targetPlaying || !target}
        data-testid="sound-play-target"
      >
        <Icon name="speaker" mono />
        {targetPlaying ? "Playing..." : targetAudioIssue === "blocked" ? "Tap to listen" : "Hear on phone"}
      </button>
      {#if targetAudioIssue === "unavailable"}
        <p class="text-xs text-app-muted">Can't play audio here{tvConnected ? " — listen to the TV" : ""}.</p>
      {/if}

      {#if tvConnected}
        {#if firstTurn}
          <p class="text-sm font-semibold text-app-secondary">
            Up now: <span class="text-app-primary">{firstTurn.id === me?.id ? "You" : firstTurn.name}</span>
          </p>
        {/if}
      {:else}
        <div>
          <p class="eyebrow mb-2">Turn order</p>
          <div class="flex gap-2 justify-center flex-wrap">
            {#each turnOrder as t, i}
              <span class="chip {t.id === me?.id ? 'chip-accent' : ''}">{i + 1}. {t.id === me?.id ? "You" : t.name}</span>
            {/each}
          </div>
        </div>
      {/if}

      {#if micGranted}
        <span class="chip chip-success"><Icon name="mic" class="chip-icon" />Mic ready{myTurnIndex >= 0 ? ` · you go ${ordinal(myTurnIndex + 1)}` : ""}</span>
      {:else}
        <p class="text-xs font-semibold text-red-300 bg-red-950/60 border border-red-700 rounded-xl px-3 py-2">
          Mic off — sitting out this round.
        </p>
      {/if}
    </div>

  {:else if subPhase === "watching_others"}
    <div class="w-full max-w-sm text-center space-y-4" data-testid="sr-watching">
      <p class="eyebrow">Turn {currentTurnIndex + 1} of {totalTurns}</p>
      <div class="flex flex-col items-center gap-2">
        {#key currentTurnPlayerId}
          <div class="animate-pop-in"><PlayerIcon player={turnPlayer} size={64} /></div>
        {/key}
        <h2 class="text-2xl font-black text-app-primary">{currentTurnPlayerName}</h2>
      </div>
      {#if watchingCountdown}
        {#key countdownNumber}
          <p class="sr-count text-app-primary" aria-live="polite">{countdownNumber}</p>
        {/key}
      {:else if othersStage === "recording"}
        <p class="text-app-secondary font-semibold flex items-center justify-center gap-2">
          <span class="rec-dot" aria-hidden="true"></span> Recording…
        </p>
        <SoundWave bars={liveTrace} tone="live" fromBottom height="3.5rem" testid="sr-live-trace" />
      {:else if othersStage === "reviewing"}
        <p class="text-app-secondary">Listening back…</p>
      {:else if othersStage === "submitted"}
        <p class="text-green-400 font-semibold">Submitted!</p>
      {:else if othersStage === "done"}
        <p class="text-app-muted">Turn over</p>
      {:else}
        <p class="text-app-secondary">Getting ready…</p>
      {/if}

      {#if micGranted && myTurnIndex >= 0 && !myTurnDone}
        {#if nextPlayerId === me?.id}
          <p class="chip chip-accent mx-auto animate-pop-in" data-testid="sr-up-next-you">You're up next!</p>
        {:else}
          <p class="text-sm text-app-muted">You go {ordinal(myTurnIndex + 1)}{nextPlayerName ? ` · next: ${nextPlayerName}` : ""}</p>
        {/if}
      {:else if nextPlayerName}
        <p class="text-sm text-app-muted">Up next: {nextPlayerName}</p>
      {/if}

      {#if !micGranted}
        <p class="text-xs font-semibold text-red-300 bg-red-950/60 border border-red-700 rounded-xl px-3 py-2">
          Mic off — spectating.
        </p>
      {/if}
    </div>

  {:else if subPhase === "preparing"}
    <div class="w-full max-w-sm text-center space-y-4" data-testid="sr-preparing">
      <div class="animate-pop-in inline-block"><IconTile name="mic" size="5rem" /></div>
      <h2 class="display-title">Your <span class="pop">turn!</span></h2>
      <p class="text-app-secondary">Copy: <strong class="text-app-primary">{target?.label ?? "target"}</strong></p>
      {#if target}
        <SoundWave bars={target.waveform} progress={targetProgress} height="3.5rem" />
      {/if}
      <!-- One last listen before the countdown (stops before recording starts). -->
      <button
        type="button"
        class="btn btn-secondary"
        on:click={() => playTargetLocally(1)}
        disabled={targetPlaying || !target}
        data-testid="sr-hear-again"
      ><Icon name="speaker" mono /> {targetPlaying ? "Playing..." : "Hear it again"}</button>
      {#if micNeedsTap}
        <button type="button" class="btn btn-warning btn-block" on:click={wakeMic} data-testid="sr-mic-rearm">
          <Icon name="mic" mono /> Tap to turn the mic back on
        </button>
      {/if}
    </div>

  {:else if subPhase === "countdown"}
    <div class="text-center space-y-2" data-testid="sr-countdown">
      <p class="eyebrow">Get ready</p>
      {#key countdownNumber}
        <p class="sr-count text-app-primary" aria-live="assertive">{countdownNumber}</p>
      {/key}
      <p class="text-app-muted">Make the sound on GO</p>
      {#if micNeedsTap}
        <button type="button" class="btn btn-warning btn-block" on:click={wakeMic} data-testid="sr-mic-rearm">
          <Icon name="mic" mono /> Tap to turn the mic back on
        </button>
      {/if}
    </div>

  {:else if subPhase === "recording"}
    <div class="relative w-full max-w-sm text-center space-y-4" data-testid="sr-recording">
      {#if showGo}
        <div class="sr-go" aria-live="assertive">GO!</div>
      {/if}
      <div class="flex items-center justify-center gap-2">
        <span class="rec-pill"><span class="rec-dot" aria-hidden="true"></span>REC</span>
        <span class="font-mono text-app-muted">{recordingSecsLeft}s</span>
      </div>

      <!-- Live level: a ring that swells with the mic, over the mic tile -->
      <div class="meter mx-auto" data-testid="sr-meter">
        <span class="meter-ring" style="transform: scale({1 + meter * 0.55}); opacity: {0.25 + meter * 0.6}"></span>
        <span class="meter-ring meter-ring-2" style="transform: scale({1 + meter * 0.95}); opacity: {meter * 0.45}"></span>
        <span class="meter-core"><IconTile name="mic" size="4.5rem" /></span>
      </div>
      <SoundWave bars={meterTrace} tone="live" fromBottom height="3.5rem" testid="sr-my-trace" label="Your microphone level" />

      {#if tooQuiet}
        <p class="chip chip-accent mx-auto animate-shake" role="status">Louder! Get closer to the mic</p>
      {/if}

      <!-- Window progress -->
      <div class="w-full h-2 bg-app-surface-dim rounded-full overflow-hidden">
        <div class="h-full w-full bg-red-500 rounded-full origin-left" style="transform: scaleX({recordingProgress})"></div>
      </div>

      {#if isRecording}
        <button type="button" class="btn btn-primary btn-lg btn-block" on:click={stopRecordingEarly} data-testid="sr-done">
          <Icon name="check" mono /> Done
        </button>
      {:else}
        <p class="text-app-muted flex items-center justify-center gap-2"><span class="spinner" aria-hidden="true"></span> Starting mic…</p>
      {/if}
    </div>

  {:else if subPhase === "mic_error"}
    <div class="w-full max-w-sm text-center space-y-4" data-testid="sr-mic-error">
      <IconTile name="mic" size="4rem" />
      {#if micNeedsTap && !micError}
        <h2 class="text-xl font-black text-app-primary">Mic went to sleep</h2>
        <p class="text-app-muted text-sm">Tap below to reconnect it.</p>
        <button type="button" class="btn btn-primary btn-lg btn-block" on:click={retryMic} data-testid="sr-mic-retry">
          <Icon name="mic" mono /> Turn mic back on
        </button>
      {:else}
        <h2 class="text-xl font-black text-red-400">Couldn't open the mic</h2>
        <p class="text-app-muted text-sm">{micError || "Allow mic access and retry."}</p>
        <button type="button" class="btn btn-primary btn-lg btn-block" on:click={retryMic} data-testid="sr-mic-retry">
          <Icon name="refresh" mono /> Try mic again
        </button>
      {/if}
      <p class="text-xs text-app-faint">{Math.ceil(turnTimeLeft)}s left</p>
    </div>

  {:else if subPhase === "review"}
    <div class="w-full max-w-sm text-center space-y-4" data-testid="sr-review">
      {#if processingTake || retryPending}
        <p class="text-app-muted flex items-center justify-center gap-2"><span class="spinner" aria-hidden="true"></span> {retryPending ? "Starting again..." : "Measuring your take..."}</p>
      {:else}
        <h2 class="text-2xl font-black text-app-primary animate-pop-in">Got it!</h2>
        <SoundWave bars={takeCurve} progress={takeProgress} tone="live" height="4rem" testid="sr-take-wave" label="Your take" />
        {#if quality === "silent"}
          <p class="form-error justify-center" role="alert">Too quiet — retry louder.</p>
        {:else if quality === "flat"}
          <p class="form-error justify-center" role="alert">Steady noise — make the sound, then stop.</p>
        {:else if quality === "quiet"}
          <p class="text-sm text-yellow-400">A bit quiet — move closer.</p>
        {/if}

        <button
          type="button"
          class="btn btn-secondary"
          on:click={playMyTake}
          disabled={!takeUrl || takeProgress >= 0}
          data-testid="sr-play-take"
        ><Icon name="speaker" mono /> {takeProgress >= 0 ? "Playing..." : "Play my take"}</button>
      {/if}

      <!-- 2.7: live countdown to the real submission deadline -->
      <div class="space-y-1">
        <div class="w-full h-2 bg-app-surface-dim rounded-full overflow-hidden">
          <div class="h-full w-full rounded-full origin-left {turnTimeLeft < 3 ? 'bg-red-500' : 'bg-game-accent'}" style="transform: scaleX({deadlineFraction})"></div>
        </div>
        <p class="text-xs {turnTimeLeft < 3 ? 'text-red-400 font-bold' : 'text-app-faint'}">{Math.ceil(turnTimeLeft)}s to submit</p>
      </div>

      {#if submitError}
        <p class="form-error justify-center animate-shake" role="alert">{submitError}</p>
      {/if}

      <div class="flex gap-3 justify-center">
        <button
          type="button"
          class="btn btn-success btn-lg flex-1"
          on:click={submitRecording}
          disabled={recordingSubmitted || processingTake || retryPending || takeEnvelope.length < 8}
          data-testid="sr-submit"
        ><Icon name="check" mono /> Submit</button>

        {#if retriesUsed < maxRetries}
          <button
            type="button"
            class="btn btn-warning btn-lg flex-1"
            on:click={retryRecording}
            disabled={recordingSubmitted || processingTake || retryPending}
            data-testid="sr-retry"
          ><Icon name="refresh" mono /> Retry</button>
        {/if}
      </div>
    </div>

  {:else if subPhase === "turn_timeout"}
    <div class="w-full max-w-sm text-center space-y-4" data-testid="sr-timeout">
      <IconTile name="timer" size="4rem" />
      <h2 class="text-2xl font-black text-red-400">Time's up!</h2>
      <p class="text-app-muted">Missed the deadline.</p>
      {#if nextPlayerName}<p class="text-sm text-app-faint">Up next: {nextPlayerName}</p>{/if}
    </div>

  {:else if subPhase === "submitted"}
    <div class="text-center space-y-4" data-testid="sr-submitted">
      <div class="animate-pop-in inline-block"><IconTile name="check" size="5rem" /></div>
      <h2 class="display-title">Submitted!</h2>
      <p class="text-app-muted">
        {nextPlayerName ? `Up next: ${nextPlayerName}` : "Results up next."}
      </p>
    </div>

  {:else if subPhase === "scoring"}
    <div class="text-center space-y-4" data-testid="sr-scoring">
      <h2 class="text-xl font-bold text-game-accent">Comparing takes...</h2>
      <div class="dots-loader mx-auto" aria-hidden="true"><span></span><span></span><span></span></div>
    </div>

  {:else if subPhase === "results" && reveal}
    {#key revealKey}
      <div class="w-full max-w-sm text-center space-y-3 animate-pop-in" data-testid="sr-result">
        {#if revealIsMe && reveal.isLast && reveal.similarityScore > 0 && verdictShown}
          <Confetti count={50} />
        {/if}

        {#if tvConnected}
          <p class="eyebrow inline-flex items-center justify-center gap-1.5"><Icon name="tv" /> Eyes on the TV</p>
          {#if revealIsMe}
            <h2 class="display-title"><span class="pop">Your take is up!</span></h2>
            <div class="panel p-4 space-y-1">
              <p class="text-5xl font-black tabular-nums {scoreTone(reveal.similarityScore)}" data-testid="sr-result-score">{Math.round($shownScore)}%</p>
              {#if verdictShown}
                <p class="text-sm font-bold text-app-secondary">
                  Rank #{reveal.rank} · +{reveal.points} pts{practice ? " (practice)" : ""}
                </p>
              {/if}
            </div>
          {:else}
            <div class="panel p-5 space-y-2">
              <IconTile name="tv" size="3.5rem" />
              <p class="text-xl font-black text-app-primary truncate">{reveal.playerName}'s take</p>
              <p class="text-xs text-app-muted">Rank {reveal.rank} of {reveal.totalPlayers}</p>
            </div>
          {/if}
        {:else}
          <p class="eyebrow">{reveal.isLast ? "Best match!" : `Rank ${reveal.rank} of ${reveal.totalPlayers}`}</p>
          <div class="flex items-center justify-center gap-3">
            <PlayerIcon player={revealPlayer} size={44} />
            <h2 class="text-2xl font-black text-app-primary truncate">{reveal.playerName}</h2>
            {#if revealIsMe}<span class="chip chip-accent">You</span>{/if}
          </div>
          {#if (reveal.targetCurve?.length ?? 0) > 0}
            <SoundCompare target={reveal.targetCurve ?? []} take={reveal.takeCurve ?? []} height="5.5rem" testid="sr-result-compare" />
            <div class="flex justify-center gap-4 text-xs text-app-muted">
              <span class="flex items-center gap-1"><span class="key key-target"></span>{reveal.targetLabel ?? "Target"}</span>
              <span class="flex items-center gap-1"><span class="key key-take"></span>{revealIsMe ? "You" : reveal.playerName}</span>
            </div>
          {/if}
          <div class="panel p-4 space-y-1">
            <p class="text-5xl font-black tabular-nums {scoreTone(reveal.similarityScore)}" data-testid="sr-result-score">{Math.round($shownScore)}%</p>
            {#if verdictShown}
              <p class="text-lg font-bold text-app-primary animate-pop-in">{verdictFor(reveal.similarityScore)}</p>
              {#if hintText(reveal.hint)}<p class="text-sm text-app-muted">{hintText(reveal.hint)}</p>{/if}
              <p class="text-sm text-app-secondary">+{reveal.points} points{practice ? " (practice)" : ""}</p>
            {/if}
          </div>
        {/if}
      </div>
    {/key}

  {:else if subPhase === "leaderboard"}
    <div class="w-full max-w-sm space-y-3" data-testid="sr-leaderboard">
      {#if tvConnected}
        <div class="panel p-5 text-center space-y-2 animate-pop-in">
          <p class="eyebrow">Your round</p>
          {#if myLeaderRow}
            <p class="text-5xl font-black tabular-nums {scoreTone(myLeaderRow.similarityScore)}">{myLeaderRow.similarityScore}%</p>
            <p class="text-base font-bold text-app-primary">Rank #{myLeaderRow.rank} of {leaderboard.length}</p>
            <p class="text-sm font-semibold text-app-secondary">+{myLeaderRow.points} pts{practice ? " (practice)" : ""}</p>
          {:else}
            <p class="text-sm text-app-muted">You sat this round out.</p>
          {/if}
        </div>
        <p class="eyebrow text-center inline-flex items-center justify-center gap-1.5 w-full"><Icon name="tv" /> Full board on the TV</p>
      {:else}
        <h2 class="text-xl font-black text-center text-game-accent">Round results</h2>
        <ol class="space-y-2">
          {#each leaderboard as entry, i (entry.playerId)}
            <li
              class="flex items-center gap-3 bg-app-surface-alt rounded-xl px-4 py-2 animate-rise-in {entry.playerId === me?.id ? 'ring-2 ring-game-accent' : ''}"
              style="animation-delay: {Math.min(i, 8) * 60}ms"
            >
              <span class="w-6 text-center font-mono text-app-faint">{entry.rank}</span>
              <PlayerIcon player={roomState?.players?.get(entry.playerId)} size={28} />
              <span class="flex-1 font-semibold text-app-primary truncate">{entry.playerName}</span>
              <span class="text-sm font-bold {scoreTone(entry.similarityScore)}">{entry.similarityScore}%</span>
              <span class="text-xs text-app-muted w-12 text-right">+{entry.points}</span>
            </li>
          {/each}
        </ol>
      {/if}
    </div>
  {/if}
</div>

<style>
  .sr-count {
    font-family: var(--font-display);
    font-size: 7rem;
    line-height: 1;
    animation: count-pop 520ms cubic-bezier(0.2, 0.9, 0.3, 1.3) both;
  }
  .sr-go {
    position: absolute;
    inset: -1rem 0 auto;
    z-index: 2;
    font-family: var(--font-display);
    font-size: 6rem;
    line-height: 1;
    color: var(--pop-lime);
    text-shadow: 0 6px 30px color-mix(in srgb, var(--pop-lime) 50%, transparent);
    pointer-events: none;
    animation: go-burst 750ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .rec-pill {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.25rem 0.7rem;
    border-radius: 999px;
    background: #dc2626;
    color: #fff;
    font-weight: 800;
    font-size: 0.8rem;
    letter-spacing: 0.08em;
  }
  .rec-dot {
    display: inline-block;
    width: 0.6rem;
    height: 0.6rem;
    border-radius: 999px;
    background: #ef4444;
    animation: blink 1s ease-in-out infinite;
  }
  .rec-pill .rec-dot { background: #fff; }
  .meter {
    position: relative;
    width: 9rem;
    height: 9rem;
    display: grid;
    place-items: center;
  }
  .meter-ring {
    position: absolute;
    inset: 1.25rem;
    border-radius: 999px;
    background: radial-gradient(circle, color-mix(in srgb, var(--pop-pink) 55%, transparent), transparent 70%);
    border: 3px solid var(--pop-pink);
    transition: transform 70ms linear, opacity 70ms linear;
  }
  .meter-ring-2 {
    border-color: var(--game-accent);
    background: none;
  }
  .meter-core { position: relative; }
  .key {
    display: inline-block;
    width: 0.7rem;
    height: 0.7rem;
    border-radius: 3px;
  }
  .key-target {
    background: color-mix(in srgb, var(--game-accent) 30%, transparent);
    border: 2px solid var(--game-accent);
  }
  .key-take { background: var(--pop-pink); }
  @keyframes count-pop {
    0% { opacity: 0; transform: scale(1.6); }
    60% { opacity: 1; transform: scale(0.94); }
    100% { opacity: 1; transform: scale(1); }
  }
  @keyframes go-burst {
    0% { opacity: 0; transform: scale(0.5); }
    35% { opacity: 1; transform: scale(1.15); }
    75% { opacity: 1; transform: scale(1); }
    100% { opacity: 0; transform: scale(1.05); }
  }
  @keyframes blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.25; }
  }
  @media (prefers-reduced-motion: reduce) {
    .sr-count, .sr-go { animation: fade-in 200ms ease both; }
    .rec-dot { animation: none; }
    .meter-ring { display: none; }
    @keyframes fade-in { from { opacity: 0; } }
  }
</style>
