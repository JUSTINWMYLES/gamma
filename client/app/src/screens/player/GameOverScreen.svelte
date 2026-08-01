<script lang="ts">
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import { displayRank, rankOf } from "../../lib/ranking";
  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: winner = sortedPlayers[0];
  // C24: tie-aware winner detection. A partial tie for 1st (two+ players share
  // the top score while others score lower) is NOT a single winner — every player
  // at the top score is a co-winner. The old `allTied` check only detected a
  // FULL tie, so a partial tie declared one arbitrary sort-top winner and the
  // equally-scored other player saw "Winner: <them>" / "#2".
  $: topScore = winner?.score ?? 0;
  $: topScorers = sortedPlayers.filter((p) => p.score === topScore);
  $: isTopTie = topScorers.length > 1;
  $: iAmTopScorer = topScorers.some((p) => p.id === me?.id);
  $: isWinner = !isTopTie && winner?.id === me?.id;
  $: isHost = me?.id === state.hostSessionId;
  $: myRank = rankOf(sortedPlayers, me?.id);

  function playAgain() {
    room.send("play_again", {});
  }
</script>

<div class="flex-1 flex flex-col items-center justify-center gap-6 overflow-y-auto p-6 pb-24" data-testid="phone-game-over">
  {#if isTopTie}
    <p class="text-6xl">🤝</p>
    <h1 class="text-3xl font-black text-yellow-400">Tied for First!</h1>
    {#if iAmTopScorer}
      <p class="text-green-300 font-semibold">You're a co-winner! 🎉</p>
    {:else}
      <p class="text-app-muted flex items-center gap-1 justify-center flex-wrap">
        Co-winners:
        {#each topScorers as t, idx}{#if idx > 0}, {/if}<PlayerIcon player={t} size={24} /><span class="text-app-primary font-semibold">{t.name}</span>{/each}
      </p>
    {/if}
  {:else if isWinner}
    <p class="text-6xl">🏆</p>
    <h1 class="text-3xl font-black text-yellow-400">You Win!</h1>
  {:else}
    <h1 class="text-3xl font-black text-app-secondary">Game Over</h1>
    <p class="text-app-muted flex items-center gap-2 justify-center">Winner: {#if winner}<PlayerIcon player={winner} size={28} />{/if}<strong class="text-app-primary">{winner?.name ?? "?"}</strong></p>
  {/if}
  <p class="text-2xl font-mono">{me?.score ?? 0} pts</p>
  {#if isHost}
    <button class="mt-4 px-6 py-3 bg-indigo-600 rounded-xl font-bold active:scale-95 transition-all" on:click={playAgain}>Play Again</button>
  {:else}
    <p class="text-app-faint text-sm mt-4">Waiting for host to start next game...</p>
  {/if}

  <div class="w-full max-w-sm space-y-2">
    <p class="text-center text-xs font-semibold uppercase tracking-widest text-app-faint">Final Standings</p>
    {#each sortedPlayers as player, i}
      <div class="flex items-center gap-3 rounded-xl px-4 py-3 {player.id === me?.id ? 'border border-indigo-500/60 bg-indigo-900/60' : 'bg-app-surface-alt'}">
        <span class="w-8 text-center text-lg font-black text-app-faint">#{displayRank(sortedPlayers, i)}</span>
        <PlayerIcon player={player} size={30} />
        <div class="min-w-0 flex-1">
          <p class="truncate font-semibold {player.id === me?.id ? 'text-indigo-300' : 'text-app-primary'}">{player.name}{player.id === me?.id ? ' (you)' : ''}</p>
        </div>
        <span class="font-mono text-lg text-indigo-300">{player.score}</span>
      </div>
    {/each}
  </div>

  {#if myRank > 0}
    <p class="text-sm text-app-faint">You finished #{myRank}.</p>
  {/if}
</div>
