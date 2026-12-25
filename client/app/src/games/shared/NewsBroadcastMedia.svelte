<script lang="ts">
  /**
   * NewsBroadcastMedia.svelte — one News Broadcast visual, filling its parent:
   * a built-in stock clip (`<StockClip>`), a GIF/clip from search (an mp4 for
   * "full", the small preview image for "thumb" grids), or the stock frame.
   * Media that fails to load falls back to the stock frame
   * ("Technical Difficulties"), as the design asks.
   */
  import StockClip from "./stockClips/StockClip.svelte";
  import { FALLBACK_MEDIA, isStockClipMedia, isVideoMedia, mediaUrl, type MediaEntry } from "./newsBroadcast";

  export let media: MediaEntry | null | undefined;
  export let variant: "thumb" | "full" = "full";
  export let fit: "cover" | "contain" = "cover";
  /** Stock clips only: false freezes the scene (grids animate just the pick). */
  export let playing = true;
  let className = "";
  export { className as class };

  let failedKey = "";
  $: key = media ? `${media.provider}:${media.providerAssetId}:${variant}` : "none";
  $: failed = failedKey === key;
  $: stock = !failed && isStockClipMedia(media);
  $: video = !failed && variant === "full" && isVideoMedia(media);
  $: src = failed ? FALLBACK_MEDIA.previewUrl : mediaUrl(media, variant);
  $: label = media?.label ?? FALLBACK_MEDIA.label;

  function onError() {
    failedKey = key;
  }
</script>

<div class="nb-media {className}" data-testid="nb-media" data-media-provider={media?.provider ?? "none"}>
  {#if stock && media}
    <StockClip id={media.providerAssetId} {playing} {fit} {label} />
  {:else if video}
    {#key src}
      <video class="nb-fill" class:contain={fit === "contain"} {src} autoplay muted loop playsinline aria-label={label} on:error={onError}></video>
    {/key}
  {:else}
    <img class="nb-fill" class:contain={fit === "contain"} {src} alt={label} loading="lazy" on:error={onError} />
  {/if}
</div>

<style>
  .nb-media {
    position: relative;
    display: block;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: #0b1230;
    line-height: 0;
  }
  .nb-fill {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
  }
  .nb-fill.contain {
    object-fit: contain;
  }
</style>
