<script lang="ts">
  /**
   * SoundReplicationWave.svelte — a clip drawn as mirrored bars, with an
   * optional playhead and a "played" tint. Used for the target clip (real
   * measured peaks), the live mic trace and a take in review. Display only;
   * animates transform only.
   */
  /** Bar heights, 0–1. */
  export let bars: readonly number[] = [];
  /** Playhead position 0–1; below 0 hides it. */
  export let progress = -1;
  /** Any CSS length. */
  export let height = "4rem";
  /** accent = the game purple, live = mic input (pink), muted = idle. */
  export let tone: "accent" | "live" | "muted" = "accent";
  /** Bars grow from the bottom instead of the centre (level traces). */
  export let fromBottom = false;
  export let testid: string | undefined = undefined;
  export let label: string | undefined = undefined;
</script>

<div
  class="wave tone-{tone}"
  class:bottom={fromBottom}
  style="--h:{height}"
  data-testid={testid}
  role={label ? "img" : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : "true"}
>
  {#if progress >= 0}
    <div class="played" style="transform: scaleX({Math.min(1, Math.max(0, progress))})"></div>
  {/if}
  <div class="bars">
    {#each bars as v}
      <span class="bar" style="transform: scaleY({Math.max(0.06, Math.min(1, v))})"></span>
    {/each}
  </div>
  {#if progress >= 0}
    <div class="head-track" style="transform: translateX({Math.min(1, Math.max(0, progress)) * 100}%)">
      <span class="head"></span>
    </div>
  {/if}
</div>

<style>
  .wave {
    position: relative;
    width: 100%;
    height: var(--h);
    border-radius: 0.9rem;
    overflow: hidden;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    --bar: var(--game-accent, #8b5cf6);
  }
  .tone-live { --bar: var(--pop-pink); }
  .tone-muted { --bar: var(--text-faint); }
  .bars {
    position: absolute;
    inset: 8% 2.5%;
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .bottom .bars { align-items: flex-end; }
  .bar {
    flex: 1 1 0;
    height: 100%;
    min-width: 2px;
    border-radius: 999px;
    background: var(--bar);
    transform-origin: center;
    transition: transform 90ms linear;
  }
  .bottom .bar { transform-origin: bottom; }
  .played {
    position: absolute;
    inset: 0;
    background: color-mix(in srgb, var(--bar) 16%, transparent);
    transform-origin: left;
  }
  .head-track {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .head {
    position: absolute;
    top: 0;
    bottom: 0;
    left: 0;
    width: 3px;
    margin-left: -1.5px;
    border-radius: 3px;
    background: var(--text-primary);
    box-shadow: 0 0 10px color-mix(in srgb, var(--bar) 70%, transparent);
  }
  @media (prefers-reduced-motion: reduce) {
    .bar { transition: none; }
  }
</style>
