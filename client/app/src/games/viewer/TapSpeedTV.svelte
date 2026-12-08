<script lang="ts">
  /**
   * TV game component for "Tap Speed" (registry-03).
   *
   * Displays the bracket visualization, live match counts, and results.
   *
   * Server messages listened:
   *   tap_bracket_init, tap_match_start,
   *   tap_counts, tap_match_timer_start,
   *   tap_match_end, tap_match_result,
   *   tap_bracket_round_advance, tap_tournament_complete, round_skipped
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import { getTapSpeedTimeRemainingSecs } from "../tapSpeedRealtime";
  import type { TapSpeedCountsPayload } from "../tapSpeedRealtime";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── Sub-phase state ──────────────────────────────────────────────

  type SubPhase =
    | "waiting"
    | "bracket_overview"
    | "match_preview"
    | "countdown"
    | "match_live"
    | "match_result"
    | "bracket_advance"
    | "tournament_complete";

  let subPhase: SubPhase = "waiting";

  // ── Bracket info ─────────────────────────────────────────────────

  let totalPlayers = 0;
  let totalBracketRounds = 0;

  // ── Live match ───────────────────────────────────────────────────

  let matchId = "";
  let player1Name = "";
  let player2Name = "";
  let player1Taps = 0;
  let player2Taps = 0;
  let currentBracketRound = 0;
  let timeRemaining = 0;
  let matchDurationMs = 0;
  let matchEndsAt = 0;
  let timerInterval: ReturnType<typeof setInterval> | null = null;

  // ── Multi-heat (3-player) state ──────────────────────────────────

  interface MultiPlayer {
    id: string;
    name: string;
  }
  let isMultiHeat = false;
  let advancerCount = 0;
  let multiPlayers: MultiPlayer[] = [];
  let multiCounts: { playerId: string; taps: number }[] = [];
  let multiAdvancingIds: string[] = [];

  // ── Match result ─────────────────────────────────────────────────

  let resultWinnerName = "";
  let resultLoserName = "";
  let resultWinnerTaps = 0;
  let resultLoserTaps = 0;
  let resultDurationSecs = 0;
  let resultForfeit = false;

  // ── Tournament ───────────────────────────────────────────────────

  let championId = "";
  let championName = "";
  let runnerUpName = "";

  // ── Match history ────────────────────────────────────────────────

  interface MatchRecord {
    matchId: string;
    winnerName: string;
    loserName: string;
    winnerTaps: number;
    loserTaps: number;
    bracketRound: number;
  }
  let matchHistory: MatchRecord[] = [];

  // ── Round skipped ────────────────────────────────────────────────

  let roundSkipped = false;
  let skipReason = "";

  // ── Countdown ──────────────────────────────────────────────────

  let countdownValue = 0;
  let countdownInterval: ReturnType<typeof setInterval> | null = null;

  // ── Timer ───────────────────────────────────────────────────────

  function startTimer() {
    clearTimer();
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
    subPhase = "bracket_overview";
    totalPlayers = data.totalPlayers;
    // Server broadcasts `totalWaves`; previously the client read `totalRounds`
    // and rendered "undefined rounds" in the bracket banner.
    totalBracketRounds = data.totalWaves;
    matchHistory = [];
  }

  function onMatchStart(data: {
    matchId: string;
    player1Id: string;
    player1Name: string;
    player2Id: string;
    player2Name: string;
    bracketRound: number;
  }) {
    subPhase = "match_preview";
    matchId = data.matchId;
    isMultiHeat = false;
    advancerCount = 0;
    multiPlayers = [];
    multiCounts = [];
    player1Name = data.player1Name;
    player2Name = data.player2Name;
    player1Taps = 0;
    player2Taps = 0;
    currentBracketRound = data.bracketRound;
  }

  /** 3-player heats broadcast `tap_multi_start` with a player list. */
  function onMultiStart(data: {
    matchId: string;
    playerIds: string[];
    playerNames: string[];
    advancerCount: number;
    bracketRound: number;
  }) {
    subPhase = "match_preview";
    matchId = data.matchId;
    isMultiHeat = true;
    advancerCount = data.advancerCount;
    multiPlayers = data.playerIds.map((id, i) => ({
      id,
      name: data.playerNames[i] ?? "Unknown",
    }));
    multiCounts = data.playerIds.map((id) => ({ playerId: id, taps: 0 }));
    multiAdvancingIds = [];
    player1Taps = 0;
    player2Taps = 0;
    currentBracketRound = data.bracketRound;
  }

  function onMatchTimerStart(data: {
    matchId: string;
    durationMs: number;
    endsAt: number;
  }) {
    subPhase = "match_live";
    matchDurationMs = data.durationMs;
    matchEndsAt = data.endsAt;
    timeRemaining = data.durationMs / 1000;
    startTimer();
  }

  function onTapCounts(data: TapSpeedCountsPayload) {
    if (data.matchId !== matchId) return;
    if (data.players) {
      multiCounts = data.players.map((p) => ({ playerId: p.playerId, taps: p.taps }));
      return;
    }
    player1Taps = data.player1Taps ?? 0;
    player2Taps = data.player2Taps ?? 0;
  }

  function onMatchEnd(data: TapSpeedCountsPayload) {
    clearTimer();
    if (data.players) {
      multiCounts = data.players.map((p) => ({ playerId: p.playerId, taps: p.taps }));
      return;
    }
    player1Taps = data.player1Taps ?? 0;
    player2Taps = data.player2Taps ?? 0;
  }

  /** 3-player heats broadcast `tap_multi_result` with advancing ids + a full
   * standings list so the TV can show who advanced and by how much. */
  function onMultiResult(data: {
    matchId: string;
    advancingIds: string[];
    standings: { playerId: string; taps: number }[];
  }) {
    subPhase = "match_result";
    clearTimer();
    resultForfeit = false;
    multiAdvancingIds = data.advancingIds;
    multiCounts = data.standings.map((s) => ({ playerId: s.playerId, taps: s.taps }));

    const sorted = [...data.standings].sort((a, b) => b.taps - a.taps);
    const top = sorted[0];
    const bottom = sorted[sorted.length - 1];
    const nameOf = (id: string) => multiPlayers.find((p) => p.id === id)?.name ?? "Unknown";
    // A resync (GX-02) can replay the same result — keep history idempotent.
    if (top && bottom && !matchHistory.some((m) => m.matchId === data.matchId)) {
      matchHistory = [...matchHistory, {
        matchId: data.matchId,
        winnerName: nameOf(top.playerId),
        loserName: nameOf(bottom.playerId),
        winnerTaps: top.taps,
        loserTaps: bottom.taps,
        bracketRound: currentBracketRound,
      }];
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
    clearTimer();
    resultWinnerName = data.winnerName;
    resultLoserName = data.loserName;
    resultWinnerTaps = data.winnerTaps;
    resultLoserTaps = data.loserTaps;
    resultDurationSecs = data.durationMs / 1000;
    resultForfeit = !!data.forfeitedPlayerId;

    // A resync (GX-02) can replay the same result — keep history idempotent.
    if (matchHistory.some((m) => m.matchId === data.matchId)) return;
    matchHistory = [...matchHistory, {
      matchId: data.matchId,
      winnerName: data.winnerName,
      loserName: data.loserName,
      winnerTaps: data.winnerTaps,
      loserTaps: data.loserTaps,
      bracketRound: currentBracketRound,
    }];
  }

  function onBracketAdvance(data: { newRound: number }) {
    subPhase = "bracket_advance";
    currentBracketRound = data.newRound;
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
      room.onMessage("tap_match_timer_start", onMatchTimerStart),
      room.onMessage("tap_counts", onTapCounts),
      room.onMessage("tap_match_end", onMatchEnd),
      room.onMessage("tap_match_result", onMatchResult),
      room.onMessage("tap_multi_result", onMultiResult),
      room.onMessage("tap_bracket_round_advance", onBracketAdvance),
      room.onMessage("tap_tournament_complete", onTournamentComplete),
      room.onMessage("round_skipped", onRoundSkipped),
    ];
  });

  onDestroy(() => {
    clearTimer();
    if (countdownInterval) clearInterval(countdownInterval);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  // ── Derived ─────────────────────────────────────────────────────

  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: timerDisplay = Math.ceil(timeRemaining);
  $: timerPct = matchDurationMs > 0 ? (1 - timeRemaining / (matchDurationMs / 1000)) * 100 : 0;
  $: p1Leading = player1Taps > player2Taps;
  $: p2Leading = player2Taps > player1Taps;
  $: maxTaps = Math.max(player1Taps, player2Taps, 1);
  $: multiTapById = new Map(multiCounts.map((c) => [c.playerId, c.taps]));
  $: multiMaxTaps = Math.max(1, ...multiCounts.map((c) => c.taps));
  $: multiSorted = [...multiPlayers]
    .map((mp) => ({ ...mp, taps: multiTapById.get(mp.id) ?? 0 }))
    .sort((a, b) => b.taps - a.taps);
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-8 p-10" style="--game-accent: #38bdf8; --game-accent-strong: #0ea5e9;" data-testid="tap-speed-tv">

  <!-- Title bar -->
  <p class="text-sm text-app-muted uppercase tracking-widest">
    Tap Speed &mdash; Bracket Tournament
  </p>

  {#if roundSkipped}
    <div class="text-center space-y-4">
      <h1 class="text-3xl font-black text-yellow-400">Round Skipped</h1>
      <p class="text-xl text-app-secondary">{skipReason}</p>
    </div>

  {:else if subPhase === "waiting" || subPhase === "bracket_overview"}
    <div class="text-center space-y-6">
      <h1 class="text-5xl font-black text-cyan-400">Tap Speed</h1>
      <p class="text-2xl text-app-secondary">1v1 Bracket Tournament</p>
      {#if totalPlayers > 0}
        <p class="text-lg text-app-muted">
          {totalPlayers} players &bull; {totalBracketRounds} elimination rounds
        </p>
      {/if}

        <!-- Player roster -->
        <div class="flex gap-3 justify-center flex-wrap">
          {#each sortedPlayers as p}
            <div class="px-4 py-2 bg-app-surface-alt rounded-lg text-center flex items-center gap-2">
              <PlayerIcon player={p} size={24} />
              <p class="font-semibold text-app-primary">{p.name}</p>
            </div>
          {/each}
        </div>
    </div>

  {:else if subPhase === "match_preview"}
    <!-- Match announcement -->
    <div class="text-center space-y-8 w-full max-w-3xl">
      <p class="text-sm text-app-faint uppercase tracking-widest">
        Round {currentBracketRound} &mdash; {isMultiHeat ? `Next Heat (top ${advancerCount} advance)` : "Next Match"}
      </p>

      {#if isMultiHeat}
        <div class="flex items-center justify-center gap-8">
          {#each multiPlayers as mp, i}
            <div class="text-center space-y-2">
              <div
                class="w-20 h-20 rounded-full border-4 flex items-center justify-center
                  {i === 0 ? 'bg-cyan-900 border-cyan-500' : i === 1 ? 'bg-orange-900 border-orange-500' : 'bg-purple-900 border-purple-500'}"
              >
                <span class="text-2xl font-black {i === 0 ? 'text-cyan-300' : i === 1 ? 'text-orange-300' : 'text-purple-300'}">
                  {mp.name.charAt(0).toUpperCase()}
                </span>
              </div>
              <p class="text-lg font-bold text-app-primary">{mp.name}</p>
            </div>
            {#if i < multiPlayers.length - 1}
              <p class="text-3xl font-black text-app-faint">VS</p>
            {/if}
          {/each}
        </div>
      {:else}
        <div class="flex items-center justify-center gap-12">
          <div class="text-center space-y-2">
            <div class="w-24 h-24 rounded-full bg-cyan-900 border-4 border-cyan-500 flex items-center justify-center">
              <span class="text-3xl font-black text-cyan-300">
                {player1Name.charAt(0).toUpperCase()}
              </span>
            </div>
            <p class="text-xl font-bold text-app-primary">{player1Name}</p>
          </div>

          <div class="text-center">
            <p class="text-5xl font-black text-app-faint">VS</p>
          </div>

          <div class="text-center space-y-2">
            <div class="w-24 h-24 rounded-full bg-orange-900 border-4 border-orange-500 flex items-center justify-center">
              <span class="text-3xl font-black text-orange-300">
                {player2Name.charAt(0).toUpperCase()}
              </span>
            </div>
            <p class="text-xl font-bold text-app-primary">{player2Name}</p>
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "countdown"}
    <!-- Countdown before match -->
    <div class="text-center space-y-8 w-full max-w-3xl">
      <p class="text-sm text-app-faint uppercase tracking-widest">
        Round {currentBracketRound}
      </p>

      {#if isMultiHeat}
        <div class="flex items-center justify-center gap-8">
          {#each multiPlayers as mp, i}
            <div class="text-center space-y-2">
              <div
                class="w-20 h-20 rounded-full border-4 flex items-center justify-center
                  {i === 0 ? 'bg-cyan-900 border-cyan-500' : i === 1 ? 'bg-orange-900 border-orange-500' : 'bg-purple-900 border-purple-500'}"
              >
                <span class="text-2xl font-black {i === 0 ? 'text-cyan-300' : i === 1 ? 'text-orange-300' : 'text-purple-300'}">
                  {mp.name.charAt(0).toUpperCase()}
                </span>
              </div>
              <p class="text-lg font-bold text-app-primary">{mp.name}</p>
            </div>
          {/each}
        </div>
        <p class="text-9xl font-black {countdownValue > 0 ? 'text-cyan-400 animate-pulse' : 'text-green-400'}">{countdownValue > 0 ? countdownValue : 'GO!'}</p>
      {:else}
        <div class="flex items-center justify-center gap-12">
          <div class="text-center space-y-2">
            <div class="w-24 h-24 rounded-full bg-cyan-900 border-4 border-cyan-500 flex items-center justify-center">
              <span class="text-3xl font-black text-cyan-300">
                {player1Name.charAt(0).toUpperCase()}
              </span>
            </div>
            <p class="text-xl font-bold text-app-primary">{player1Name}</p>
          </div>

          <div class="text-center">
            <p class="text-9xl font-black {countdownValue > 0 ? 'text-cyan-400 animate-pulse' : 'text-green-400'}">{countdownValue > 0 ? countdownValue : 'GO!'}</p>
          </div>

          <div class="text-center space-y-2">
            <div class="w-24 h-24 rounded-full bg-orange-900 border-4 border-orange-500 flex items-center justify-center">
              <span class="text-3xl font-black text-orange-300">
                {player2Name.charAt(0).toUpperCase()}
              </span>
            </div>
            <p class="text-xl font-bold text-app-primary">{player2Name}</p>
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "match_live"}
    <!-- Live match view -->
    <div class="w-full max-w-4xl space-y-6">
      <!-- Timer -->
      <div class="text-center">
        <p
          class="text-8xl font-mono font-black {timeRemaining < 3 ? 'text-red-400 animate-pulse' : 'text-app-primary'}"
          data-testid="tap-speed-tv-timer"
        >
          {timerDisplay}
        </p>
        <div class="w-full h-3 bg-app-surface-dim rounded-full overflow-hidden mt-4">
          <div
            class="h-full rounded-full transition-all duration-100
              {timeRemaining < 3 ? 'bg-red-500' : timeRemaining < 7 ? 'bg-yellow-500' : 'bg-cyan-500'}"
            style="width:{100 - timerPct}%"
          ></div>
        </div>
      </div>

      <!-- Tap battle visualization -->
      {#if isMultiHeat}
        <div class="flex items-end justify-center gap-6">
          {#each multiSorted as mp, i}
            <div class="flex-1 text-center space-y-3 max-w-[200px]">
              <p class="text-lg font-bold {i === 0 ? 'text-cyan-400' : 'text-app-primary'} truncate">{mp.name}</p>
              <div class="relative h-64 bg-app-surface-alt rounded-xl overflow-hidden mx-auto w-full">
                <div
                  class="absolute bottom-0 left-0 right-0 rounded-t-lg transition-all duration-150
                    {i === 0 ? 'bg-gradient-to-t from-cyan-600 to-cyan-400' : i === 1 ? 'bg-gradient-to-t from-orange-600 to-orange-400' : 'bg-gradient-to-t from-purple-600 to-purple-400'}"
                  style="height:{multiMaxTaps > 0 ? (mp.taps / multiMaxTaps) * 100 : 0}%"
                ></div>
                <div class="absolute inset-0 flex items-center justify-center">
                  <span class="text-5xl font-black text-app-primary drop-shadow-lg">{mp.taps}</span>
                </div>
              </div>
            </div>
          {/each}
        </div>
      {:else}
        <div class="flex items-end justify-center gap-8">
          <!-- Player 1 -->
          <div class="flex-1 text-center space-y-3">
            <p class="text-lg font-bold {p1Leading ? 'text-cyan-400' : 'text-app-primary'}">{player1Name}</p>
            <div class="relative h-64 bg-app-surface-alt rounded-xl overflow-hidden mx-auto w-full max-w-[200px]">
              <div
                class="absolute bottom-0 left-0 right-0 rounded-t-lg transition-all duration-150
                  {p1Leading ? 'bg-gradient-to-t from-cyan-600 to-cyan-400' : 'bg-gradient-to-t from-gray-600 to-gray-500'}"
                 style="height:{(player1Taps / maxTaps) * 100}%"
                 data-testid="tap-speed-tv-player1-bar"
               ></div>
              <div class="absolute inset-0 flex items-center justify-center">
                 <span class="text-5xl font-black text-app-primary drop-shadow-lg" data-testid="tap-speed-tv-player1-count">{player1Taps}</span>
               </div>
            </div>
          </div>

          <!-- VS -->
          <div class="flex-shrink-0 pb-32">
            <p class="text-2xl font-black text-app-dim">VS</p>
          </div>

          <!-- Player 2 -->
          <div class="flex-1 text-center space-y-3">
            <p class="text-lg font-bold {p2Leading ? 'text-orange-400' : 'text-app-primary'}">{player2Name}</p>
            <div class="relative h-64 bg-app-surface-alt rounded-xl overflow-hidden mx-auto w-full max-w-[200px]">
              <div
                class="absolute bottom-0 left-0 right-0 rounded-t-lg transition-all duration-150
                  {p2Leading ? 'bg-gradient-to-t from-orange-600 to-orange-400' : 'bg-gradient-to-t from-gray-600 to-gray-500'}"
                 style="height:{(player2Taps / maxTaps) * 100}%"
                 data-testid="tap-speed-tv-player2-bar"
               ></div>
              <div class="absolute inset-0 flex items-center justify-center">
                 <span class="text-5xl font-black text-app-primary drop-shadow-lg" data-testid="tap-speed-tv-player2-count">{player2Taps}</span>
               </div>
            </div>
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "match_result"}
    <!-- Match result -->
    <div class="text-center space-y-6 w-full max-w-3xl">
      {#if isMultiHeat}
        <h1 class="text-4xl font-black text-cyan-400">Heat Complete!</h1>
        <div class="flex items-end justify-center gap-6">
          {#each multiSorted as mp, i}
            <div class="text-center space-y-2">
              <p class="text-3xl font-black {multiAdvancingIds.includes(mp.id) ? 'text-green-400' : 'text-red-400'}">{mp.taps}</p>
              <p class="text-sm text-app-faint">taps</p>
              <p class="text-xl font-bold text-app-primary truncate max-w-[180px]">{mp.name}</p>
              {#if multiAdvancingIds.includes(mp.id)}
                <p class="text-xs font-bold text-green-400 uppercase tracking-widest">Advances</p>
              {:else}
                <p class="text-xs font-bold text-red-400 uppercase tracking-widest">Eliminated</p>
              {/if}
            </div>
            {#if i < multiSorted.length - 1}
              <p class="text-2xl text-app-dim pb-8">vs</p>
            {/if}
          {/each}
        </div>
      {:else}
        <h1 class="text-4xl font-black text-green-400">{resultWinnerName} Wins!</h1>

        <div class="flex items-center justify-center gap-12">
          <div class="text-center space-y-1">
            <p class="text-sm text-green-400 uppercase tracking-widest">Winner</p>
            <p class="text-xl font-bold text-app-primary">{resultWinnerName}</p>
            <p class="text-5xl font-black text-green-400">{resultWinnerTaps}</p>
            <p class="text-xs text-app-faint">taps</p>
          </div>

          <p class="text-2xl text-app-dim">vs</p>

          <div class="text-center space-y-1">
            <p class="text-sm text-red-400 uppercase tracking-widest">Eliminated</p>
            <p class="text-xl font-bold text-app-muted">{resultLoserName}</p>
            <p class="text-5xl font-black text-red-400">{resultLoserTaps}</p>
            <p class="text-xs text-app-faint">taps</p>
          </div>
        </div>
      {/if}

      <p class="text-app-faint">{resultForfeit ? "Won by forfeit" : `${resultDurationSecs.toFixed(1)}s match`}</p>

      <!-- Recent match history -->
      {#if matchHistory.length > 1}
        <div class="bg-app-surface-alt rounded-xl p-4 max-w-md mx-auto">
          <p class="text-xs text-app-muted uppercase tracking-widest mb-2">Match History</p>
          <div class="space-y-1">
            {#each matchHistory as m, i}
              <div class="flex items-center gap-2 text-sm">
                <span class="w-5 text-app-faint font-mono">{i + 1}.</span>
                <span class="flex-1 text-app-primary font-semibold">{m.winnerName}</span>
                <span class="text-green-400 font-mono">{m.winnerTaps}</span>
                <span class="text-app-dim">-</span>
                <span class="text-red-400 font-mono">{m.loserTaps}</span>
                <span class="flex-1 text-right text-app-muted">{m.loserName}</span>
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "bracket_advance"}
    <div class="text-center space-y-6">
      <h1 class="text-4xl font-black text-cyan-400">Round {currentBracketRound}!</h1>
      <p class="text-xl text-app-secondary">Next round of matches starting...</p>

      <!-- Remaining players -->
      <div class="flex gap-3 justify-center flex-wrap">
        {#each sortedPlayers.filter(p => !p.isEliminated) as p}
          <div class="px-4 py-2 bg-cyan-900 border border-cyan-600 rounded-lg text-center flex items-center gap-2">
            <PlayerIcon player={p} size={24} />
            <p class="font-semibold text-app-primary">{p.name}</p>
            <p class="text-xs text-cyan-400">{p.score} pts</p>
          </div>
        {/each}
      </div>

      <!-- Eliminated players -->
      {#if sortedPlayers.filter(p => p.isEliminated).length > 0}
        <div>
          <p class="text-xs text-app-faint uppercase tracking-widest mb-2">Eliminated</p>
          <div class="flex gap-2 justify-center flex-wrap">
            {#each sortedPlayers.filter(p => p.isEliminated) as p}
              <div class="px-3 py-1 bg-app-surface-alt rounded-lg text-app-faint text-sm flex items-center gap-2">
                <PlayerIcon player={p} size={18} />
                <span>{p.name}</span>
              </div>
            {/each}
          </div>
        </div>
      {/if}
    </div>

  {:else if subPhase === "tournament_complete"}
    <div class="text-center space-y-8 w-full max-w-3xl">
      <p class="text-sm text-yellow-400 uppercase tracking-widest">Tournament Complete</p>
      <h1 class="text-6xl font-black text-yellow-400">{championName}</h1>
      <p class="text-2xl text-app-secondary">is the Champion!</p>

      {#if runnerUpName}
        <p class="text-lg text-app-muted">Runner-up: <span class="text-app-primary font-bold">{runnerUpName}</span></p>
      {/if}

      <!-- Final match history -->
      {#if matchHistory.length > 0}
        <div class="bg-app-surface-alt rounded-xl p-6 max-w-lg mx-auto">
          <p class="text-xs text-app-muted uppercase tracking-widest mb-3">All Matches</p>
          <div class="space-y-1">
            {#each matchHistory as m, i}
              <div class="flex items-center gap-2 text-sm">
                <span class="w-5 text-app-faint font-mono">{i + 1}.</span>
                <span class="flex-1 text-app-primary font-semibold">{m.winnerName}</span>
                <span class="text-green-400 font-mono">{m.winnerTaps}</span>
                <span class="text-app-dim">-</span>
                <span class="text-red-400 font-mono">{m.loserTaps}</span>
                <span class="flex-1 text-right text-app-muted">{m.loserName}</span>
              </div>
            {/each}
          </div>
        </div>
      {/if}

      <!-- Final standings -->
      <div class="bg-app-surface-alt rounded-xl p-6 max-w-lg mx-auto">
        <p class="text-xs text-app-muted uppercase tracking-widest mb-3">Final Standings</p>
        <div class="space-y-1">
          {#each sortedPlayers as p, i}
            <div class="flex items-center gap-3">
              <span class="w-6 text-center text-app-faint font-mono text-sm">{i + 1}.</span>
              <PlayerIcon player={p} size={24} />
              <span class="flex-1 truncate font-semibold {p.id === championId ? 'text-yellow-400' : 'text-app-primary'}">
                {p.name}
                {#if p.id === championId}
                  <span class="text-yellow-400 text-xs ml-1">Champion</span>
                {/if}
              </span>
              <span class="font-mono text-lg font-bold text-app-primary">{p.score}</span>
            </div>
          {/each}
        </div>
      </div>
    </div>
  {/if}
</div>
