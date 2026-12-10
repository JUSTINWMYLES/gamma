<script lang="ts">
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getRoundLabel } from "../../../../shared/types";
  export let state: RoomState;
  export let me: PlayerState | undefined;

  $: isLastRound = !state.isPracticeRound && state.currentRound >= state.gameConfig.roundCount;
  $: game = state.selectedGame;
  $: roundLabel = getRoundLabel(state);

  // Don't Get Caught: three catches = out for this round only (P9); in a
  // bracket an elimination is a knockout. A player caught once or twice still
  // got away, but not cleanly.
  $: isDgc = game.includes("dont-get-caught");
  $: dgcCatches = isDgc && me ? (state.dgcPlayers?.get(me.id)?.timesCaught ?? 0) : 0;
  $: dgcBracket = isDgc && !!state.bracket && state.bracket.totalWaves > 0;

  /** Game-aware round end message for the player */
  function getRoundMessage(g: string, eliminated: boolean, catches = 0, inBracket = false): string {
    if (eliminated) {
      if (g.includes("dont-get-caught")) return inBracket ? "Knocked out of the bracket" : "Caught three times!";
      return "Eliminated this round.";
    }
    if (g.includes("dont-get-caught")) return catches > 0 ? `You got away — caught ${catches}×` : "Clean escape!";
    if (g.includes("shave-the-yak")) return "Nice shaving!";
    if (g.includes("lowball")) return state.gameConfig.gameMode === "funny_messages" ? "Messages judged!" : "Deal closed!";
    return "Round complete!";
  }
</script>

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-6 p-6" data-testid="phone-round-end">
  <div class="text-center animate-rise-in">
    <p class="eyebrow">{roundLabel} complete</p>
    <h2 class="mt-1 text-3xl font-extrabold tracking-tight text-app-primary">
      {me?.isEliminated ? getRoundMessage(game, true, dgcCatches, dgcBracket) : getRoundMessage(game, false, dgcCatches, dgcBracket)}
    </h2>
  </div>

  <div class="panel w-full max-w-xs p-6 text-center animate-pop-in" style="animation-delay: 80ms">
    <p class="eyebrow">Your score</p>
    <p class="score wordmark">{me?.score ?? 0}</p>
    {#if me?.isEliminated}
      <span class="chip mt-2 !border-red-500/40 !text-red-400">{dgcBracket ? "Out of the bracket" : "Out this round"}</span>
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
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
  }
</style>
