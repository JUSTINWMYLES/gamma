<script lang="ts">
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import StandingsList from "../../components/StandingsList.svelte";
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: sorted = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: myScore = me?.score ?? 0;
  // Rank = number of players with a strictly higher score + 1 (handles ties correctly)
  $: rank = sorted.filter((p) => p.score > myScore).length + 1;
  $: allTied = sorted.length > 1 && sorted.every((p) => p.score === sorted[0].score);
  $: tvConnected = !!state.viewScreenConnected;
</script>

<div class="relative z-10 flex flex-1 flex-col items-center {tvConnected ? 'justify-center' : ''} gap-6 overflow-y-auto p-6 pb-[calc(env(safe-area-inset-bottom)+1.5rem)]" data-testid="phone-scoreboard">
  <div class="panel w-full max-w-xs p-6 text-center animate-pop-in">
    <p class="eyebrow">{allTied ? "Everyone's tied" : "You're ranked"}</p>
    <p class="rank wordmark">{allTied ? "TIE" : `#${rank}`}</p>
    <p class="text-lg font-bold text-app-secondary">{myScore} pts</p>
  </div>

  {#if tvConnected}
    <p class="text-sm font-semibold text-app-muted">Full standings on the TV</p>
  {:else}
    <StandingsList players={sorted} meId={me?.id} label="Scoreboard" />
  {/if}
</div>

<style>
  .rank {
    font-size: 4.5rem;
    line-height: 1;
    margin: 0.25rem 0;
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
</style>
