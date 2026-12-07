<script lang="ts">
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getRoundLabel } from "../../../../shared/types";
  import TvStandings from "../../components/TvStandings.svelte";
  export let state: RoomState;
  export let sortedPlayers: PlayerState[];

  $: roundLabel = getRoundLabel(state);
  $: isLastRound = !state.isPracticeRound && state.currentRound >= state.gameConfig.roundCount;
</script>

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-[3vh] px-[4vw] py-[6vh]" data-testid="round-end-screen">
  <div class="text-center">
    <p class="eyebrow !text-[clamp(0.9rem,2.2vh,1.3rem)]">{roundLabel}</p>
    <h2 class="mt-1 text-[clamp(2.25rem,7vh,4.5rem)] font-extrabold leading-tight tracking-tight text-app-primary">Round complete!</h2>
  </div>
  <TvStandings players={sortedPlayers} />
  <p class="text-[clamp(0.95rem,2.2vh,1.3rem)] font-semibold text-app-muted">
    {isLastRound ? "Final scores coming up…" : state.isPracticeRound ? "Practice over — the real rounds start next" : "Next round starting soon…"}
  </p>
</div>
