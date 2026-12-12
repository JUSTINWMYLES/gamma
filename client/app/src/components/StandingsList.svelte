<script lang="ts">
  /**
   * StandingsList.svelte — ranked player list for phone result screens
   * (scoreboard + game over). Ties share a rank (lib/ranking).
   */
  import type { PlayerState } from "../../../shared/types";
  import PlayerIcon from "./PlayerIcon.svelte";
  import Icon from "./Icon.svelte";
  import type { IconName } from "../lib/icons";
  import { displayRank } from "../lib/ranking";

  export let players: PlayerState[];
  export let meId: string | undefined = undefined;
  export let label = "Standings";

  const MEDALS: IconName[] = ["medal-1", "medal-2", "medal-3"];
</script>

<section class="w-full max-w-sm" aria-label={label}>
  <p class="eyebrow mb-2 text-center">{label}</p>
  <ol class="space-y-2">
    {#each players as player, i (player.id)}
      {@const rank = displayRank(players, i)}
      {@const isMe = player.id === meId}
      <li
        class="row animate-rise-in"
        class:is-me={isMe}
        class:podium-1={rank === 1 && player.score > 0}
        class:podium-2={rank === 2 && player.score > 0}
        class:podium-3={rank === 3 && player.score > 0}
        style={`animation-delay:${Math.min(i, 8) * 45}ms`}
      >
        <span class="rank" aria-label={`Rank ${rank}`}>{#if rank <= 3 && player.score > 0}<Icon name={MEDALS[rank - 1]} size="1.45em" />{:else}#{rank}{/if}</span>
        <PlayerIcon {player} size={32} />
        <span class="min-w-0 flex-1 truncate font-semibold {isMe ? 'text-app-accent' : 'text-app-primary'}">
          {player.name}{isMe ? " (you)" : ""}
        </span>
        <span class="score">{player.score}</span>
      </li>
    {/each}
  </ol>
</section>

<style>
  .row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-height: 3.25rem;
    padding: 0.5rem 0.9rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
  }
  .row.podium-1 { background: linear-gradient(90deg, rgba(255, 200, 60, 0.18), var(--bg-surface) 70%); border-color: rgba(255, 200, 60, 0.4); }
  .row.podium-2 { background: linear-gradient(90deg, rgba(200, 210, 230, 0.14), var(--bg-surface) 70%); }
  .row.podium-3 { background: linear-gradient(90deg, rgba(225, 140, 80, 0.16), var(--bg-surface) 70%); }
  .row.is-me {
    border-color: var(--border-accent);
    box-shadow: inset 3px 0 0 0 var(--accent);
  }
  .row.is-me:not(.podium-1):not(.podium-2):not(.podium-3) { background: var(--accent-glow); }
  .rank {
    width: 2rem;
    text-align: center;
    font-weight: 800;
    font-size: 1.1rem;
    color: var(--text-faint);
  }
  .score {
    font-weight: 800;
    font-size: 1.15rem;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }
</style>
