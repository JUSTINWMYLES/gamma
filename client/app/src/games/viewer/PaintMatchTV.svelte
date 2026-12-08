<script lang="ts">
  /**
   * Paint Match — TV / Viewer component.
   *
   * Displays the target colour prominently, a countdown timer,
   * a submission progress bar, and the round results with rankings.
   *
   * Listens for:
   *   "color_target"   — { roundId, targetRGB: [r,g,b] }
   *   "submit_count"   — { submitted, total }
   *   "round_results"  — { roundId, targetRGB, rankings: [...] }
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  // ── State ──────────────────────────────────────────────────────
  let targetRGB: [number, number, number] | null = null;
  let submitCount = 0;
  let totalPlayers = 0;
  let showResults = false;
  let rankings: Array<{
    playerId: string;
    mixRGB: [number, number, number];
    distance: number;
    score: number;
    rank: number;
    noPaint?: boolean;
  }> = [];

  $: resultsCompact = rankings.length > 8;
  $: resultsCols = rankings.length <= 4 ? Math.max(1, rankings.length) : resultsCompact ? 8 : 4;

  // ── Timer ──────────────────────────────────────────────────────
  let timeLeft = 0;
  let timerInterval: ReturnType<typeof setInterval>;

  function getPlayerName(playerId: string): string {
    const player = state.players.get(playerId);
    return player?.name ?? playerId.slice(0, 6);
  }

  onMount(() => {
    timerInterval = setInterval(() => {
      const elapsed = (Date.now() - state.phaseStartedAt) / 1000;
      timeLeft = Math.max(0, state.roundDurationSecs - elapsed);
    }, 200);

    // GX-02: displays never send messages. If this TV (re)joined mid-round,
    // the server pushes the round snapshot (target colour, submit count,
    // results) to it shortly after it joins — handled by the listeners below.

    unsubs.push(room.onMessage("color_target", (msg: { roundId: number; targetRGB: [number, number, number] }) => {
      targetRGB = msg.targetRGB;
      showResults = false;
      rankings = [];
      submitCount = 0;
    }));

    unsubs.push(room.onMessage("submit_count", (msg: { submitted: number; total: number }) => {
      submitCount = msg.submitted;
      totalPlayers = msg.total;
    }));

    unsubs.push(room.onMessage("round_results", (msg: {
      roundId: number;
      targetRGB: [number, number, number];
      rankings: typeof rankings;
    }) => {
      rankings = msg.rankings;
      if (msg.targetRGB) targetRGB = msg.targetRGB;
      showResults = true;
    }));

    return () => {
      clearInterval(timerInterval);
    };
  });

  onDestroy(() => {
    clearInterval(timerInterval);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });
</script>

<div class="flex-1 min-h-0 overflow-hidden flex flex-col bg-app-base" data-testid="paint-match-tv" style="--game-accent: #f472b6; --game-accent-strong: #ec4899;">
  {#if showResults && rankings.length > 0}
    <!-- ── Results reveal ───────────────────────────────────────── -->
    <!-- A TV can't scroll: the target sits beside the cards, which go four
         across up to eight players and eight across (compact) beyond that.
         Flex-wrapped 140 px cards ran to four rows for 16 players. -->
    <div class="flex-1 min-h-0 flex items-center justify-center gap-[4vw] px-8 py-[4vh]">
      <!-- Target colour reference -->
      <div class="flex flex-none flex-col items-center gap-[2vh] text-center">
        <p class="text-sm text-app-muted uppercase tracking-widest">Target Colour</p>
        <div
          class="h-[22vh] w-[22vh] rounded-2xl border-4 border-amber-500 shadow-2xl"
          style="background:rgb({targetRGB?.[0] ?? 0},{targetRGB?.[1] ?? 0},{targetRGB?.[2] ?? 0})"
        ></div>
        <p class="text-2xl font-black text-app-primary">Round {state.currentRound} Results</p>
      </div>

      <!-- Rankings grid -->
      <div class="grid min-w-0 max-w-5xl flex-1 {resultsCompact ? 'gap-2' : 'gap-4'}" style="grid-template-columns: repeat({resultsCols}, minmax(0, 1fr));">
        {#each rankings as result}
          {@const player = state.players.get(result.playerId)}
          <div
            class="flex min-w-0 flex-col items-center rounded-xl bg-app-surface border {resultsCompact ? 'gap-1 p-2' : 'gap-2 p-4'}
              {result.rank === 1 ? 'border-amber-500 ring-2 ring-amber-500/30' :
               result.rank === 2 ? 'border-app' :
               result.rank === 3 ? 'border-amber-800' : 'border-app'}"
          >
            <!-- Rank badge -->
            <span
              class="font-black {resultsCompact ? 'text-lg' : 'text-2xl'}
                {result.rank === 1 ? 'text-amber-400' :
                 result.rank === 2 ? 'text-app-secondary' :
                 result.rank === 3 ? 'text-amber-700' : 'text-app-faint'}"
            >
              #{result.rank}
            </span>

            <!-- Player name -->
            <div class="flex w-full min-w-0 items-center justify-center gap-1.5">
              {#if player}<PlayerIcon player={player} size={resultsCompact ? 18 : 24} />{/if}
              <p class="min-w-0 truncate font-bold text-app-primary {resultsCompact ? 'text-xs' : 'text-sm'}">
                {getPlayerName(result.playerId)}
              </p>
            </div>

            <!-- Colour swatch -->
            <div
              class="rounded-lg border-2 border-app {resultsCompact ? 'h-11 w-11' : 'h-16 w-16'}"
              style="background:rgb({result.mixRGB[0]},{result.mixRGB[1]},{result.mixRGB[2]})"
            ></div>

            <!-- Score & distance -->
            <p class="font-black text-amber-400 {resultsCompact ? 'text-base' : 'text-xl'}">+{result.score}</p>
            <p class="truncate text-xs text-app-faint">{result.noPaint ? "no paint" : `${resultsCompact ? "Δ" : "distance: "}${Math.round(result.distance * 10) / 10}`}</p>
          </div>
        {/each}
      </div>
    </div>

  {:else if targetRGB}
    <!-- ── Target colour display ────────────────────────────────── -->
    <!-- Sized to the screen height: a fixed 320 px swatch pushed the timer
         under the music credit on a 540p TV. -->
    <div class="flex-1 min-h-0 flex flex-col items-center justify-center gap-[2.5vh] px-8 py-[4vh]">
      <p class="text-sm text-app-muted uppercase tracking-widest">Match This Colour</p>

      <!-- Giant target swatch -->
      <div
        class="h-[min(20rem,42vh)] w-[min(20rem,42vh)] rounded-3xl border-4 border-white/20 shadow-2xl transition-colors"
        style="background:rgb({targetRGB[0]},{targetRGB[1]},{targetRGB[2]})"
        data-testid="tv-target-swatch"
      ></div>

      <!-- RGB value -->
      <p class="text-sm font-mono text-app-faint">
        RGB({targetRGB[0]}, {targetRGB[1]}, {targetRGB[2]})
      </p>

      <!-- Timer -->
      <p
        class="text-[clamp(2.5rem,9vh,3.75rem)] leading-none font-black font-mono {timeLeft < 10 ? 'text-red-400' : 'text-app-primary'}"
        data-testid="tv-timer"
      >{Math.ceil(timeLeft)}</p>

      <!-- Submit progress -->
      <div class="flex items-center gap-3">
        <div class="w-48 h-3 bg-app-surface-alt rounded-full overflow-hidden">
          <div
            class="h-full bg-green-500 rounded-full transition-all"
            style="width:{totalPlayers > 0 ? (submitCount / totalPlayers) * 100 : 0}%"
          ></div>
        </div>
        <span class="text-sm text-app-muted">{submitCount}/{totalPlayers} submitted</span>
      </div>

      <p class="text-xs text-app-faint">{getRoundProgressLabel(state)}</p>
    </div>

  {:else}
    <!-- ── Waiting ──────────────────────────────────────────────── -->
    <div class="flex-1 flex items-center justify-center">
      <p class="text-2xl text-app-faint animate-pulse">Preparing colours...</p>
    </div>
  {/if}
</div>
