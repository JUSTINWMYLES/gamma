<script lang="ts">
  /**
   * SoundReplicationCompare.svelte — the reveal chart: the target's loudness
   * (ghost purple bars) with the player's matched take drawn over it (pink
   * bars) on the same frames, exactly the two curves the server compared.
   *
   * The target bars rise in a 25 ms stagger when the chart mounts; the take
   * bars rise as the playhead passes them (or all at once when `progress` is
   * below 0 and `showTake` is set). Transform/opacity only.
   */
  export let target: readonly number[] = [];
  export let take: readonly number[] = [];
  /** Reveal the take bars. */
  export let showTake = true;
  /** Playhead 0–1 over the matched part; below 0 hides it. */
  export let progress = -1;
  export let height = "6rem";
  export let testid: string | undefined = undefined;

  $: n = Math.max(1, target.length);
</script>

<div class="cmp" style="--h:{height}" data-testid={testid} role="img" aria-label="Target sound and the take, compared">
  <div class="cols">
    {#each target as t, i}
      <div class="col">
        <span class="bar target" style="transform: scaleY({Math.max(0.04, t)}); animation-delay: {i * 25}ms"></span>
        <span
          class="bar take"
          class:shown={showTake && (progress < 0 || progress >= i / n)}
          style="--s: {Math.max(0.04, take[i] ?? 0)}"
        ></span>
      </div>
    {/each}
  </div>
  {#if progress >= 0}
    <div class="head-track" style="transform: translateX({Math.min(1, Math.max(0, progress)) * 100}%)">
      <span class="head"></span>
    </div>
  {/if}
</div>

<style>
  .cmp {
    position: relative;
    width: 100%;
    height: var(--h);
    border-radius: 1rem;
    overflow: hidden;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
  }
  .cols {
    position: absolute;
    inset: 10% 3% 6%;
    display: flex;
    align-items: flex-end;
    gap: 3px;
  }
  .col {
    position: relative;
    flex: 1 1 0;
    height: 100%;
  }
  .bar {
    position: absolute;
    bottom: 0;
    height: 100%;
    border-radius: 6px 6px 3px 3px;
    transform-origin: bottom;
  }
  .target {
    left: 0;
    right: 0;
    background: color-mix(in srgb, var(--game-accent, #8b5cf6) 30%, transparent);
    border: 2px solid color-mix(in srgb, var(--game-accent, #8b5cf6) 75%, transparent);
    animation: rise 420ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .take {
    left: 22%;
    right: 22%;
    background: var(--pop-pink);
    box-shadow: 0 0 12px color-mix(in srgb, var(--pop-pink) 45%, transparent);
    transform: scaleY(0);
    opacity: 0;
    transition: transform 320ms cubic-bezier(0.2, 0.9, 0.3, 1.2), opacity 160ms ease;
  }
  .take.shown {
    transform: scaleY(var(--s));
    opacity: 1;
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
    background: var(--text-primary);
    box-shadow: 0 0 12px var(--pop-pink);
  }
  @keyframes rise {
    from { transform: scaleY(0); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .target { animation: none; }
    .take { transition: opacity 200ms ease; }
  }
</style>
