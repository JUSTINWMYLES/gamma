<script lang="ts">
  /**
   * GameMarquee.svelte — a slow, endless ribbon of the game catalogue for the
   * start screen: each game's mark + name in its own accent colour. Purely
   * decorative (the count is announced by the caller), static under
   * prefers-reduced-motion.
   */
  import { GAME_REGISTRY } from "../../../shared/types";
  import { getGameCardTheme } from "../lib/gameCardThemes";
  import { gameMark } from "../lib/gameMarks";
  import Icon from "./Icon.svelte";

  /** Seconds for one full loop. */
  export let speed = 60;

  const items = GAME_REGISTRY.map((game) => ({
    id: game.id,
    label: game.label,
    mark: gameMark(game.id),
    accent: getGameCardTheme(game.id).accent,
  }));
</script>

<div class="marquee" aria-hidden="true">
  <div class="track" style={`animation-duration:${speed}s`}>
    {#each [0, 1] as copy}
      {#each items as item (`${copy}-${item.id}`)}
        <span class="pill" style={`--pill:${item.accent}`}>
          <span class="mark"><Icon name={item.mark} /></span>{item.label}
        </span>
      {/each}
    {/each}
  </div>
</div>

<style>
  .marquee {
    width: 100%;
    overflow: hidden;
    -webkit-mask-image: linear-gradient(90deg, transparent, #000 12%, #000 88%, transparent);
    mask-image: linear-gradient(90deg, transparent, #000 12%, #000 88%, transparent);
  }
  .track {
    display: flex;
    gap: 0.6rem;
    width: max-content;
    padding: 0.35rem 0;
    animation: marquee-scroll linear infinite;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 0.45rem;
    padding: 0.45rem 0.85rem 0.45rem 0.55rem;
    border-radius: 9999px;
    font-size: 0.875rem;
    font-weight: 700;
    white-space: nowrap;
    color: var(--text-primary);
    background: color-mix(in srgb, var(--pill) 14%, var(--bg-surface));
    border: 1px solid color-mix(in srgb, var(--pill) 40%, transparent);
  }
  .mark {
    display: grid;
    place-items: center;
    width: 1.6rem;
    height: 1.6rem;
    border-radius: 9999px;
    font-size: 1.15rem;
    background: color-mix(in srgb, var(--pill) 22%, transparent);
  }
  @keyframes marquee-scroll {
    from { transform: translateX(0); }
    to { transform: translateX(calc(-50% - 0.3rem)); }
  }
  @media (prefers-reduced-motion: reduce) {
    .track { animation: none; }
  }
</style>
