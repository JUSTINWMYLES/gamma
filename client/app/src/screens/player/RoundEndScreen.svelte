<script lang="ts">
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getRoundLabel } from "../../../../shared/types";
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: isLastRound = !state.isPracticeRound && state.currentRound >= state.gameConfig.roundCount;
  $: game = state.selectedGame;
  $: roundLabel = getRoundLabel(state);

  /** Game-aware round end message for the player */
  function getRoundMessage(g: string, eliminated: boolean): string {
    if (eliminated) {
      if (g.includes("dont-get-caught")) return "You were caught!";
      if (g.includes("odd-one-out")) return "You were voted out!";
      return "Eliminated this round.";
    }
    if (g.includes("dont-get-caught")) return "You evaded the guards!";
    if (g.includes("shave-the-yak")) return "Nice shaving!";
    if (g.includes("odd-one-out")) return "You survived the vote!";
    if (g.includes("lowball")) return "Bids are in!";
    return "Round complete!";
  }
</script>

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-6 p-6" data-testid="phone-round-end">
  <div class="text-center animate-rise-in">
    <p class="eyebrow">{roundLabel} complete</p>
    <h2 class="mt-1 text-3xl font-extrabold tracking-tight text-app-primary">
      {me?.isEliminated ? getRoundMessage(game, true) : getRoundMessage(game, false)}
    </h2>
  </div>

  <div class="panel w-full max-w-xs p-6 text-center animate-rise-in" style="animation-delay: 80ms">
    <p class="eyebrow">Your score</p>
    <p class="score wordmark">{me?.score ?? 0}</p>
    {#if me?.isEliminated}
      <span class="chip mt-2 !border-red-500/40 !text-red-400">Out this round</span>
    {/if}
  </div>

  <p class="text-center text-sm font-semibold text-app-muted" role="status">
    {#if isLastRound}
      That was the last round — final scores next!
    {:else if state.isPracticeRound}
      Practice done — scored rounds start next.
    {:else}
      Get ready for round {state.currentRound + 1}…
    {/if}
  </p>
</div>

<style>
  .score {
    font-size: 4.5rem;
    line-height: 1;
    margin-top: 0.25rem;
    background-image: var(--brand-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
</style>
