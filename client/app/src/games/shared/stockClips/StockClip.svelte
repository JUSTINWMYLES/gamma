<script lang="ts">
  /**
   * StockClip.svelte — one built-in stock clip: a short, silent, looping
   * cartoon scene drawn in SVG (see `catalogue.ts`). Self-contained, so any
   * game can use it where it would show a GIF:
   *
   *   <StockClip id="stock:villain-cackle" size={240} playing restartKey={n} />
   *
   *   id          a catalogue id (`stock:<slug>`); unknown ids draw a placeholder
   *   size        width (px number or any CSS length; height follows 16:10).
   *               Omit it to fill the parent (the scene is cropped to cover it).
   *   playing     false freezes the scene on its current frame
   *   restartKey  change it to restart the scene from its first frame
   *   fit         "cover" (default, crops like object-fit) or "contain"
   *
   * Every scene's parts share one loop length (`loopMs`), so a restart lines
   * up the whole scene. Scenes animate transform/opacity only; under
   * prefers-reduced-motion the global rule stops them on a still pose.
   */
  import { stockClipEntry } from "./catalogue";
  import EvilScenes from "./scenes/EvilScenes.svelte";
  import AnimalScenes from "./scenes/AnimalScenes.svelte";
  import VehicleScenes from "./scenes/VehicleScenes.svelte";
  import YellScenes from "./scenes/YellScenes.svelte";
  import DanceScenes from "./scenes/DanceScenes.svelte";
  import SportScenes from "./scenes/SportScenes.svelte";

  export let id: string;
  export let size: number | string | undefined = undefined;
  export let playing = true;
  export let restartKey: unknown = 0;
  export let fit: "cover" | "contain" = "cover";
  /** Accessible name; defaults to the clip's catalogue label. */
  export let label: string | undefined = undefined;
  let className = "";
  export { className as class };

  const SCENES = {
    evil: EvilScenes,
    animal: AnimalScenes,
    vehicle: VehicleScenes,
    yell: YellScenes,
    dance: DanceScenes,
    sport: SportScenes,
  } as const;

  $: entry = stockClipEntry(id);
  $: scene = entry ? SCENES[entry.scene] : null;
  $: width = typeof size === "number" ? `${size}px` : size;
  $: style = [
    `--sc-backdrop:${entry?.backdrop ?? "#2a1f45"}`,
    width ? `width:${width};aspect-ratio:16/10` : "",
  ].filter(Boolean).join(";");
</script>

<div
  class="stock-clip {className}"
  class:fill={!width}
  class:paused={!playing}
  {style}
  role="img"
  aria-label={label ?? entry?.label ?? "Clip"}
  data-testid="stock-clip"
  data-clip-id={id}
>
  {#key restartKey}
    {#if scene && entry}
      <svelte:component this={scene} variant={entry.variant} {fit} />
    {:else}
      <svg viewBox="0 0 160 100" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
        <rect width="160" height="100" fill="#2a1f45" />
        <g transform="translate(80 50)">
          <rect x="-26" y="-18" width="52" height="36" rx="6" fill="none" stroke="#a78bfa" stroke-width="3" />
          <path d="M-6 -9 L10 0 L-6 9 Z" fill="#a78bfa" />
        </g>
      </svg>
    {/if}
  {/key}
</div>

<style>
  .stock-clip {
    position: relative;
    display: block;
    overflow: hidden;
    background: var(--sc-backdrop);
    line-height: 0;
  }
  .stock-clip.fill {
    width: 100%;
    height: 100%;
  }
  .stock-clip :global(svg) {
    display: block;
    width: 100%;
    height: 100%;
  }
  .stock-clip.paused :global(*) {
    animation-play-state: paused !important;
  }
</style>
