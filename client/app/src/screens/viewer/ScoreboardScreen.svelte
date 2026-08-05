<script lang="ts">
  import type { PlayerState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  export let sortedPlayers: PlayerState[];

  const TV_STANDINGS_LIMIT = 5;

  // Compute display rank that handles ties (same score = same rank)
  function displayRank(index: number, players: PlayerState[]): string {
    if (index === 0) return ['🥇','🥈','🥉'][0];
    if (players[index].score === players[index - 1].score) {
      // same score as previous — find their rank
      let rank = index;
      while (rank > 0 && players[rank].score === players[rank - 1].score) rank--;
      return ['🥇','🥈','🥉'][rank] ?? `#${rank + 1}`;
    }
    return ['🥇','🥈','🥉'][index] ?? `#${index + 1}`;
  }

  $: allTied = sortedPlayers.length > 1 && sortedPlayers.every((p) => p.score === sortedPlayers[0].score);
  $: topPlayers = sortedPlayers.slice(0, TV_STANDINGS_LIMIT);
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-8 p-10" data-testid="scoreboard-screen">
  <h2 class="text-5xl font-black text-indigo-400">Scoreboard</h2>
  {#if allTied}
    <p class="text-2xl text-yellow-400 font-bold">Everyone's tied at {sortedPlayers[0]?.score ?? 0}!</p>
  {/if}
  <div class="w-full max-w-lg space-y-3">
    {#each topPlayers as p, i}
      <!-- 2.4: the leader row keeps an indigo bg with white text in BOTH modes;
           using a dedicated class avoids the `.light .text-white` override. -->
      <div class="flex items-center gap-4 rounded-xl px-6 py-4 transition-all {i === 0 ? 'scoreboard-leader scale-105 shadow-xl' : 'bg-app-surface-alt'}">
        <span class="text-3xl">{displayRank(i, sortedPlayers)}</span>
        <PlayerIcon player={p} size={36} />
        <span class="flex-1 font-bold text-lg">{p.name}</span>
        <span class="font-mono text-2xl">{p.score}</span>
      </div>
    {/each}
  </div>
  {#if sortedPlayers.length > TV_STANDINGS_LIMIT}
    <p class="text-sm text-app-muted">Full standings are available on the players' phones.</p>
  {/if}
</div>
