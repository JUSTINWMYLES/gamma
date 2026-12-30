<script lang="ts">
  /**
   * The clip a dub goes over: a built-in stock clip (`stock:<slug>`, drawn in
   * SVG) or a GIF URL. Both restart from their first frame when `restartKey`
   * changes, which is how a dub lines up with the action:
   *
   *   • stock clips remount their scene (and `playing=false` freezes it);
   *   • a GIF can't be rewound, so a restart shows it under a fresh URL
   *     (`?gr=<n>`), which browsers decode and play from frame one. With
   *     `preloadRestart` the next URL is fetched ahead of time so the restart
   *     is instant. A GIF ignores `playing` (it can't be paused).
   */
  import { onDestroy } from "svelte";
  import StockClip from "../stockClips/StockClip.svelte";
  import { looksLikeStockClip } from "../stockClips/catalogue";

  export let src: string;
  export let label = "";
  export let playing = true;
  export let restartKey: unknown = 0;
  export let fit: "cover" | "contain" = "cover";
  /** Fetch the next restart's GIF URL now (e.g. during a lead-in). */
  export let preloadRestart = false;
  /** Let the browser defer an off-screen GIF (pick grids). */
  export let lazy = false;
  export let testid: string | undefined = undefined;
  let className = "";
  export { className as class };

  $: isStock = looksLikeStockClip(src);

  let restarts = 0;
  let lastKey: unknown = restartKey;
  let lastSrc = src;
  let gifSrc = src;
  let preloader: HTMLImageElement | null = null;

  function freshUrl(url: string, n: number): string {
    if (n === 0) return url;
    try {
      const u = new URL(url, window.location.href);
      u.searchParams.set("gr", String(n));
      return u.toString();
    } catch {
      return url;
    }
  }

  $: if (src !== lastSrc) {
    lastSrc = src;
    restarts = 0;
    gifSrc = src;
    lastKey = restartKey;
  }
  $: if (restartKey !== lastKey) {
    lastKey = restartKey;
    if (!isStock) {
      restarts += 1;
      gifSrc = freshUrl(src, restarts);
    }
  }
  $: if (preloadRestart && !isStock && typeof Image !== "undefined") {
    const next = freshUrl(src, restarts + 1);
    if (preloader?.src !== next) {
      preloader = new Image();
      preloader.src = next;
    }
  }

  /** A host that rejects the extra query: fall back to the plain URL. */
  function onGifError() {
    if (gifSrc !== src) gifSrc = src;
  }

  onDestroy(() => {
    preloader = null;
  });
</script>

{#if isStock}
  <StockClip id={src} {playing} {restartKey} {fit} label={label || undefined} class="clip-media {className}" />
{:else}
  <div class="clip-media gif-frame {className}" data-testid={testid ?? "gif-clip"}>
    {#key gifSrc}
      <img
        src={gifSrc}
        alt={label}
        class:contain={fit === "contain"}
        loading={lazy ? "lazy" : "eager"}
        decoding="async"
        draggable="false"
        on:error={onGifError}
      />
    {/key}
  </div>
{/if}

<style>
  .gif-frame {
    display: block;
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #1c1530;
    line-height: 0;
  }
  .gif-frame img {
    position: absolute;
    inset: 0;
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .gif-frame img.contain { object-fit: contain; }
</style>
