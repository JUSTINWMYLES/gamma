<script lang="ts">
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import StandingsList from "../../components/StandingsList.svelte";
  import { rankOf } from "../../lib/ranking";
  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: sortedPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: winner = sortedPlayers[0];
  // C24: tie-aware winner detection. A partial tie for 1st (two+ players share
  // the top score while others score lower) is NOT a single winner — every player
  // at the top score is a co-winner.
  $: topScore = winner?.score ?? 0;
  $: topScorers = sortedPlayers.filter((p) => p.score === topScore);
  $: isTopTie = topScorers.length > 1;
  $: iAmTopScorer = topScorers.some((p) => p.id === me?.id);
  $: isWinner = !isTopTie && winner?.id === me?.id;
  $: isHost = me?.id === state.hostSessionId;
  $: myRank = rankOf(sortedPlayers, me?.id);
  $: hasMoreInPlaylist = (state.gameQueue?.length ?? 0) > 0 && (state.queueIndex ?? 0) < (state.gameQueue?.length ?? 0) - 1;

  function playAgain() {
    room.send("play_again", {});
  }
</script>

<div class="relative z-10 flex flex-1 flex-col items-center gap-6 overflow-y-auto p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]" data-testid="phone-game-over">
  <div class="text-center animate-rise-in">
    {#if isTopTie}
      <p class="text-6xl" aria-hidden="true">🤝</p>
      <h1 class="mt-2 text-3xl font-extrabold tracking-tight text-app-primary">Tied for first!</h1>
      {#if iAmTopScorer}
        <p class="mt-1 font-semibold text-app-accent">You're a co-winner 🎉</p>
      {:else}
        <p class="mt-2 flex flex-wrap items-center justify-center gap-1.5 text-app-muted">
          Co-winners:
          {#each topScorers as t, idx}{#if idx > 0}<span>,</span>{/if}<PlayerIcon player={t} size={24} /><span class="font-semibold text-app-primary">{t.name}</span>{/each}
        </p>
      {/if}
    {:else if isWinner}
      <p class="trophy" aria-hidden="true">🏆</p>
      <h1 class="mt-2 text-4xl font-extrabold tracking-tight text-gradient-brand">You win!</h1>
    {:else}
      <p class="eyebrow">Game over</p>
      <h1 class="mt-2 flex items-center justify-center gap-2 text-2xl font-extrabold text-app-primary">
        {#if winner}<PlayerIcon player={winner} size={34} />{/if}
        <span>{winner?.name ?? "?"} wins</span>
      </h1>
    {/if}
    <p class="mt-2 text-lg font-bold text-app-secondary">
      {me?.score ?? 0} pts{#if myRank > 0 && !isWinner} · finished #{myRank}{/if}
    </p>
  </div>

  <div class="w-full max-w-sm">
    {#if isHost}
      <button type="button" class="btn btn-primary btn-lg btn-block" on:click={playAgain} data-testid="play-again-btn">
        {hasMoreInPlaylist ? "Next game" : "Back to lobby"}
      </button>
    {:else}
      <p class="text-center text-sm font-semibold text-app-muted" role="status">Waiting for the host to continue…</p>
    {/if}
  </div>

  <StandingsList players={sortedPlayers} meId={me?.id} label="Final standings" />
</div>

<style>
  .trophy {
    font-size: 4.5rem;
    line-height: 1;
    animation: trophy-pop 700ms cubic-bezier(0.2, 0.8, 0.2, 1.4) both;
  }
  @keyframes trophy-pop {
    from { transform: scale(0.4) rotate(-12deg); opacity: 0; }
    to { transform: scale(1) rotate(0); opacity: 1; }
  }
</style>
