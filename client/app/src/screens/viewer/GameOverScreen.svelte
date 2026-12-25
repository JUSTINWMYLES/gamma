<script lang="ts">
  import type { PlayerState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import type { IconName } from "../../lib/icons";
  import { displayRank, teamWinName } from "../../lib/ranking";
  export let sortedPlayers: PlayerState[];

  $: allTied = sortedPlayers.length > 1 && sortedPlayers.every((p) => p.score === sortedPlayers[0].score);
  $: top3 = sortedPlayers.slice(0, 3);
  $: maxScore = top3[0]?.score ?? 0;
  $: winners = sortedPlayers.filter((p) => p.score === maxScore);
  // Team games: teammates share the top score, which is a team win, not a tie.
  $: teamWin = teamWinName(sortedPlayers);

  // A TV can't scroll, so everything has to fit on one screen. The podium
  // already shows the top three; everyone else gets a compact tile, at most
  // two rows of them, then a "+N more" line (phones show the full list).
  const MAX_TILES = 6;
  $: rest = sortedPlayers.slice(3, 3 + MAX_TILES);
  $: hidden = Math.max(0, sortedPlayers.length - 3 - MAX_TILES);

  // Podium display order: 2nd, 1st, 3rd (left-to-right on stage)
  $: podiumOrder = [top3[1], top3[0], top3[2]].filter(Boolean) as PlayerState[];

  // Bar heights follow the resolved rank (ties share a height), as a % of
  // the space left under the name and score. Proportional-to-score bars were
  // near-identical whenever scores were close.
  const BAR_HEIGHT: Record<number, number> = { 1: 100, 2: 74, 3: 54 };

  // C5: colours follow the player's resolved RANK, not the visual slot, so
  // two players tied for first both get gold.
  const PODIUM: Record<number, { bar: string; label: string; medal: IconName }> = {
    1: { bar: "linear-gradient(180deg, #fde68a, #f59e0b)", label: "1st", medal: "medal-1" },
    2: { bar: "linear-gradient(180deg, #e5e7eb, #9ca3af)", label: "2nd", medal: "medal-2" },
    3: { bar: "linear-gradient(180deg, #fdba74, #c2410c)", label: "3rd", medal: "medal-3" },
  };
</script>

<div class="relative z-10 flex min-h-0 flex-1 flex-col items-center justify-center gap-[2.5vh] px-[4vw] py-[4vh]" data-testid="game-over-screen">
  <div class="text-center">
    <p class="eyebrow !text-[clamp(0.9rem,2.2vh,1.3rem)]">Game over</p>
    <h1 class="mt-1 text-[clamp(2.25rem,7.5vh,4.75rem)] font-extrabold leading-tight tracking-tight text-gradient-brand">
      {#if teamWin}
        {teamWin} wins!
      {:else if allTied}
        It's a tie!
      {:else if winners.length > 1}
        {winners.map((w) => w.name).join(" & ")} tie for the win!
      {:else}
        {winners[0]?.name ?? "?"} wins!
      {/if}
    </h1>
    {#if teamWin}
      <p class="team-members" data-testid="game-over-team-members">{winners.map((w) => w.name).join(" · ")}</p>
    {/if}
  </div>

  {#if top3.length > 0}
    <div class="podium" class:with-rest={rest.length > 0} aria-label="Podium">
      {#each podiumOrder as p (p.id)}
        {@const rank = displayRank(sortedPlayers, sortedPlayers.findIndex((sp) => sp.id === p.id))}
        {@const style = PODIUM[rank] ?? PODIUM[3]}
        <div class="podium-col">
          <div class="podium-head">
            <PlayerIcon player={p} size={52} />
            <p class="podium-name">{p.name}</p>
            <p class="podium-score">{p.score}</p>
          </div>
          <div class="podium-slot">
            <div class="podium-bar" style="height: {BAR_HEIGHT[rank] ?? 54}%; background: {style.bar};">
              <span class="inline-flex items-center gap-1"><Icon name={style.medal} size="1.5em" onLight />{style.label}</span>
            </div>
          </div>
        </div>
      {/each}
    </div>
  {/if}

  {#if rest.length > 0}
    <ol class="rest" aria-label="Other places">
      {#each rest as p, i (p.id)}
        <li class="rest-tile">
          <span class="rest-rank">#{displayRank(sortedPlayers, i + 3)}</span>
          <PlayerIcon player={p} size={30} />
          <span class="rest-name">{p.name}</span>
          <span class="rest-score">{p.score}</span>
        </li>
      {/each}
    </ol>
    {#if hidden > 0}
      <p class="more">+{hidden} more — full standings on everyone's phone</p>
    {/if}
  {/if}

  <p class="text-[clamp(0.85rem,1.9vh,1.1rem)] font-semibold text-app-muted">The host continues from their phone.</p>
</div>

<style>
  .podium {
    display: flex;
    align-items: flex-end;
    justify-content: center;
    gap: 2vw;
    width: min(90vw, 46rem);
    height: 40vh;
  }
  .podium.with-rest { height: 33vh; }
  .podium-col {
    flex: 1;
    display: flex;
    flex-direction: column;
    align-items: center;
    height: 100%;
    min-width: 0;
  }
  /* Icon, name and score never shrink; the bar gets whatever is left. */
  .podium-head {
    flex: none;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.4vh;
    max-width: 100%;
    padding-bottom: 0.8vh;
  }
  .podium-slot {
    flex: 1 1 auto;
    min-height: 0;
    width: 100%;
    display: flex;
    align-items: flex-end;
  }
  .podium-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: clamp(0.95rem, 2.3vh, 1.4rem);
    font-weight: 800;
    line-height: 1.3;
    color: var(--text-primary);
  }
  .podium-score { font-size: clamp(1rem, 2.6vh, 1.6rem); font-weight: 800; line-height: 1.2; color: var(--text-secondary); font-variant-numeric: tabular-nums; }
  .podium-bar {
    display: flex;
    align-items: flex-start;
    justify-content: center;
    width: 100%;
    min-height: 3rem;
    padding-top: 0.8vh;
    border-radius: 14px 14px 4px 4px;
    box-shadow: 0 18px 40px -18px rgba(0, 0, 0, 0.6);
    animation: grow 800ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
    transform-origin: bottom;
  }
  .podium-bar span { font-size: clamp(0.9rem, 2.2vh, 1.3rem); font-weight: 800; color: #1c1305; }
  .rest {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: 1vh 1.2vw;
    width: min(92vw, 60rem);
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .rest-tile {
    display: flex;
    align-items: center;
    gap: 0.7rem;
    width: calc((100% - 2.4vw) / 3);
    min-width: 0;
    padding: 0.8vh 1rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    font-size: clamp(0.9rem, 2.2vh, 1.3rem);
  }
  .rest-rank { font-weight: 800; color: var(--text-faint); font-variant-numeric: tabular-nums; }
  .rest-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 700; color: var(--text-primary); }
  .rest-score { font-weight: 800; color: var(--text-primary); font-variant-numeric: tabular-nums; }
  .more { font-size: clamp(0.85rem, 1.8vh, 1.05rem); color: var(--text-muted); }
  @keyframes grow { from { transform: scaleY(0); } to { transform: scaleY(1); } }
  .team-members {
    margin-top: 0.6vh;
    font-size: clamp(1rem, 2.6vh, 1.6rem);
    font-weight: 700;
    color: var(--text-secondary);
  }
</style>
