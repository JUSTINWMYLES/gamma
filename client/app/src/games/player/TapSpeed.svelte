<script lang="ts">
  /**
   * Phone game component for "Tap Speed" (registry-03).
   *
   * Bracket-based 1v1 rapid tapping game.
   *
   * Server messages listened:
   *   tap_bracket_init, tap_match_start, tap_go, tap_confirmed,
   *   tap_counts, tap_match_end, tap_match_result,
   *   tap_bracket_round_advance, tap_tournament_complete, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import {
    getTapSpeedPerspectiveCounts,
    getTapSpeedPlayerCounts,
    getTapSpeedTimeRemainingSecs,
    resolveTapSpeedEndsAt,
  } from "../tapSpeedRealtime";
  import type { TapSpeedCountsPayload } from "../tapSpeedRealtime";
  import { requestRoundState } from "../roundStateSync";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  /** C9: per-handler unsubscribe fns collected so onDestroy can deregister
   * every room.onMessage handler (the player side leaked all 11). */
  interface Unsubscribe {
    (): void;
  }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "bracket_init"
    | "match_preview"
    | "countdown"
    | "tapping"
    | "match_result"
    | "bracket_advance"
    | "tournament_complete"
    | "eliminated";

  let subPhase: SubPhase = "waiting";

  // ── Bracket info ─────────────────────────────────────────────────

  let totalPlayers = 0;
  let totalBracketRounds = 0;

  // ── Match state ──────────────────────────────────────────────────

  let currentMatchId = "";
  let opponentName = "";
  let bracketRound = 0;
  let isInMatch = false;

  // ── Multi-heat (3-player) state ──────────────────────────────────

  let isMultiHeat = false;
  let advancerCount = 0;
  let multiPlayerNames: string[] = [];

  // ── Tapping ──────────────────────────────────────────────────────

  let myTaps = 0;
  let opponentTaps = 0;
  let timeRemaining = 0;
  let matchDurationMs = 0;
  let matchEndsAt = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  // C27: track the "eliminated" transition timeout so onDestroy can cancel it.
  let eliminatedTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Match result ─────────────────────────────────────────────────

  let resultWinnerName = "";
  let resultLoserName = "";
  let resultWinnerTaps = 0;
  let resultLoserTaps = 0;
  let resultDurationMs = 0;
  let resultForfeit = false;
  let iWon = false;

  // ── Tournament result ────────────────────────────────────────────

  let championId = "";
  let championName = "";
  let runnerUpName = "";

  // ── Round skipped ────────────────────────────────────────────────

  let roundSkipped = false;
  let skipReason = "";

  // ── Countdown ──────────────────────────────────────────────────

  let countdownValue = 0;
  let countdownInterval: ReturnType<typeof setInterval> | null = null;

  // ── Actions ─────────────────────────────────────────────────────

  function handleTap() {
    if (!isInMatch) return;
    room.send("game_input", { action: "tap" });
    // Optimistic increment (server confirms via tap_confirmed)
    myTaps++;
  }

  // ── Timer ───────────────────────────────────────────────────────

  function startTimer(durationMs: number, endsAt: number = Date.now() + durationMs) {
    clearTimer();
    matchDurationMs = durationMs;
    matchEndsAt = resolveTapSpeedEndsAt(durationMs, endsAt);
    timeRemaining = getTapSpeedTimeRemainingSecs(matchEndsAt);
    timerInterval = setInterval(() => {
      timeRemaining = getTapSpeedTimeRemainingSecs(matchEndsAt);
    }, 50);
  }

  function clearTimer() {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  }

  // ── Message handlers ────────────────────────────────────────────

  function onBracketInit(data: { totalPlayers: number; totalWaves: number }) {
    subPhase = "bracket_init";
    totalPlayers = data.totalPlayers;
    // Server broadcasts `totalWaves`; previously the client read `totalRounds`
    // and rendered "undefined rounds" in the bracket banner.
    totalBracketRounds = data.totalWaves;
  }

  function onMatchStart(data: {
    matchId: string;
    player1Id: string;
    player1Name: string;
    player2Id: string;
    player2Name: string;
    bracketRound: number;
  }) {
    currentMatchId = data.matchId;
    bracketRound = data.bracketRound;
    isMultiHeat = false;
    advancerCount = 0;
    multiPlayerNames = [];

    // Determine if I'm in this match
    const mySessionId = me?.id ?? "";
    if (mySessionId === data.player1Id) {
      isInMatch = true;
      opponentName = data.player2Name;
    } else if (mySessionId === data.player2Id) {
      isInMatch = true;
      opponentName = data.player1Name;
    } else {
      isInMatch = false;
      opponentName = "";
    }

    myTaps = 0;
    opponentTaps = 0;
    subPhase = "match_preview";
  }

  /** 3-player heats broadcast `tap_multi_start` instead of `tap_match_start`.
   * Set `isInMatch` for every listed player so their phones show the TAP
   * button once `tap_go` arrives. */
  function onMultiStart(data: {
    matchId: string;
    playerIds: string[];
    playerNames: string[];
    advancerCount: number;
    bracketRound: number;
  }) {
    currentMatchId = data.matchId;
    bracketRound = data.bracketRound;
    isMultiHeat = true;
    advancerCount = data.advancerCount;
    multiPlayerNames = data.playerNames;

    const mySessionId = me?.id ?? "";
    isInMatch = data.playerIds.includes(mySessionId);
    opponentName = "Top Rival";

    myTaps = 0;
    opponentTaps = 0;
    subPhase = "match_preview";
  }

  function onTapGo(data: { durationMs: number; endsAt?: number }) {
    if (!isInMatch) return;
    subPhase = "tapping";
    myTaps = 0;
    opponentTaps = 0;
    startTimer(data.durationMs, data.endsAt);
  }

  function onTapConfirmed(data: { tapCount: number }) {
    // Authoritative tap count from server
    myTaps = data.tapCount;
  }

  function onTapCounts(data: TapSpeedCountsPayload) {
    if (data.matchId !== currentMatchId) return;
    const perspective = getTapSpeedPerspectiveCounts(me?.id, data);
    if (!perspective) return;
    opponentTaps = perspective.opponentTaps;
  }

  function onMatchEnd(data: TapSpeedCountsPayload) {
    isInMatch = false;
    clearTimer();
    // Sync final counts (handles both the 1v1 and multi `players[]` shapes)
    const mySessionId = me?.id ?? "";
    const counts = getTapSpeedPlayerCounts(data);
    const meCount = counts.find((c) => c.playerId === mySessionId);
    if (meCount) myTaps = Math.max(0, meCount.taps);
    const rivals = counts
      .filter((c) => c.playerId !== mySessionId)
      .sort((a, b) => b.taps - a.taps);
    if (rivals.length > 0) opponentTaps = Math.max(0, rivals[0].taps);
  }

  /** 3-player heats broadcast `tap_multi_result` (ids + standings) instead of
   * `tap_match_result`. Advancers win the heat; everyone else is eliminated. */
  function onMultiResult(data: {
    matchId: string;
    advancingIds: string[];
    standings: { playerId: string; taps: number }[];
  }) {
    subPhase = "match_result";
    isInMatch = false;
    clearTimer();
    resultForfeit = false;

    const mySessionId = me?.id ?? "";
    iWon = data.advancingIds.includes(mySessionId);

    const sorted = [...data.standings].sort((a, b) => b.taps - a.taps);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    resultWinnerName = first ? state.players.get(first.playerId)?.name ?? "Player" : "";
    resultLoserName = last ? state.players.get(last.playerId)?.name ?? "Player" : "";
    resultWinnerTaps = first?.taps ?? 0;
    resultLoserTaps = last?.taps ?? 0;
    resultDurationMs = matchDurationMs;

    if (!iWon) {
      if (eliminatedTimer) clearTimeout(eliminatedTimer);
      eliminatedTimer = setTimeout(() => {
        eliminatedTimer = null;
        if (subPhase === "match_result") {
          subPhase = "eliminated";
        }
      }, 4000);
    }
  }

  function onMatchResult(data: {
    matchId: string;
    winnerId: string;
    winnerName: string;
    loserId: string;
    loserName: string;
    winnerTaps: number;
    loserTaps: number;
    durationMs: number;
    forfeitedPlayerId?: string;
  }) {
    subPhase = "match_result";
    isInMatch = false;
    clearTimer();
    resultForfeit = !!data.forfeitedPlayerId;
    resultWinnerName = data.winnerName;
    resultLoserName = data.loserName;
    resultWinnerTaps = Math.max(0, data.winnerTaps);
    resultLoserTaps = Math.max(0, data.loserTaps);
    resultDurationMs = data.durationMs;

    const mySessionId = me?.id ?? "";
    iWon = data.winnerId === mySessionId;

    // If I lost, I'm eliminated
    if (data.loserId === mySessionId) {
      // Will show result first, then transition to eliminated
      if (eliminatedTimer) clearTimeout(eliminatedTimer);
      eliminatedTimer = setTimeout(() => {
        eliminatedTimer = null;
        if (subPhase === "match_result" && !iWon) {
          subPhase = "eliminated";
        }
      }, 4000);
    }
  }

  function onBracketAdvance(data: { newRound: number }) {
    bracketRound = data.newRound;
    if (me?.isEliminated) {
      subPhase = "eliminated";
    } else {
      subPhase = "bracket_advance";
    }
  }

  function onTournamentComplete(data: {
    championId: string;
    championName: string;
    runnerUpId: string;
    runnerUpName: string;
  }) {
    subPhase = "tournament_complete";
    championId = data.championId;
    championName = data.championName;
    runnerUpName = data.runnerUpName;
  }

  function onRoundSkipped(data: { reason: string }) {
    roundSkipped = true;
    skipReason = data.reason;
  }

  function onCountdown(data: { seconds: number }) {
    countdownValue = data.seconds;
    subPhase = "countdown";
    // Tick down the countdown locally
    if (countdownInterval) clearInterval(countdownInterval);
    countdownInterval = setInterval(() => {
      countdownValue--;
      if (countdownValue <= 0) {
        if (countdownInterval) {
          clearInterval(countdownInterval);
          countdownInterval = null;
        }
      }
    }, 1000);
  }

  // ── Lifecycle ───────────────────────────────────────────────────

  onMount(() => {
    unsubs = [
      room.onMessage("tap_bracket_init", onBracketInit),
      room.onMessage("tap_match_start", onMatchStart),
      room.onMessage("tap_multi_start", onMultiStart),
      room.onMessage("tap_countdown", onCountdown),
      room.onMessage("tap_go", onTapGo),
      room.onMessage("tap_confirmed", onTapConfirmed),
      room.onMessage("tap_counts", onTapCounts),
      room.onMessage("tap_match_end", onMatchEnd),
      room.onMessage("tap_match_result", onMatchResult),
      room.onMessage("tap_multi_result", onMultiResult),
      room.onMessage("tap_bracket_round_advance", onBracketAdvance),
      room.onMessage("tap_tournament_complete", onTournamentComplete),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
    // G03-1: after a refresh/reconnect the component remounts mid-bracket;
    // ask for the current heat (preview, countdown, live tapping, result…).
    requestRoundState(room);
  });

  onDestroy(() => {
    clearTimer();
    if (countdownInterval) clearInterval(countdownInterval);
    if (eliminatedTimer) clearTimeout(eliminatedTimer);
    // C9: deregister every room.onMessage handler so stale closures don't run
    // against destroyed state across playlist games / phase remounts.
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ─────────────────────────────────────────────────────

  $: timerDisplay = Math.ceil(timeRemaining);
  $: timerPct = matchDurationMs > 0 ? (1 - timeRemaining / (matchDurationMs / 1000)) * 100 : 0;
  $: isWinning = myTaps > opponentTaps;
  $: isTied = myTaps === opponentTaps;
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-6 p-6" style="--game-accent: #38bdf8; --game-accent-strong: #0ea5e9;" data-testid="tap-speed">

  {#if roundSkipped}
    <div class="text-center space-y-3">
      <h2 class="text-xl font-black text-yellow-400">Round Skipped</h2>
      <p class="text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting" || subPhase === "bracket_init"}
    <div class="text-center space-y-4">
      <h2 class="text-3xl font-black text-cyan-400">Tap Speed</h2>
      <p class="text-app-secondary">1v1 Bracket Tournament</p>
      {#if totalPlayers > 0}
        <p class="text-sm text-app-faint">{totalPlayers} players, {totalBracketRounds} rounds</p>
      {/if}
      <p class="text-app-muted text-sm">Waiting for your first match...</p>
    </div>

  {:else if subPhase === "match_preview"}
    <div class="text-center space-y-4">
      <p class="text-xs text-app-faint uppercase tracking-widest">Round {bracketRound}</p>
      {#if isInMatch}
        {#if isMultiHeat}
          <h2 class="text-2xl font-black text-cyan-400">Your Heat!</h2>
          <div class="flex flex-wrap justify-center gap-2">
            {#each multiPlayerNames as name}
              <span class="px-3 py-1 rounded-full bg-app-surface-alt border border-cyan-500/30 text-app-primary font-bold text-sm">{name}</span>
            {/each}
          </div>
          <p class="text-app-muted text-sm">Top {advancerCount} advance &mdash; get ready to tap!</p>
        {:else}
          <h2 class="text-2xl font-black text-cyan-400">Your Match!</h2>
          <div class="flex items-center gap-4">
            <div class="text-center">
              <p class="text-lg font-bold text-app-primary">{me?.name ?? "You"}</p>
            </div>
            <p class="text-2xl font-black text-app-faint">VS</p>
            <div class="text-center">
              <p class="text-lg font-bold text-app-primary">{opponentName}</p>
            </div>
          </div>
          <p class="text-app-muted text-sm">Get ready to tap!</p>
        {/if}
      {:else}
        <h2 class="text-xl font-bold text-app-muted">Spectating</h2>
        <p class="text-app-faint text-sm">Watch the TV for live action!</p>
      {/if}
    </div>

  {:else if subPhase === "countdown"}
    <div class="text-center space-y-6">
      <p class="text-xs text-app-faint uppercase tracking-widest">Round {bracketRound}</p>
      {#if isInMatch}
        <p class="text-lg text-app-secondary">{me?.name ?? "You"} <span class="text-app-faint">vs</span> {opponentName}</p>
        <p class="text-8xl font-black text-cyan-400 animate-pulse">{countdownValue > 0 ? countdownValue : 'GO!'}</p>
        <p class="text-sm text-app-muted">Get ready to tap!</p>
      {:else}
        <h2 class="text-xl font-bold text-app-muted">Spectating</h2>
        <p class="text-8xl font-black text-app-faint">{countdownValue > 0 ? countdownValue : 'GO!'}</p>
        <p class="text-app-faint text-sm">Watch the TV for live action!</p>
      {/if}
    </div>

  {:else if subPhase === "tapping"}
    <!-- Main tapping interface -->
    <div class="w-full max-w-sm text-center space-y-4">
      <!-- Timer bar -->
      <div class="w-full h-3 bg-app-surface-dim rounded-full overflow-hidden">
        <div
          class="h-full rounded-full transition-all duration-100
            {timeRemaining < 3 ? 'bg-red-500' : timeRemaining < 7 ? 'bg-yellow-500' : 'bg-cyan-500'}"
          style="width:{100 - timerPct}%"
        ></div>
      </div>
      <p
        class="text-4xl font-mono font-black {timeRemaining < 3 ? 'text-red-400' : 'text-app-primary'}"
        data-testid="tap-speed-timer"
      >
        {timerDisplay}
      </p>

      <!-- Score comparison -->
      <div class="flex justify-between items-center px-4">
        <div class="text-center">
          <p class="text-xs text-app-faint uppercase">You</p>
          <p
            class="text-3xl font-black {isWinning ? 'text-green-400' : isTied ? 'text-app-primary' : 'text-red-400'}"
            data-testid="tap-speed-my-count"
          >
            {myTaps}
          </p>
        </div>
        <p class="text-lg text-app-dim">vs</p>
        <div class="text-center">
          <p class="text-xs text-app-faint uppercase">{opponentName}</p>
          <p class="text-3xl font-black text-app-muted" data-testid="tap-speed-opponent-count">{opponentTaps}</p>
        </div>
      </div>

      <!-- TAP BUTTON -->
      <!-- svelte-ignore a11y-no-static-element-interactions -->
      <div
        class="w-full aspect-square max-w-[280px] mx-auto rounded-3xl flex items-center justify-center select-none
          bg-gradient-to-br from-cyan-500 to-blue-600 active:from-cyan-600 active:to-blue-700
          shadow-lg active:shadow-md active:scale-[0.97] transition-transform duration-75 cursor-pointer"
        on:touchstart|preventDefault={handleTap}
        on:mousedown={handleTap}
      >
        <div class="text-center pointer-events-none">
          <p class="text-6xl font-black text-white">{myTaps}</p>
          <p class="text-sm font-bold text-white/85 uppercase tracking-widest mt-2">TAP!</p>
        </div>
      </div>
    </div>

  {:else if subPhase === "match_result"}
    <div class="text-center space-y-4">
      <p class="text-xs text-app-faint uppercase tracking-widest">Match Result</p>
      {#if iWon}
        <h2 class="text-3xl font-black text-green-400">You Win!</h2>
      {:else}
        <h2 class="text-3xl font-black text-red-400">You Lost</h2>
      {/if}

      <div class="flex justify-center items-center gap-6">
        <div class="text-center">
          <p class="text-sm text-app-muted">{resultWinnerName}</p>
          <p class="text-4xl font-black text-green-400">{resultWinnerTaps}</p>
          <p class="text-xs text-app-faint">taps</p>
        </div>
        <p class="text-app-dim text-lg">vs</p>
        <div class="text-center">
          <p class="text-sm text-app-muted">{resultLoserName}</p>
          <p class="text-4xl font-black text-red-400">{resultLoserTaps}</p>
          <p class="text-xs text-app-faint">taps</p>
        </div>
      </div>

      <p class="text-sm text-app-faint">
        {#if resultForfeit}
          Decided by forfeit
        {:else}
          {(resultDurationMs / 1000).toFixed(1)}s match
        {/if}
      </p>
    </div>

  {:else if subPhase === "bracket_advance"}
    <div class="text-center space-y-4">
      <h2 class="text-2xl font-black text-cyan-400">Next Round!</h2>
      <p class="text-app-secondary">Round {bracketRound} starting...</p>
      <p class="text-sm text-app-faint">Get ready for your next match!</p>
    </div>

  {:else if subPhase === "eliminated"}
    <div class="text-center space-y-4">
      <h2 class="text-2xl font-black text-app-muted">Eliminated</h2>
      <p class="text-app-faint">Watch the remaining matches on TV!</p>
      <p class="text-sm text-app-dim">Your score: {me?.score ?? 0}</p>
    </div>

  {:else if subPhase === "tournament_complete"}
    <div class="text-center space-y-4">
      <p class="text-xs text-app-faint uppercase tracking-widest">Champion</p>
      <h2 class="text-4xl font-black text-yellow-400">{championName}</h2>
      {#if runnerUpName}
        <p class="text-app-muted">Runner-up: {runnerUpName}</p>
      {/if}
      {#if championId === me?.id}
        <p class="text-2xl text-yellow-300 font-bold">That's you!</p>
      {/if}
      <p class="text-sm text-app-faint">Your final score: {me?.score ?? 0}</p>
    </div>
  {/if}
</div>
