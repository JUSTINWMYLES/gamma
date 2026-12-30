<script lang="ts">
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import StandingsList from "../../components/StandingsList.svelte";
  import Confetti from "../../components/Confetti.svelte";
  import { onMount } from "svelte";
  import { successHaptic } from "../../lib/haptics";
  import { rankOf, teamWinName } from "../../lib/ranking";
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
  // Team games: teammates share the top score — a team win, not a tie.
  $: teamWin = teamWinName(sortedPlayers);
  $: iAmTopScorer = topScorers.some((p) => p.id === me?.id);
  $: isWinner = !isTopTie && winner?.id === me?.id;
  $: isHost = me?.id === state.hostSessionId;
  $: myRank = rankOf(sortedPlayers, me?.id);
  $: hasMoreInPlaylist = (state.gameQueue?.length ?? 0) > 0 && (state.queueIndex ?? 0) < (state.gameQueue?.length ?? 0) - 1;
  $: tvConnected = !!state.viewScreenConnected;

  let showStandings = false;

  // Celebrate once, on arrival, if this phone won or shares the win.
  let celebrate = false;
  onMount(() => {
    if (isWinner || (isTopTie && iAmTopScorer)) {
      celebrate = true;
      successHaptic();
    }
  });

  function playAgain() {
    room.send("play_again", {});
  }
</script>

{#if celebrate}<Confetti />{/if}

<div class="relative z-10 flex flex-1 flex-col items-center {tvConnected && !showStandings ? 'justify-center' : ''} gap-6 overflow-y-auto p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]" data-testid="phone-game-over">
  <div class="hero panel w-full max-w-sm px-6 pb-6 pt-7 text-center animate-pop-in" class:is-win={isWinner || (isTopTie && iAmTopScorer)}>
    {#if teamWin && iAmTopScorer}
      <div class="trophy"><IconTile name="trophy" size="6.5rem" /></div>
      <h1 class="display-title mt-2 !text-[2.6rem]"><span class="pop">Your team wins!</span></h1>
      <p class="mt-1 font-semibold text-app-accent" data-testid="game-over-team-name">{teamWin}</p>
    {:else if teamWin}
      <p class="eyebrow">Game over</p>
      <h1 class="mt-2 text-2xl font-extrabold text-app-primary" data-testid="game-over-team-name">{teamWin} wins</h1>
      <p class="mt-2 flex flex-wrap items-center justify-center gap-1.5 text-app-muted">
        {#each topScorers as t, idx}{#if idx > 0}<span>,</span>{/if}<PlayerIcon player={t} size={24} /><span class="font-semibold text-app-primary">{t.name}</span>{/each}
      </p>
    {:else if isTopTie}
      <div class="flex justify-center"><IconTile name="tie" size="5rem" /></div>
      <h1 class="mt-2 text-3xl font-extrabold tracking-tight text-app-primary">Tied for first!</h1>
      {#if iAmTopScorer}
        <p class="mt-1 font-semibold text-app-accent">You're a co-winner <Icon name="party" size="1.2em" /></p>
      {:else}
        <p class="mt-2 flex flex-wrap items-center justify-center gap-1.5 text-app-muted">
          Co-winners:
          {#each topScorers as t, idx}{#if idx > 0}<span>,</span>{/if}<PlayerIcon player={t} size={24} /><span class="font-semibold text-app-primary">{t.name}</span>{/each}
        </p>
      {/if}
    {:else if isWinner}
      <div class="trophy"><IconTile name="trophy" size="6.5rem" /></div>
      <h1 class="display-title mt-2 !text-[3.5rem]"><span class="pop">You win!</span></h1>
    {:else}
      <p class="eyebrow">Game over</p>
      <h1 class="mt-2 flex items-center justify-center gap-2 text-2xl font-extrabold text-app-primary">
        {#if winner}<PlayerIcon player={winner} size={34} />{/if}
        <span>{winner?.name ?? "?"} wins</span>
      </h1>
    {/if}
    <p class="score-pill">
      <span class="tabular-nums">{me?.score ?? 0}</span> pts{#if myRank > 0 && !isWinner}<span class="opacity-60"> · </span>finished #{myRank}{/if}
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

  {#if !tvConnected || showStandings}
    <StandingsList players={sortedPlayers} meId={me?.id} label="Final standings" />
  {/if}

  {#if tvConnected}
    <button
      type="button"
      class="btn btn-ghost btn-sm text-app-muted"
      on:click={() => (showStandings = !showStandings)}
    >
      {showStandings ? "Hide standings" : "Show standings"}
    </button>
  {/if}
</div>

<style>
  .hero.is-win {
    background:
      radial-gradient(120% 90% at 50% 0%, color-mix(in srgb, var(--pop-yellow) 22%, transparent), transparent 65%),
      var(--bg-overlay);
  }
  .score-pill {
    display: inline-flex;
    align-items: baseline;
    gap: 0.25rem;
    margin-top: 0.9rem;
    padding: 0.4rem 0.95rem;
    border-radius: 9999px;
    font-weight: 800;
    font-size: 1.05rem;
    color: var(--text-primary);
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .trophy {
    display: flex;
    justify-content: center;
    filter: drop-shadow(0 12px 24px rgba(255, 200, 60, 0.45));
    animation: trophy-pop 700ms cubic-bezier(0.2, 0.8, 0.2, 1.4) both;
  }
  @keyframes trophy-pop {
    from { transform: scale(0.4) rotate(-12deg); opacity: 0; }
    to { transform: scale(1) rotate(0); opacity: 1; }
  }
</style>
