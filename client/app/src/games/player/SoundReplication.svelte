<script lang="ts">
  /**
   * Phone game component for "Sound Replication" (registry-06).
   *
   * Turn-based audio mimicry game. Players hear a target sound on the TV
   * and take turns recording their best imitation.
   *
   * Server messages listened:
   *   sound_target_play, sound_turn_start, sound_prepare,
   *   sound_countdown, sound_record_start,
   *   sound_submit_confirmed, sound_submit_rejected, sound_turn_complete,
   *   sound_scoring, sound_result_reveal, sound_round_leaderboard,
   *   sound_round_sync (mid-round snapshot after a refresh), round_skipped
   *
   * G06-4: when no TV is connected the phone plays the target sound itself,
   * and players can replay it on their own phone while nobody is recording.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { requestRoundState } from "../roundStateSync";
  import { getCachedMicStream, cacheMicStream } from "../../lib/permissions";
  import { createMediaRecorder, pickRecorderMimeType } from "../../lib/recorder";

  export let room: Room;
  export let me: PlayerState | undefined;
  export let state: RoomState | undefined = undefined;

  type PermissionAwarePlayer = PlayerState & {
    micPermission?: string;
  };

  $: permissionPlayer = me as PermissionAwarePlayer | undefined;
  $: micGranted = permissionPlayer?.micPermission === "granted";

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 11). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase ────────────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "listening"
    | "waiting_turn"
    | "preparing"
    | "countdown"
    | "recording"
    | "review"
    | "turn_timeout"
    | "submitted"
    | "watching_others"
    | "scoring"
    | "results"
    | "leaderboard";

  let subPhase: SubPhase = "waiting";

  // ── Target sound ─────────────────────────────────────────────────

  let turnOrder: { id: string; name: string }[] = [];
  let currentTurnPlayerName = "";
  let currentTurnIndex = 0;
  let totalTurns = 0;

  // ── Recording ────────────────────────────────────────────────────

  let recordingTimeLeft = 0;
  let recordingEndTime = 0;
  let recordingTimer: ReturnType<typeof setInterval> | null = null;
  let recordingProgress = 0;

  let maxRetries = 1;
  let retriesUsed = 0;

  // ── Turn deadline (recording + review) ────────────────────────────
  // 2.7: the server sends the REAL submission deadline (`endsAt`); the phone
  // counts it down through the review phase so a late Submit isn't silently
  // truncated, and shows an explicit "didn't submit in time" state.
  let turnEndTime = 0;
  let turnTimeLeft = 0;
  let turnTimer: ReturnType<typeof setInterval> | null = null;

  let isRecording = false;
  let recordingDone = false;
  let audioBase64 = "";
  let recordingSubmitted = false;
  let recordingStartedAt = 0;
  // M17: capture the duration when the recorder STOPS, so the similarity score
  // isn't punished for time spent hesitating on the review screen.
  let recordedDurationSecs = 0;

  let mediaRecorder: MediaRecorder | null = null;
  let audioChunks: Blob[] = [];
  let mediaStream: MediaStream | null = null;

  // ── Results ──────────────────────────────────────────────────────

  let revealPlayerName = "";
  let revealScore = 0;
  let revealPoints = 0;
  let revealRank = 0;
  let revealTotal = 0;
  let revealTargetProfile: number[] = [];
  let revealRecordingProfile: number[] = [];
  let revealAlignmentOffset = 0;

  let leaderboard: { playerId: string; playerName: string; similarityScore: number; points: number; rank: number }[] = [];

  let roundSkipped = false;
  let skipReason = "";

  /** Server rejected the last submission (reason shown on the review screen). */
  let submitError = "";

  // ── Target sound on the phone (G06-4) ───────────────────────────
  // The TV is the shared speaker; without one the phones play the target.

  $: hasTV = !!(state ?? (room?.state as RoomState | undefined))?.viewScreenConnected;

  let targetAudio: HTMLAudioElement | null = null;
  let targetPlaying = false;
  /** "blocked" = autoplay refused (tap to play); "unavailable" = can't play here. */
  let targetAudioIssue: "" | "blocked" | "unavailable" = "";

  function playTargetLocally() {
    stopTargetLocally();
    const audio = new Audio("/whoosh.flac");
    targetAudio = audio;
    targetPlaying = true;
    audio.onended = () => {
      if (targetAudio === audio) targetPlaying = false;
    };
    audio.play().then(
      () => { targetAudioIssue = ""; },
      (err: unknown) => {
        if (targetAudio !== audio) return;
        targetPlaying = false;
        targetAudioIssue = (err as { name?: string })?.name === "NotAllowedError" ? "blocked" : "unavailable";
      },
    );
  }

  function stopTargetLocally() {
    if (!targetAudio) return;
    targetAudio.onended = null;
    targetAudio.pause();
    targetAudio.src = "";
    targetAudio = null;
    targetPlaying = false;
  }

  // ── Mic helpers ──────────────────────────────────────────────────

  async function requestMic(): Promise<boolean> {
    if (!micGranted) {
      return false;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      return false;
    }
    if (!window.isSecureContext) {
      return false;
    }
    try {
      // Prefer the cached stream from the lobby consent flow to avoid
      // triggering a second browser permission prompt mid-game.
      const cached = getCachedMicStream();
      mediaStream = cached ?? await navigator.mediaDevices.getUserMedia({ audio: true });
      // C23: cache any fresh stream so later recording turns reuse it instead
      // of re-prompting mid-game (AudioOverlay/FireMatchBlowShake do this;
      // SoundReplication previously never re-cached a fresh one).
      if (!cached && mediaStream) {
        cacheMicStream(mediaStream);
      }
      return true;
    } catch {
      return false;
    }
  }

  async function startRecording(durationMs: number) {
    if (!mediaStream) {
      const ok = await requestMic();
      if (!ok) return;
    }

    audioChunks = [];
    isRecording = true;
    recordingDone = false;
    recordingStartedAt = Date.now();
    recordedDurationSecs = 0;

    // §8.1: pick a mime type the current engine actually supports (iOS
    // WKWebView only records audio/mp4; desktop records audio/webm).
    const mimeType = pickRecorderMimeType();
    mediaRecorder = createMediaRecorder(mediaStream!);

    mediaRecorder.ondataavailable = (e) => {
      if (e.data.size > 0) audioChunks.push(e.data);
    };

    mediaRecorder.onstop = async () => {
      isRecording = false;
      recordingDone = true;
      // M17: freeze the recording length now (not at submit time).
      recordedDurationSecs = Math.max(0, (Date.now() - recordingStartedAt) / 1000);
      const blob = new Blob(audioChunks, { type: mimeType });
      audioBase64 = await blobToBase64(blob);
      stopMediaStream();
    };

    mediaRecorder.start(100);

    setTimeout(() => {
      if (mediaRecorder && mediaRecorder.state === "recording") {
        mediaRecorder.stop();
      }
    }, durationMs);
  }

  function stopRecordingEarly() {
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
  }

  function stopMediaStream() {
    if (!mediaStream) return;
    // C23: keep the cached consent stream alive so the browser doesn't
    // re-prompt mid-game on later recording turns. Only stop tracks for a
    // stream we own (one not shared via the lobby cache).
    if (getCachedMicStream() === mediaStream) {
      mediaStream = null;
      return;
    }
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }

  function blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = reader.result as string;
        resolve(result.split(",")[1] ?? "");
      };
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  // ── Actions ──────────────────────────────────────────────────────

  function submitRecording() {
    if (!audioBase64 || recordingSubmitted) return;
    recordingSubmitted = true;
    submitError = "";
    // M17: use the duration captured when recording stopped.
    room.send("game_input", {
      action: "submit_recording",
      audioBase64,
      durationSecs: recordedDurationSecs || (Date.now() - recordingStartedAt) / 1000,
      // §8.1: tell the server which container we recorded so it can pick a
      // parser (webm vs mp4) instead of assuming WebM.
      mimeType: pickRecorderMimeType(),
    });
  }

  function retryRecording() {
    if (retriesUsed >= maxRetries || recordingSubmitted) return;
    audioBase64 = "";
    recordingDone = false;
    submitError = "";
    room.send("game_input", { action: "retry_recording" });
  }

  // ── Timer ────────────────────────────────────────────────────────

  function clearAllTimers() {
    if (recordingTimer) { clearInterval(recordingTimer); recordingTimer = null; }
    if (turnTimer) { clearInterval(turnTimer); turnTimer = null; }
  }

  // ── Message handlers ─────────────────────────────────────────────

  function onTargetPlay(data: {
    round: number;
    targetId: string;
    durationMs: number;
    turnOrder: { id: string; name: string }[];
  }) {
    subPhase = "listening";
    turnOrder = data.turnOrder;
    totalTurns = data.turnOrder.length;
    // G06-4: no TV to play it — the phone is the speaker.
    if (!hasTV) playTargetLocally();
  }

  function onTurnStart(data: {
    playerId: string;
    playerName: string;
    turnIndex: number;
    totalTurns: number;
  }) {
    currentTurnPlayerName = data.playerName;
    currentTurnIndex = data.turnIndex;
    totalTurns = data.totalTurns;

    if (data.playerId === me?.id) {
      // Will transition to preparing when sound_prepare arrives
    } else {
      subPhase = "watching_others";
    }
  }

  function onPrepare() {
    stopTargetLocally();
    subPhase = "preparing";
    recordingSubmitted = false;
    audioBase64 = "";
    recordingDone = false;
    retriesUsed = 0;
  }

  function onCountdown() {
    // Never let a replay bleed into the take.
    stopTargetLocally();
    subPhase = "countdown";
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
    subPhase = "recording";
    submitError = "";
    maxRetries = data.maxRetries;
    if (data.retriesUsed !== undefined) retriesUsed = data.retriesUsed;

    recordingEndTime = Date.now() + data.durationMs;
    recordingTimeLeft = data.durationMs / 1000;
    const totalSecs = data.durationMs / 1000;

    // 2.7: the real turn deadline (recording + review) drives the review
    // countdown and the "didn't submit in time" timeout.
    // `remainingMs` is clock-skew-proof; `endsAt` is the server's epoch deadline.
    turnEndTime = typeof data.remainingMs === "number"
      ? Date.now() + data.remainingMs
      : data.endsAt ?? (Date.now() + data.durationMs + (data.reviewDurationMs ?? 8_000));
    turnTimeLeft = Math.max(0, (turnEndTime - Date.now()) / 1000);

    if (recordingTimer) clearInterval(recordingTimer);
    recordingTimer = setInterval(() => {
      recordingTimeLeft = Math.max(0, (recordingEndTime - Date.now()) / 1000);
      recordingProgress = 1 - recordingTimeLeft / totalSecs;
    }, 100);

    if (turnTimer) clearInterval(turnTimer);
    turnTimer = setInterval(() => {
      turnTimeLeft = Math.max(0, (turnEndTime - Date.now()) / 1000);
      // Time ran out while still in recording/review with nothing submitted.
      if (turnTimeLeft <= 0 && !recordingSubmitted && subPhase !== "submitted") {
        clearAllTimers();
        subPhase = "turn_timeout";
      }
    }, 100);

    startRecording(data.durationMs);
  }

  function onSubmitConfirmed() {
    subPhase = "submitted";
    submitError = "";
    clearAllTimers();
  }

  /** GX-11: the server refused the take — re-enable Submit/Retry and say why. */
  function onSubmitRejected(data: { reason?: string }) {
    recordingSubmitted = false;
    submitError = typeof data?.reason === "string" && data.reason ? data.reason : "Submission rejected";
  }

  /** The server finished this turn (submitted or timed out); move on so the
   * phone doesn't sit on "submitted"/"review" while the next turn plays. */
  function onTurnComplete() {
    clearAllTimers();
    subPhase = "watching_others";
  }

  function onScoring() {
    subPhase = "scoring";
  }

  function onResultReveal(data: {
    playerId: string;
    playerName: string;
    similarityScore: number;
    points: number;
    rank: number;
    totalPlayers: number;
    revealIndex: number;
    isLast: boolean;
    targetProfile?: number[];
    recordingProfile?: number[];
    alignmentOffset?: number;
  }) {
    subPhase = "results";
    revealPlayerName = data.playerName;
    revealScore = data.similarityScore;
    revealPoints = data.points;
    revealRank = data.rank;
    revealTotal = data.totalPlayers;
    revealTargetProfile = data.targetProfile ?? [];
    revealRecordingProfile = data.recordingProfile ?? [];
    revealAlignmentOffset = data.alignmentOffset ?? 0;
  }

  function onLeaderboard(data: {
    round: number;
    results: { playerId: string; playerName: string; similarityScore: number; points: number; rank: number }[];
  }) {
    subPhase = "leaderboard";
    leaderboard = data.results;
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
    turnOrder: { id: string; name: string }[];
    currentPlayerId: string;
    currentPlayerName: string;
    turnIndex: number;
    totalTurns: number;
    submitted: boolean;
    retriesUsed: number;
    maxRetries: number;
    reveal: Parameters<typeof onResultReveal>[0] | null;
    leaderboard: Parameters<typeof onLeaderboard>[0] | null;
    skipReason: string;
  }) {
    turnOrder = data.turnOrder ?? [];
    totalTurns = data.totalTurns ?? turnOrder.length;
    currentTurnPlayerName = data.currentPlayerName ?? "";
    currentTurnIndex = data.turnIndex ?? 0;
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
        subPhase = isMe ? "preparing" : "watching_others";
        break;
      case "countdown":
        subPhase = isMe ? "countdown" : "watching_others";
        break;
      case "recording":
        if (!isMe) subPhase = "watching_others";
        else if (data.submitted) subPhase = "submitted";
        // else: sound_record_start follows and resumes the window.
        break;
      case "turn_complete":
        subPhase = "watching_others";
        break;
      case "scoring":
        subPhase = "scoring";
        break;
      case "reveal":
        if (data.reveal) onResultReveal(data.reveal);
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
      room.onMessage("sound_prepare", onPrepare),
      room.onMessage("sound_countdown", onCountdown),
      room.onMessage("sound_record_start", onRecordStart),
      room.onMessage("sound_submit_confirmed", onSubmitConfirmed),
      room.onMessage("sound_submit_rejected", onSubmitRejected),
      room.onMessage("sound_turn_complete", onTurnComplete),
      room.onMessage("sound_scoring", onScoring),
      room.onMessage("sound_result_reveal", onResultReveal),
      room.onMessage("sound_round_leaderboard", onLeaderboard),
      room.onMessage("round_skipped", onRoundSkipped),
      room.onMessage("sound_round_sync", onRoundSync),
    ];

    // M21 (theme #1): a refresh mid-turn missed the one-shot broadcasts; ask
    // the server for a snapshot (handlers above are already registered).
    requestRoundState(room);
  });

  onDestroy(() => {
    clearAllTimers();
    stopTargetLocally();
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
    stopMediaStream();
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: if (subPhase === "recording" && recordingDone && audioBase64 && !recordingSubmitted) {
    subPhase = "review";
    clearAllTimers();
  }
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-6 p-6" style="--game-accent: #8b5cf6; --game-accent-strong: #7c3aed;" data-testid="sound-replication">

  {#if roundSkipped}
    <div class="text-center space-y-3">
      <h2 class="text-xl font-black text-yellow-400">Round Skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-4">
      <h2 class="text-3xl font-black text-purple-400">Sound Replication</h2>
      <p class="text-app-muted">Get ready to listen and mimic!</p>
    </div>

  {:else if subPhase === "listening"}
    <div class="text-center space-y-4">
      <h2 class="text-2xl font-black text-purple-400">Listen Carefully!</h2>
      <p class="text-app-secondary">
        {hasTV ? "The target sound is playing on the TV..." : "The target sound is playing on your phone..."}
      </p>

      <!-- Listening animation -->
      <div class="flex items-end gap-1 h-16 justify-center">
        {#each Array.from({ length: 12 }, (_, i) => i) as i}
          <div
            class="w-2 bg-purple-500/60 rounded-full animate-pulse"
            style="height:{20 + Math.random() * 80}%;animation-delay:{i * 0.08}s;animation-duration:{0.4 + Math.random() * 0.4}s"
          ></div>
        {/each}
      </div>

      <!-- G06-4: replay on this phone (nobody is recording yet) -->
      <button
        type="button"
        class="btn {targetAudioIssue === 'blocked' ? 'btn-primary' : 'btn-secondary'}"
        on:click={playTargetLocally}
        disabled={targetPlaying}
        data-testid="sound-play-target"
      >
        🔊 {targetPlaying ? "Playing..." : targetAudioIssue === "blocked" ? "Tap to hear the sound" : "Hear it on my phone"}
      </button>
      {#if targetAudioIssue === "unavailable"}
        <p class="text-xs text-app-muted">Sound can't play on this device — listen to the TV.</p>
      {/if}

      <!-- Turn order preview -->
      <div class="mt-4">
        <p class="text-xs text-app-faint uppercase tracking-widest mb-2">Turn Order</p>
        <div class="flex gap-2 justify-center flex-wrap">
          {#each turnOrder as t, i}
            <span class="px-3 py-1 rounded-full text-xs font-semibold
              {t.id === me?.id ? 'bg-purple-600 text-white' : 'bg-app-surface-alt text-app-muted'}">
              {i + 1}. {t.name}
            </span>
          {/each}
        </div>
      </div>

      {#if micGranted}
        <p class="text-green-400 text-xs mt-2">Microphone enabled in lobby</p>
      {:else}
        <div class="bg-red-950/60 border border-red-700 rounded-xl p-4 space-y-2 mt-4">
          <p class="text-red-200 font-semibold text-sm">Microphone not enabled</p>
          <p class="text-red-300/90 text-sm">Use the lobby permission button if you want to participate in recording rounds.</p>
        </div>
      {/if}
    </div>

  {:else if subPhase === "watching_others"}
    <div class="text-center space-y-4">
      <h2 class="text-xl font-bold text-purple-400">Recording in Progress</h2>
      <p class="text-lg text-app-secondary">
        <span class="font-bold text-app-primary">{currentTurnPlayerName}</span> is recording...
      </p>
      <p class="text-sm text-app-faint">
        Turn {currentTurnIndex + 1} of {totalTurns}
      </p>
      <p class="text-xs text-app-dim">Watch the TV!</p>

      {#if !micGranted}
        <div class="bg-red-950/60 border border-red-700 rounded-xl p-4 space-y-2 mt-4">
          <p class="text-red-200 font-semibold text-sm">Your turn will be skipped without mic access</p>
          <p class="text-red-300/90 text-sm">Enable microphone in the lobby before the next round if you want to record.</p>
        </div>
      {/if}
    </div>

  {:else if subPhase === "preparing"}
    <div class="text-center space-y-4">
      <h2 class="text-2xl font-black text-yellow-400">Your Turn!</h2>
      <p class="text-app-secondary">Get ready to replicate the sound...</p>
      <div class="w-20 h-20 rounded-full bg-yellow-900 border-4 border-yellow-500 flex items-center justify-center mx-auto animate-pulse">
        <span class="text-3xl">🎵</span>
      </div>
      <!-- One last listen before the countdown (stops before recording starts). -->
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        on:click={playTargetLocally}
        disabled={targetPlaying}
      >🔊 {targetPlaying ? "Playing..." : "Hear it again"}</button>
    </div>

  {:else if subPhase === "countdown"}
    <div class="text-center space-y-4">
      <h2 class="text-xl font-bold text-app-muted">Get Ready...</h2>
      <p class="text-6xl font-mono font-black text-app-primary animate-pulse">3...2...1</p>
    </div>

  {:else if subPhase === "recording"}
    <div class="w-full max-w-sm text-center space-y-4">
      <h2 class="text-2xl font-black text-red-400">Recording!</h2>
      <p class="text-sm text-app-muted">Make the sound!</p>

      {#if !micGranted}
        <div class="rounded-xl border border-red-700 bg-red-950/60 px-4 py-3 text-sm text-red-200">
          Microphone access was not enabled in the lobby, so this recording turn cannot start.
        </div>
      {/if}

      <!-- Timer -->
      <p class="text-4xl font-mono font-black text-app-primary">{Math.ceil(recordingTimeLeft)}</p>

      <!-- Recording indicator -->
      <div class="flex flex-col items-center gap-3">
        <div class="relative">
          <div class="w-24 h-24 rounded-full bg-red-600 animate-pulse flex items-center justify-center">
            <span class="text-5xl">🎤</span>
          </div>
          <div class="absolute inset-0 rounded-full border-4 border-red-400 animate-ping opacity-30"></div>
        </div>

        <!-- Progress bar -->
        <div class="w-full h-2 bg-app-surface-dim rounded-full overflow-hidden">
          <div
            class="h-full bg-red-500 rounded-full transition-all"
            style="width:{recordingProgress * 100}%"
          ></div>
        </div>

        {#if isRecording}
          <button
            type="button"
            class="btn btn-secondary"
            on:click={stopRecordingEarly}
          >Done Early</button>
        {/if}
      </div>
    </div>

  {:else if subPhase === "review"}
    <div class="w-full max-w-sm text-center space-y-4">
      <h2 class="text-xl font-black text-green-400">Recording Complete!</h2>

      <!-- 2.7: live countdown to the real submission deadline -->
      <p class="font-mono text-2xl font-black {turnTimeLeft < 3 ? 'text-red-400 animate-pulse' : 'text-app-primary'}">
        {Math.ceil(turnTimeLeft)}s
      </p>
      <p class="text-xs text-app-faint">Time left to review &amp; submit</p>

      {#if submitError}
        <p class="form-error" role="alert">{submitError}</p>
      {/if}

      <div class="flex gap-3 justify-center">
        <button
          type="button"
          class="btn btn-success btn-lg flex-1"
          on:click={submitRecording}
          disabled={recordingSubmitted}
        >
          Submit
        </button>

        {#if retriesUsed < maxRetries}
          <button
            type="button"
            class="btn btn-warning btn-lg flex-1"
            on:click={retryRecording}
            disabled={recordingSubmitted}
          >
            Retry ({maxRetries - retriesUsed} left)
          </button>
        {/if}
      </div>
    </div>

  {:else if subPhase === "turn_timeout"}
    <div class="w-full max-w-sm text-center space-y-4">
      <h2 class="text-2xl font-black text-red-400">Time's up!</h2>
      <p class="text-app-muted">Your recording wasn't submitted in time.</p>
      <p class="text-app-faint text-sm">The next player's turn will start shortly.</p>
    </div>

  {:else if subPhase === "submitted"}
    <div class="text-center space-y-4">
      <div class="bg-green-900 border border-green-600 rounded-xl p-4">
        <p class="text-green-200 font-bold text-lg">Submitted!</p>
        <p class="text-green-400 text-sm mt-1">Waiting for other players...</p>
      </div>
    </div>

  {:else if subPhase === "scoring"}
    <div class="text-center space-y-4">
      <h2 class="text-xl font-bold text-purple-400">Analyzing Recordings...</h2>
      <div class="flex items-end gap-1 h-10 justify-center">
        {#each Array.from({ length: 8 }, (_, i) => i) as i}
          <div
            class="w-3 bg-purple-500/60 rounded-full animate-pulse"
            style="height:{20 + Math.random() * 80}%;animation-delay:{i * 0.1}s"
          ></div>
        {/each}
      </div>
    </div>

  {:else if subPhase === "results"}
    <div class="text-center space-y-4">
      <p class="text-xs text-app-faint uppercase tracking-widest">Result</p>
      <h2 class="text-2xl font-black text-app-primary">{revealPlayerName}</h2>

      <!-- Mini amplitude comparison -->
      {#if revealTargetProfile.length > 0 && revealRecordingProfile.length > 0}
        <div class="w-full max-w-xs mx-auto">
          <div class="flex justify-between text-[10px] text-app-faint px-1 mb-1">
            <span class="flex items-center gap-1">
              <span class="w-2 h-2 rounded-sm bg-purple-500 inline-block"></span> Target
            </span>
            <span class="flex items-center gap-1">
              <span class="w-2 h-2 rounded-sm bg-emerald-500 inline-block"></span> You
            </span>
          </div>
           <div class="h-16 bg-app-surface-alt rounded-xl p-2 flex items-end gap-[1px]">
            {#each revealTargetProfile as targetVal, i}
              {@const recVal = revealRecordingProfile[i] ?? 0}
              <div class="flex-1 flex items-end gap-[1px] h-full">
                <div class="flex-1 bg-purple-500/40 rounded-t-sm" style="height:{targetVal * 100}%"></div>
                <div class="flex-1 rounded-t-sm
                  {Math.abs(targetVal - recVal) < 0.15 ? 'bg-emerald-500' :
                   Math.abs(targetVal - recVal) < 0.3 ? 'bg-yellow-500' : 'bg-red-500'}"
                  style="height:{recVal * 100}%"></div>
              </div>
            {/each}
          </div>
          {#if revealAlignmentOffset !== 0}
            <p class="text-[9px] text-purple-400 text-center mt-0.5">
              Auto-aligned {revealAlignmentOffset > 0 ? '+' : ''}{revealAlignmentOffset} windows
            </p>
          {/if}
        </div>
      {/if}

      <div class="bg-app-surface-alt rounded-xl p-6 space-y-2">
        <p class="text-xs text-app-muted uppercase">Similarity</p>
        <p class="text-5xl font-black {revealScore >= 70 ? 'text-green-400' : revealScore >= 40 ? 'text-yellow-400' : 'text-red-400'}">
          {revealScore}%
        </p>
        <p class="text-sm text-app-muted">+{revealPoints} points</p>
        <p class="text-xs text-app-faint">Rank: {revealRank} of {revealTotal}</p>
      </div>
    </div>

  {:else if subPhase === "leaderboard"}
    <div class="w-full max-w-sm space-y-4">
      <h2 class="text-xl font-black text-center text-purple-400">Round Results</h2>
      <div class="space-y-2">
        {#each leaderboard as entry}
          <div class="flex items-center gap-3 bg-app-surface-alt rounded-lg px-4 py-2
            {entry.playerId === me?.id ? 'border border-purple-500' : ''}">
            <span class="w-6 text-center font-mono text-app-faint">{entry.rank}.</span>
            <span class="flex-1 font-semibold text-app-primary truncate">{entry.playerName}</span>
            <span class="text-sm {entry.similarityScore >= 70 ? 'text-green-400' : entry.similarityScore >= 40 ? 'text-yellow-400' : 'text-red-400'}">
              {entry.similarityScore}%
            </span>
            <span class="text-xs text-app-muted">+{entry.points}</span>
          </div>
        {/each}
      </div>
    </div>
  {/if}
</div>
