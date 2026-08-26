<script lang="ts">
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getRoundLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import { displayRank } from "../../lib/ranking";
  export let state: RoomState;
  export let sortedPlayers: PlayerState[];

  const TV_STANDINGS_LIMIT = 5;

  $: roundLabel = getRoundLabel(state);
  $: topPlayers = sortedPlayers.slice(0, TV_STANDINGS_LIMIT);
  // C34: mirror the player screen's isLastRound derivation — after the final
  // round the server is about to enter game_over, so don't promise another
  // round at the payoff moment.
  $: isLastRound = !state.isPracticeRound && state.currentRound >= state.gameConfig.roundCount;
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-8 p-10" data-testid="round-end-screen">
  <h2 class="text-4xl font-black text-indigo-400">{roundLabel} Complete!</h2>
  <div class="w-full max-w-md space-y-2">
    {#each topPlayers as p, i}
      <div class="flex items-center gap-4 bg-app-surface-alt rounded-xl px-6 py-3">
        <span class="text-2xl font-black text-app-faint">#{displayRank(sortedPlayers, i)}</span>
        <PlayerIcon player={p} size={32} />
        <span class="flex-1 font-semibold {p.isEliminated ? 'line-through text-app-faint' : ''}">{p.name}</span>
        <span class="font-mono text-xl text-indigo-300">{p.score}</span>
      </div>
    {/each}
  </div>
  {#if sortedPlayers.length > TV_STANDINGS_LIMIT}
    <p class="text-sm text-app-faint">Top 5 on TV — full standings are available on players' phones.</p>
  {/if}
  {#if isLastRound}
    <p class="text-yellow-400 font-bold text-lg">That's the last round — final scores coming up!</p>
  {:else}
    <p class="text-app-muted animate-pulse">Next round starting soon...</p>
  {/if}
</div>
