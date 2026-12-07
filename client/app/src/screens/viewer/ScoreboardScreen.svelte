<script lang="ts">
  import type { PlayerState } from "../../../../shared/types";
  import TvStandings from "../../components/TvStandings.svelte";
  export let sortedPlayers: PlayerState[];

  $: allTied = sortedPlayers.length > 1 && sortedPlayers.every((p) => p.score === sortedPlayers[0].score);
</script>

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-[3vh] px-[4vw] py-[6vh]" data-testid="scoreboard-screen">
  <div class="text-center">
    <p class="eyebrow !text-[clamp(0.9rem,2.2vh,1.3rem)]">Standings</p>
    <h2 class="mt-1 text-[clamp(2.5rem,8vh,5rem)] font-extrabold leading-tight tracking-tight text-gradient-brand">Scoreboard</h2>
    {#if allTied}
      <p class="mt-1 text-[clamp(1.1rem,3vh,1.8rem)] font-bold text-app-secondary">Everyone's tied at {sortedPlayers[0]?.score ?? 0}!</p>
    {/if}
  </div>
  <TvStandings players={sortedPlayers} highlightLeader={!allTied} />
</div>
