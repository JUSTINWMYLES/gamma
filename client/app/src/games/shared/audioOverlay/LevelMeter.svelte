<script lang="ts">
  /**
   * A bar level meter driven by real audio: `read(out)` fills one 0–1 level
   * per bar (an AnalyserNode via MicMeter / DubAudio) and returns false when
   * there is no sound source. Bars are scaled with `transform: scaleY` in a
   * rAF loop (no layout work); fast attack, slow fall. The meter carries
   * information, so it keeps running under reduced motion.
   */
  import { onDestroy, onMount } from "svelte";

  export let read: ((out: Float32Array) => boolean) | null = null;
  export let bars = 12;
  /** Accessible name. */
  export let label = "Sound level";
  export let testid: string | undefined = undefined;
  let className = "";
  export { className as class };

  let els: HTMLElement[] = [];
  let levels = new Float32Array(bars);
  let shown = new Float32Array(bars);
  let raf = 0;
  let live = false;

  $: if (levels.length !== bars) {
    levels = new Float32Array(bars);
    shown = new Float32Array(bars);
  }

  function frame() {
    const ok = read ? read(levels) : false;
    if (ok !== live) live = ok;
    for (let i = 0; i < bars; i++) {
      const target = ok ? levels[i] : 0;
      shown[i] = target > shown[i] ? target : shown[i] * 0.86 + target * 0.14;
      const el = els[i];
      if (el) el.style.transform = `scaleY(${(0.1 + 0.9 * shown[i]).toFixed(3)})`;
    }
    raf = requestAnimationFrame(frame);
  }

  onMount(() => {
    raf = requestAnimationFrame(frame);
  });
  onDestroy(() => cancelAnimationFrame(raf));
</script>

<div class="meter {className}" class:live role="img" aria-label={label} data-testid={testid}>
  {#each Array.from({ length: bars }, (_, i) => i) as i (i)}
    <span class="bar" bind:this={els[i]}></span>
  {/each}
</div>

<style>
  .meter {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: var(--meter-gap, 6%);
    height: var(--meter-height, 3rem);
  }
  .bar {
    flex: 1 1 0;
    max-width: var(--meter-bar, 0.6rem);
    height: 100%;
    border-radius: 9999px;
    background: var(--meter-color, var(--game-accent, #a855f7));
    opacity: 0.45;
    transform: scaleY(0.1);
    transform-origin: center;
    transition: opacity 200ms ease;
  }
  .live .bar { opacity: 1; }
</style>
