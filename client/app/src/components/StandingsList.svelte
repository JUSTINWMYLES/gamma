<script lang="ts">
  /**
   * StandingsList.svelte — ranked player list for phone result screens
   * (scoreboard + game over). Ties share a rank (lib/ranking).
   */
  import type { PlayerState } from "../../../shared/types";
  import PlayerIcon from "./PlayerIcon.svelte";
  import { displayRank } from "../lib/ranking";

  export let players: PlayerState[];
  export let meId: string | undefined = undefined;
  export let label = "Standings";

  const MEDALS = ["🥇", "🥈", "🥉"];
</script>

<section class="w-full max-w-sm" aria-label={label}>
  <p class="eyebrow mb-2 text-center">{label}</p>
  <ol class="space-y-2">
    {#each players as player, i (player.id)}
      {@const rank = displayRank(players, i)}
      {@const isMe = player.id === meId}
      <li class="row" class:is-me={isMe}>
        <span class="rank" aria-label={`Rank ${rank}`}>{rank <= 3 && player.score > 0 ? MEDALS[rank - 1] : `#${rank}`}</span>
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
  .row.is-me {
    border-color: var(--border-accent);
    background: var(--accent-glow);
  }
  .rank {
    width: 2rem;
    text-align: center;
    font-weight: 800;
    font-size: 1rem;
    color: var(--text-faint);
  }
  .score {
    font-weight: 800;
    font-size: 1.15rem;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }
</style>
