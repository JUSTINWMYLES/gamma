<script lang="ts">
  /**
   * TvStandings.svelte — top-N standings for TV result screens, sized in
   * viewport units so it fits 720p (UI-04). Ties share a rank.
   */
  import type { PlayerState } from "../../../shared/types";
  import PlayerIcon from "./PlayerIcon.svelte";
  import Icon from "./Icon.svelte";
  import type { IconName } from "../lib/icons";
  import { displayRank } from "../lib/ranking";

  export let players: PlayerState[];
  export let limit = 5;
  export let highlightLeader = true;

  const MEDALS: IconName[] = ["medal-1", "medal-2", "medal-3"];
  $: shown = players.slice(0, limit);
</script>

<ol class="tv-standings">
  {#each shown as p, i (p.id)}
    {@const rank = displayRank(players, i)}
    <li class="row" class:is-leader={highlightLeader && rank === 1 && p.score > 0} class:is-out={p.isEliminated}>
      <span class="rank">{#if rank <= 3 && p.score > 0}<Icon name={MEDALS[rank - 1]} size="1.45em" />{:else}#{rank}{/if}</span>
      <PlayerIcon player={p} size={40} />
      <span class="name">{p.name}</span>
      <span class="score">{p.score}</span>
    </li>
  {/each}
</ol>
{#if players.length > limit}
  <p class="more">+{players.length - limit} more — full standings on everyone's phone</p>
{/if}

<style>
  .tv-standings {
    display: grid;
    gap: 1.1vh;
    width: min(92vw, 44rem);
    list-style: none;
    margin: 0;
    padding: 0;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 1.1rem;
    padding: 1.2vh 1.4rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    font-size: clamp(1rem, 2.6vh, 1.6rem);
  }
  .row.is-leader {
    border-color: transparent;
    background-image: var(--brand-gradient);
    color: #fff;
    box-shadow: 0 16px 40px -16px var(--accent-glow-strong);
  }
  .row.is-leader .name, .row.is-leader .score, .row.is-leader .rank { color: #fff; }
  .row.is-out .name { text-decoration: line-through; color: var(--text-faint); }
  .rank { width: 2.5rem; text-align: center; font-weight: 800; color: var(--text-faint); }
  .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 700; color: var(--text-primary); }
  .score { font-weight: 800; font-variant-numeric: tabular-nums; color: var(--text-primary); }
  .more { margin-top: 1.2vh; text-align: center; font-size: clamp(0.85rem, 1.8vh, 1.05rem); color: var(--text-muted); }
</style>
