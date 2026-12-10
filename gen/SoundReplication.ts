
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
   */
  import { onMount, onDestroy } from "svelte";
  import { tweened } from "svelte/motion";
  import { cubicOut } from "svelte/easing";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/shared/types";
  import { getRoundProgressLabel } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/shared/types";
  import { requestRoundState } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/roundStateSync";
  import { getCachedMicStream, cacheMicStream, releaseMicStream } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/lib/permissions";
  import { createMediaRecorder, pickRecorderMimeType } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/lib/recorder";
  import { errorHaptic, impactHaptic, selectionHaptic, successHaptic, warningHaptic } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/lib/haptics";
  import Icon from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/components/Icon.svelte";
  import IconTile from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/components/IconTile.svelte";
  import PlayerIcon from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/components/PlayerIcon.svelte";
  import Confetti from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/components/Confetti.svelte";
  import SoundWave from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/shared/SoundReplicationWave.svelte";
  import SoundCompare from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/shared/SoundReplicationCompare.svelte";
  import {
    ENVELOPE_HZ,
    closeAudioContext,
    decodeEnvelope,
    displayCurve,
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
  } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/shared/soundReplicationAudio";
  import type { ClipPlayback, EnvelopeCapture } from "/Users/monica/GitHub/JUSTINWMYLES/gamma/client/app/src/games/shared/soundReplicationAudio";

  export let room: Room;
  export let me: PlayerState | undefined;
  export let state: RoomState | undefined = undefined;

  $: micGranted = me?.micPermission === "granted";
  $: roomState = state ?? (room?.state as RoomState | undefined);
  $: hasTV = !!roomState?.viewScreenConnected;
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
  let sittingOut: { id: string; name: string }[] = [];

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

  async function requestMic(): Promise<boolean> {
    if (!micGranted) return false;
    if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) return false;
    try {
      // Prefer the cached stream from the lobby consent flow to avoid a
      // second permission prompt mid-game.
      const cached = getCachedMicStream();
      mediaStream = cached ?? await navigator.mediaDevices.getUserMedia({ audio: true });
      // C23: cache a fresh stream so later turns reuse it.
      if (!cached && mediaStream) cacheMicStream(mediaStream);
      return true;
    } catch {
      return false;
    }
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

    // A refreshed phone keeps no stream: re-check the cached one each turn.
    mediaStream = getCachedMicStream() ?? mediaStream;
    if (!mediaStream || !mediaStream.getAudioTracks().some((t) => t.readyState === "live")) {
      mediaStream = null;
      const ok = await requestMic();
      if (session !== recordSession) return;
      if (!ok || !mediaStream) {
        micError = "Couldn't open the microphone.";
        subPhase = "mic_error";
        errorHaptic();
        return;
      }
    }
    const stream: MediaStream = mediaStream;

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
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      cacheMicStream(stream);
      mediaStream = stream;
    } catch {
      micError = "Still no microphone. Check the browser's mic permission for this site.";
      errorHaptic();
      return;
    }
    if (recordingEndTime - Date.now() < 1_000) {
      micError = "Not enough time left in this turn.";
      return;
    }
    subPhase = "recording";
    void startRecording();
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
    sittingOut = Array.isArray(data.sittingOut) ? data.sittingOut : [];
    turnOrder = data.turnOrder ?? [];
    totalTurns = turnOrder.length;
    completedIds = [];
    // G06-4: no TV to play it — the phone is the speaker.
    if (!hasTV) playTargetLocally(plays, data.leadInMs ?? 0);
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
  }

  function onCountdown(data: { durationMs?: number }) {
    // Never let a replay bleed into the take.
    stopTargetLocally();
    subPhase = "countdown";
    startCountdown(data?.durationMs ?? 3000, true);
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
    sittingOut = data.sittingOut ?? [];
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
        break;
      case "countdown":
        othersStage = "countdown";
        subPhase = isMe ? "countdown" : "watching_others";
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

export {};
