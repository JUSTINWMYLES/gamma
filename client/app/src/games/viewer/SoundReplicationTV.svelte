<script lang="ts">
  /**
   * TV game component for "Sound Replication" (registry-06).
   *
   * Displays: target sound playback, turn-by-turn recording progress,
   * scoring animation, and per-player result reveals with waveform visualization.
   *
   * Server messages listened:
   *   sound_target_play, sound_turn_start, sound_recording_countdown,
   *   sound_recording_active, sound_turn_complete, sound_player_submitted,
   *   sound_player_retry, sound_scoring,
   *   sound_result_reveal, sound_round_leaderboard, round_skipped,
   *   sound_round_sync (GX-02: pushed by the server when this display
   *   (re)joins mid-round — displays never send messages)
   *
   * G06-4: if the browser blocks autoplay, the TV says so and plays the
   * target on the next click/keypress instead of failing silently.
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase ────────────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "target_playback"
    | "turn_recording"
    | "turn_countdown"
    | "turn_active"
    | "turn_complete"
    | "scoring"
    | "result_reveal"
    | "leaderboard";

  let subPhase: SubPhase = "waiting";

  // ── Target playback ──────────────────────────────────────────────

  let turnOrder: { id: string; name: string }[] = [];
  let targetAudio: HTMLAudioElement | null = null;

  // ── Turn tracking ────────────────────────────────────────────────

  let currentTurnPlayerId = "";
  let currentTurnPlayerName = "";
  let currentTurnIndex = 0;
  let totalTurns = 0;
  let recordingTimeLeft = 0;
  let recordingEndTime = 0;
  let recordingTimer: ReturnType<typeof setInterval> | null = null;
  let playerSubmitted = false;

  // ── Completed turns ──────────────────────────────────────────────

  let completedPlayerIds: Set<string> = new Set();

  // ── Results ──────────────────────────────────────────────────────

  let revealPlayerName = "";
  let revealScore = 0;
  let revealPoints = 0;
  let revealRank = 0;
  let revealTotal = 0;
  let revealIsLast = false;
  let revealTargetProfile: number[] = [];
  let revealRecordingProfile: number[] = [];
  let revealAlignmentOffset = 0;

  let leaderboard: { playerId: string; playerName: string; similarityScore: number; points: number; rank: number }[] = [];

  let roundSkipped = false;
  let skipReason = "";

  // ── Waveform visualization (fake but fun) ────────────────────────

  let waveformBars: number[] = [];
  let waveformInterval: ReturnType<typeof setInterval> | null = null;
  let waveformStopTimer: ReturnType<typeof setTimeout> | null = null;

  function startWaveform() {
    stopWaveform();
    waveformBars = Array(24).fill(0).map(() => Math.random());
    waveformInterval = setInterval(() => {
      waveformBars = waveformBars.map(() => 0.1 + Math.random() * 0.9);
    }, 120);
  }

  function stopWaveform() {
    if (waveformInterval) {
      clearInterval(waveformInterval);
      waveformInterval = null;
    }
    waveformBars = Array(24).fill(0.1);
  }

  // ── Timer ────────────────────────────────────────────────────────

  function clearAllTimers() {
    if (recordingTimer) { clearInterval(recordingTimer); recordingTimer = null; }
    if (waveformStopTimer) { clearTimeout(waveformStopTimer); waveformStopTimer = null; }
    stopWaveform();
  }

  function startRecordingTimer(durationMs: number) {
    if (recordingTimer) clearInterval(recordingTimer);
    recordingEndTime = Date.now() + durationMs;
    recordingTimeLeft = durationMs / 1000;
    recordingTimer = setInterval(() => {
      recordingTimeLeft = Math.max(0, (recordingEndTime - Date.now()) / 1000);
    }, 100);
  }

  /** Animate the target waveform for the rest of the playback window. */
  function animateTargetFor(ms: number) {
    startWaveform();
    if (waveformStopTimer) clearTimeout(waveformStopTimer);
    waveformStopTimer = setTimeout(() => {
      waveformStopTimer = null;
      stopWaveform();
    }, Math.max(0, ms));
  }

  // ── Audio ────────────────────────────────────────────────────────

  /** Autoplay was refused: show a prompt and retry on the next interaction. */
  let audioBlocked = false;
  /** The target can't be played here at all (missing file / codec). */
  let audioUnavailable = false;

  function playTargetSound() {
    stopTargetSound();
    // whoosh.flac served from publicDir (../../audio → root of served files)
    const audio = new Audio("/whoosh.flac");
    targetAudio = audio;
    audio.play().then(
      () => { audioBlocked = false; audioUnavailable = false; },
      (err: unknown) => {
        if (targetAudio !== audio) return;
        // G06-4: never swallow this — the room can't play without the target.
        if ((err as { name?: string })?.name === "NotAllowedError") audioBlocked = true;
        else audioUnavailable = true;
      },
    );
  }

  /** A click/keypress grants autoplay; replay the target if it was blocked. */
  function unlockAudio() {
    if (!audioBlocked) return;
    audioBlocked = false;
    // Only replay while the target is actually being presented — never over
    // someone's recording.
    if (subPhase === "target_playback") playTargetSound();
  }

  function stopTargetSound() {
    if (targetAudio) {
      targetAudio.pause();
      targetAudio.src = "";
      targetAudio = null;
    }
  }

  // ── Message handlers ─────────────────────────────────────────────

  function onTargetPlay(data: {
    round: number;
    targetId: string;
    durationMs: number;
    turnOrder: { id: string; name: string }[];
  }) {
    subPhase = "target_playback";
    turnOrder = data.turnOrder;
    totalTurns = data.turnOrder.length;
    completedPlayerIds = new Set();

    playTargetSound();
    // Stop waveform when target finishes
    animateTargetFor(data.durationMs);
  }

  function onTurnStart(data: {
    playerId: string;
    playerName: string;
    turnIndex: number;
    totalTurns: number;
  }) {
    subPhase = "turn_recording";
    currentTurnPlayerId = data.playerId;
    currentTurnPlayerName = data.playerName;
    currentTurnIndex = data.turnIndex;
    totalTurns = data.totalTurns;
    playerSubmitted = false;
  }

  function onRecordingCountdown() {
    subPhase = "turn_countdown";
  }

  function onRecordingActive(data: {
    playerId: string;
    playerName: string;
    durationMs: number;
  }) {
    stopTargetSound();
    subPhase = "turn_active";
    startRecordingTimer(data.durationMs);
    startWaveform();
  }

  function onPlayerSubmitted(data: { playerId: string; playerName: string }) {
    if (data.playerId === currentTurnPlayerId) {
      playerSubmitted = true;
      // The turn is over for this player — stop the countdown so the TV
      // doesn't keep ticking after they submit.
      if (recordingTimer) { clearInterval(recordingTimer); recordingTimer = null; }
      stopWaveform();
    }
  }

  function onPlayerRetry(data: { durationMs?: number }) {
    playerSubmitted = false;
    if (typeof data?.durationMs === "number") startRecordingTimer(data.durationMs);
    startWaveform();
  }

  function onTurnComplete(data: {
    playerId: string;
    playerName: string;
    turnIndex: number;
  }) {
    subPhase = "turn_complete";
    completedPlayerIds.add(data.playerId);
    completedPlayerIds = completedPlayerIds; // trigger reactivity
    clearAllTimers();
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
    subPhase = "result_reveal";
    revealPlayerName = data.playerName;
    revealScore = data.similarityScore;
    revealPoints = data.points;
    revealRank = data.rank;
    revealTotal = data.totalPlayers;
    revealIsLast = data.isLast;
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

  /**
   * GX-02: idempotent round snapshot the server pushes to a display that
   * joined or refreshed mid-round (it missed the one-shot broadcasts).
   */
  function onRoundSync(data: {
    stage:
      | "idle" | "target" | "prepare" | "countdown" | "recording"
      | "turn_complete" | "scoring" | "reveal" | "leaderboard" | "skipped";
    targetRemainingMs: number;
    turnOrder: { id: string; name: string }[];
    currentPlayerId: string;
    currentPlayerName: string;
    turnIndex: number;
    totalTurns: number;
    completedPlayerIds: string[];
    recordingRemainingMs: number;
    submitted: boolean;
    reveal: Parameters<typeof onResultReveal>[0] | null;
    leaderboard: Parameters<typeof onLeaderboard>[0] | null;
    skipReason: string;
  }) {
    clearAllTimers();
    turnOrder = data.turnOrder ?? [];
    totalTurns = data.totalTurns ?? turnOrder.length;
    completedPlayerIds = new Set(data.completedPlayerIds ?? []);
    currentTurnPlayerId = data.currentPlayerId ?? "";
    currentTurnPlayerName = data.currentPlayerName ?? "";
    currentTurnIndex = data.turnIndex ?? 0;
    playerSubmitted = !!data.submitted;

    switch (data.stage) {
      case "skipped":
        onRoundSkipped({ reason: data.skipReason });
        break;
      case "target":
        subPhase = "target_playback";
        // Nobody records during the target window, so (re)playing is safe.
        if (!targetAudio) playTargetSound();
        animateTargetFor(data.targetRemainingMs);
        break;
      case "prepare":
        subPhase = "turn_recording";
        break;
      case "countdown":
        subPhase = "turn_countdown";
        break;
      case "recording":
        stopTargetSound();
        subPhase = "turn_active";
        startRecordingTimer(playerSubmitted ? 0 : data.recordingRemainingMs);
        if (!playerSubmitted) startWaveform();
        break;
      case "turn_complete":
        subPhase = "turn_complete";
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
      room.onMessage("sound_recording_countdown", onRecordingCountdown),
      room.onMessage("sound_recording_active", onRecordingActive),
      room.onMessage("sound_player_submitted", onPlayerSubmitted),
      room.onMessage("sound_player_retry", onPlayerRetry),
      room.onMessage("sound_turn_complete", onTurnComplete),
      room.onMessage("sound_scoring", onScoring),
      room.onMessage("sound_result_reveal", onResultReveal),
      room.onMessage("sound_round_leaderboard", onLeaderboard),
      room.onMessage("round_skipped", onRoundSkipped),
      room.onMessage("sound_round_sync", onRoundSync),
    ];
  });

  onDestroy(() => {
    clearAllTimers();
    stopTargetSound();
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: topFivePlayers = sortedPlayers.slice(0, 5);
</script>

<svelte:window on:pointerdown={unlockAudio} on:keydown={unlockAudio} />

<div class="flex-1 flex flex-col items-center justify-center gap-8 p-10" style="--game-accent: #8b5cf6; --game-accent-strong: #7c3aed;" data-testid="sound-replication-tv">

  <p class="text-sm text-app-muted uppercase tracking-widest">
    Sound Replication &mdash; Round {state.currentRound}
  </p>

  {#if roundSkipped}
    <div class="text-center space-y-4">
      <h1 class="text-3xl font-black text-yellow-400">Round Skipped</h1>
      <p class="text-xl text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting"}
    <div class="text-center space-y-6">
      <h1 class="text-5xl font-black text-purple-400">Sound Replication</h1>
      <p class="text-2xl text-app-secondary">Listen. Record. Match.</p>
    </div>

  {:else if subPhase === "target_playback"}
    <!-- Target sound playing -->
    <div class="text-center space-y-6 w-full max-w-3xl">
      <h1 class="text-4xl font-black text-purple-400">Listen to the Target!</h1>

      <!-- Waveform visualization -->
      <div class="flex items-end gap-1 h-32 justify-center bg-app-surface-alt rounded-2xl p-4">
        {#each waveformBars as bar}
          <div
            class="w-3 bg-purple-500 rounded-full transition-all duration-100"
            style="height:{bar * 100}%"
          ></div>
        {/each}
      </div>

      {#if audioBlocked}
        <div class="form-error justify-center text-lg" role="alert" data-testid="sound-tv-audio-blocked">
          🔇 The browser blocked the sound — click or press any key on this screen to play it.
        </div>
      {:else if audioUnavailable}
        <div class="form-error justify-center text-lg" role="alert">
          🔇 This screen can't play the sound — players can tap "Hear it on my phone".
        </div>
      {:else}
        <p class="text-xl text-app-secondary">Playing target sound...</p>
      {/if}

      <!-- Turn order -->
      <div>
        <p class="text-xs text-app-faint uppercase tracking-widest mb-3">Turn Order</p>
        <div class="flex gap-3 justify-center flex-wrap">
          {#each turnOrder as t, i}
            <div class="px-4 py-2 bg-app-surface-alt rounded-lg text-center min-w-[100px]">
              <p class="text-xs text-app-faint">{i + 1}</p>
              <p class="font-semibold text-app-primary">{t.name}</p>
            </div>
          {/each}
        </div>
      </div>
    </div>

  {:else if subPhase === "turn_recording" || subPhase === "turn_countdown"}
    <!-- Turn announce / countdown -->
    <div class="text-center space-y-8 w-full max-w-3xl">
      <p class="text-sm text-app-faint uppercase tracking-widest">
        Turn {currentTurnIndex + 1} of {totalTurns}
      </p>
      <h1 class="text-5xl font-black text-app-primary">{currentTurnPlayerName}</h1>
      <p class="text-2xl text-app-secondary">
        {subPhase === "turn_countdown" ? "3...2...1..." : "Get Ready!"}
      </p>

      <!-- Player roster with status -->
      <div class="flex gap-3 justify-center flex-wrap">
        {#each turnOrder as t}
          <div class="px-4 py-2 rounded-lg text-center min-w-[100px]
            {t.id === currentTurnPlayerId ? 'bg-purple-600 border-2 border-purple-400' :
             completedPlayerIds.has(t.id) ? 'bg-green-900 border border-green-600' :
             'bg-app-surface-alt'}">
            <p class="font-semibold {t.id === currentTurnPlayerId ? 'text-white' : completedPlayerIds.has(t.id) ? 'text-green-400' : 'text-app-muted'}">
              {t.name}
            </p>
            <p class="text-xs {completedPlayerIds.has(t.id) ? 'text-green-500' : t.id === currentTurnPlayerId ? 'text-white/80' : 'text-app-dim'}">
              {completedPlayerIds.has(t.id) ? 'Done' : t.id === currentTurnPlayerId ? 'Up Now' : 'Waiting'}
            </p>
          </div>
        {/each}
      </div>
    </div>

  {:else if subPhase === "turn_active"}
    <!-- Active recording -->
    <div class="text-center space-y-6 w-full max-w-3xl">
      <h1 class="text-3xl font-black text-red-400 animate-pulse">Recording Live!</h1>

      <div class="rounded-2xl bg-app-surface-alt shadow-2xl p-8 space-y-6">
        <p class="text-sm text-app-muted uppercase tracking-widest">Recording</p>
        <p class="text-5xl font-black text-app-primary">{currentTurnPlayerName}</p>

        <!-- Waveform -->
        <div class="flex items-end gap-1 h-24 justify-center">
          {#each waveformBars as bar}
            <div
              class="w-2 bg-red-500/70 rounded-full transition-all duration-100"
              style="height:{bar * 100}%"
            ></div>
          {/each}
        </div>

        <!-- Recording indicator -->
        <div class="flex items-center justify-center gap-2">
          <div class="px-4 py-2 bg-red-600 rounded-full flex items-center gap-2">
            <div class="w-3 h-3 rounded-full bg-white animate-pulse"></div>
            <span class="text-white text-sm font-bold">
              {playerSubmitted ? 'DONE' : 'REC'}
            </span>
          </div>
        </div>
      </div>

      <!-- Timer -->
      <p class="text-5xl font-mono font-black {recordingTimeLeft < 2 ? 'text-red-400' : 'text-app-primary'}">
        {Math.ceil(recordingTimeLeft)}
      </p>

      {#if playerSubmitted}
        <p class="text-green-400 font-bold text-lg">Recording submitted!</p>
      {/if}
    </div>

  {:else if subPhase === "turn_complete"}
    <div class="text-center space-y-4">
      <h1 class="text-3xl font-bold text-green-400">Turn Complete!</h1>
      <p class="text-xl text-app-secondary">
        {completedPlayerIds.size} of {totalTurns} players recorded
      </p>
    </div>

  {:else if subPhase === "scoring"}
    <div class="text-center space-y-6">
      <h1 class="text-4xl font-black text-purple-400">Analyzing...</h1>
      <div class="flex items-end gap-2 h-20 justify-center">
        {#each Array.from({ length: 16 }, (_, i) => i) as i}
          <div
            class="w-3 bg-purple-500/50 rounded-full animate-pulse"
            style="height:{30 + Math.random() * 70}%;animation-delay:{i * 0.07}s;animation-duration:{0.5 + Math.random() * 0.5}s"
          ></div>
        {/each}
      </div>
      <p class="text-xl text-app-secondary">Comparing recordings to the target sound...</p>
    </div>

  {:else if subPhase === "result_reveal"}
    <!-- Per-player result reveal -->
    <div class="text-center space-y-6 w-full max-w-3xl">
      <p class="text-sm text-app-faint uppercase tracking-widest">
        {revealIsLast ? 'Best Match!' : `Rank ${revealRank} of ${revealTotal}`}
      </p>

      <h1 class="text-4xl font-black text-app-primary">{revealPlayerName}</h1>

      <!-- Amplitude comparison visualization -->
      {#if revealTargetProfile.length > 0 && revealRecordingProfile.length > 0}
        <div class="w-full max-w-2xl mx-auto space-y-2">
          <div class="flex justify-between text-xs text-app-faint px-2">
            <span class="flex items-center gap-1.5">
              <span class="w-3 h-3 rounded-sm bg-purple-500 inline-block"></span> Target
            </span>
            <span class="flex items-center gap-1.5">
              <span class="w-3 h-3 rounded-sm bg-emerald-500 inline-block"></span> Recording
            </span>
          </div>
          <div class="relative h-40 bg-app-surface-alt rounded-2xl p-4 flex items-end gap-[2px] overflow-hidden">
            {#each revealTargetProfile as targetVal, i}
              {@const recVal = revealRecordingProfile[i] ?? 0}
              <div class="flex-1 flex items-end gap-[1px] h-full">
                <!-- Target bar (behind) -->
                <div
                  class="flex-1 bg-purple-500/40 rounded-t-sm transition-all duration-700"
                  style="height:{targetVal * 100}%"
                ></div>
                <!-- Recording bar (front) -->
                <div
                  class="flex-1 rounded-t-sm transition-all duration-700
                    {Math.abs(targetVal - recVal) < 0.15 ? 'bg-emerald-500' :
                     Math.abs(targetVal - recVal) < 0.3 ? 'bg-yellow-500' :
                     'bg-red-500'}"
                  style="height:{recVal * 100}%"
                ></div>
              </div>
            {/each}
          </div>
          <p class="text-xs text-app-dim text-center">
            Energy envelope comparison &mdash; {revealTargetProfile.length} analysis windows
            {#if revealAlignmentOffset !== 0}
              <span class="text-purple-400 ml-1">
                (auto-aligned {revealAlignmentOffset > 0 ? '+' : ''}{revealAlignmentOffset} windows)
              </span>
            {/if}
          </p>
        </div>
      {/if}

      <!-- Score visualization -->
      <div class="w-full max-w-md mx-auto space-y-4">
        <!-- Score bar -->
        <div class="relative h-16 bg-app-surface-alt rounded-2xl overflow-hidden">
          <div
            class="absolute left-0 top-0 bottom-0 rounded-2xl transition-all duration-1000
              {revealScore >= 70 ? 'bg-gradient-to-r from-green-600 to-green-400' :
               revealScore >= 40 ? 'bg-gradient-to-r from-yellow-600 to-yellow-400' :
               'bg-gradient-to-r from-red-600 to-red-400'}"
            style="width:{revealScore}%"
          ></div>
          <div class="absolute inset-0 flex items-center justify-center">
            <span class="text-4xl font-black text-app-primary drop-shadow-lg">{revealScore}%</span>
          </div>
        </div>

        <p class="text-xl font-bold {revealScore >= 70 ? 'text-green-400' : revealScore >= 40 ? 'text-yellow-400' : 'text-red-400'}">
          {revealScore >= 80 ? 'Amazing match!' :
           revealScore >= 60 ? 'Pretty close!' :
           revealScore >= 40 ? 'Not bad!' :
           'Nice try!'}
        </p>

        <p class="text-2xl text-app-primary font-mono">+{revealPoints} points</p>
      </div>
    </div>

  {:else if subPhase === "leaderboard"}
    <!-- Round leaderboard -->
    <div class="w-full max-w-2xl space-y-6">
      <h1 class="text-3xl font-bold text-center text-purple-400">Round Results</h1>

      <div class="space-y-2">
          {#each leaderboard as entry, i}
            <div class="flex items-center gap-3 bg-app-surface-alt rounded-xl px-5 py-3">
              <span class="w-8 text-center text-2xl font-black
                {i === 0 ? 'text-yellow-400' : i === 1 ? 'text-app-secondary' : i === 2 ? 'text-amber-600' : 'text-app-faint'}">
                {entry.rank}
              </span>
              <PlayerIcon player={state.players.get(entry.playerId)} size={30} />
              <span class="flex-1 text-xl font-bold text-app-primary">{entry.playerName}</span>

            <!-- Score bar mini -->
            <div class="w-32 h-6 bg-app-surface-dim rounded-full overflow-hidden">
              <div
                class="h-full rounded-full
                  {entry.similarityScore >= 70 ? 'bg-green-500' : entry.similarityScore >= 40 ? 'bg-yellow-500' : 'bg-red-500'}"
                style="width:{entry.similarityScore}%"
              ></div>
            </div>

            <span class="w-14 text-right font-mono
              {entry.similarityScore >= 70 ? 'text-green-400' : entry.similarityScore >= 40 ? 'text-yellow-400' : 'text-red-400'}">
              {entry.similarityScore}%
            </span>
            <span class="w-20 text-right font-mono text-app-primary">+{entry.points}</span>
          </div>
        {/each}
      </div>

      <!-- Overall standings -->
      <div class="bg-app-surface-alt rounded-xl p-4">
        <p class="text-xs text-app-muted uppercase tracking-widest mb-3 text-center">Top 5 Overall Standings</p>
        <div class="space-y-1">
          {#each topFivePlayers as p, i}
            <div class="flex items-center gap-3">
              <span class="w-6 text-center text-app-faint font-mono text-sm">{i + 1}.</span>
              <PlayerIcon player={p} size={24} />
              <span class="flex-1 truncate font-semibold text-app-primary">{p.name}</span>
              <span class="font-mono text-lg font-bold text-app-primary">{p.score}</span>
            </div>
          {/each}
        </div>
      </div>
    </div>
  {/if}
</div>
