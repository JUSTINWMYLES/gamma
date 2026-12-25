<script lang="ts">
  /**
   * WantedPosterFit.svelte — lays its content out at a fixed natural width,
   * then scales it (transform only) to fit the box it sits in, so a full
   * wanted poster fits a 720p or 4:3 TV stage without clipping or scrolling.
   * The box must get its size from its parent (grid cell / flex item).
   */
  /** Natural layout width of the content, px. */
  export let width = 560;
  /** Grow on big screens, but not past this. */
  export let maxScale = 1.5;

  let boxW = 0;
  let boxH = 0;
  let innerH = 0;
  $: scale = boxW > 0 && boxH > 0 && innerH > 0 ? Math.min(maxScale, boxW / width, boxH / innerH) : 0;
</script>

<div class="fit-box" bind:clientWidth={boxW} bind:clientHeight={boxH}>
  <div
    class="fit-inner"
    style="width:{width}px;transform:translate(-50%, -50%) scale({scale || 1});opacity:{scale > 0 ? 1 : 0}"
    bind:clientHeight={innerH}
  >
    <slot />
  </div>
</div>

<style>
  .fit-box {
    position: relative;
    width: 100%;
    height: 100%;
    min-width: 0;
    min-height: 0;
  }
  .fit-inner {
    position: absolute;
    left: 50%;
    top: 50%;
    transform-origin: center center;
  }
</style>
