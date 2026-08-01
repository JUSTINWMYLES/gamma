<script lang="ts">
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  export let room: Room;
  export let state: RoomState;
  export let sortedPlayers: PlayerState[];

  const TV_STANDINGS_LIMIT = 5;

  $: winner = sortedPlayers[0];
  $: allTied = sortedPlayers.length > 1 && sortedPlayers.every((p) => p.score === sortedPlayers[0].score);

  // Top-3 podium data (bar chart)
  $: top3 = sortedPlayers.slice(0, 3);
  $: maxScore = top3[0]?.score ?? 1;

  function rankNumber(index: number, players: PlayerState[]): number {
    let rank = 1;
    for (let i = 0; i < index; i++) {
      if (players[i].score > players[index].score) rank++;
    }
    return rank;
  }

  function ordinal(rank: number): string {
    if (rank === 1) return "1st";
    if (rank === 2) return "2nd";
    if (rank === 3) return "3rd";
    return `${rank}th`;
  }

  function rankBadge(rank: number): string {
    if (rank === 1) return "🥇";
    if (rank === 2) return "🥈";
    if (rank === 3) return "🥉";
    return `#${rank}`;
  }

  // Heights as % of the podium column (1st = 100%, others proportional, min 20%)
  function barHeight(score: number): number {
    if (maxScore === 0) return 20;
    return Math.max(20, Math.round((score / maxScore) * 100));
  }

  // Podium display order: 2nd, 1st, 3rd (left-to-right on stage)
  $: podiumOrder = [top3[1], top3[0], top3[2]].filter(Boolean) as PlayerState[];

  // C5: bar/label colors must be keyed off the player's resolved RANK, not the
  // fixed visual slot — otherwise two players tied for 1st render as gold + silver
  // while both badges read "🥇 1st".
  function podiumColor(rank: number): string {
    if (rank === 1) return "bg-yellow-400";
    if (rank === 2) return "bg-gray-400";
    if (rank === 3) return "bg-amber-600";
    return "bg-gray-600";
  }
  function podiumLabelColor(rank: number): string {
    if (rank === 1) return "text-yellow-300";
    if (rank === 2) return "text-gray-300";
    if (rank === 3) return "text-amber-400";
    return "text-gray-400";
  }

  $: topFinalists = sortedPlayers.slice(0, TV_STANDINGS_LIMIT);
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-8 p-10" data-testid="game-over-screen">
  <h1 class="text-6xl font-black text-yellow-400">{allTied ? "It's a Tie!" : "Game Over!"}</h1>

  {#if top3.length > 0}
    <!-- Podium bar chart -->
    <div class="flex items-end justify-center gap-6 h-64 w-full max-w-xl">
      {#each podiumOrder as p, slot}
        {@const sourceIndex = sortedPlayers.findIndex((sp) => sp.id === p.id)}
        {@const resolvedRank = sourceIndex >= 0 ? rankNumber(sourceIndex, sortedPlayers) : slot + 1}
        {@const h = barHeight(p.score)}
        <div class="flex flex-col items-center justify-end gap-2 flex-1">
          <!-- Name + score above bar -->
          <PlayerIcon player={p} size={40} />
          <p class="font-bold text-center text-sm leading-tight {podiumLabelColor(resolvedRank)}">{p.name}</p>
          <p class="font-mono text-lg font-black {podiumLabelColor(resolvedRank)}">{p.score}</p>
          <!-- The bar -->
          <div
            class="w-full rounded-t-xl {podiumColor(resolvedRank)} transition-all duration-700"
            style="height: {h}%;"
          ></div>
          <!-- Podium label below -->
          <p class="text-sm font-bold {podiumLabelColor(resolvedRank)}">{rankBadge(resolvedRank)} {ordinal(resolvedRank)}</p>
        </div>
      {/each}
    </div>
  {/if}

  <div class="w-full max-w-md space-y-2">
    <p class="text-center text-sm uppercase tracking-widest text-app-faint">Top 5 Final Standings</p>
    {#each topFinalists as p, i}
      {@const resolvedRank = rankNumber(i, sortedPlayers)}
      <div class="flex items-center gap-4 bg-app-surface-alt rounded-xl px-6 py-3">
        <span class="text-2xl w-10 text-center">{rankBadge(resolvedRank)}</span>
        <PlayerIcon player={p} size={32} />
        <span class="flex-1 font-semibold">{p.name}</span>
        <span class="font-mono text-xl">{p.score}</span>
      </div>
    {/each}
  </div>

  {#if sortedPlayers.length > TV_STANDINGS_LIMIT}
    <p class="text-sm text-app-faint">Full standings are available on the players' phones.</p>
  {/if}

  <p class="mt-2 text-sm text-app-faint">Use the host phone to continue.</p>
</div>
