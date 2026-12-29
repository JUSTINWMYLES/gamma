<script lang="ts">
  /**
   * DreamPitchDrawing.svelte — Renders a player's serialized IconDesign outfit
   * drawing cleanly in a rounded-square frame (without circular avatar cropping).
   * Reuses `client/shared/playerIconDesign.ts` for parsing and color validation.
   */
  import {
    DEFAULT_BRUSH_COLOR,
    DEFAULT_ICON_BG,
    DEFAULT_TEXT_COLOR,
    ICON_VIEWBOX_SIZE,
    getIconStrokeRenderWidth,
    iconDesignHasVisibleContent,
    isSafeIconColor,
    parseIconDesign,
    type IconDesign,
  } from "../../../../shared/playerIconDesign";

  export let serialized: string | null | undefined = null;
  export let designOverride: IconDesign | null = null;
  export let alt = "Outfit drawing";
  let className = "";
  export { className as class };

  $: design = designOverride ?? parseIconDesign(serialized);
  $: hasContent = iconDesignHasVisibleContent(design);
  $: bgColor = design && isSafeIconColor(design.bgColor) ? design.bgColor : DEFAULT_ICON_BG;
  $: textColor = design?.text && isSafeIconColor(design.text.color) ? design.text.color : DEFAULT_TEXT_COLOR;

  const safeStrokeColor = (c: string) => (isSafeIconColor(c) ? c : DEFAULT_BRUSH_COLOR);

  function pointsToPath(points: Array<{ x: number; y: number }>): string {
    if (points.length === 0) return "";
    const [first, ...rest] = points;
    return `M ${first.x} ${first.y} ${rest.map((pt) => `L ${pt.x} ${pt.y}`).join(" ")}`;
  }
</script>

<div
  class="dp-drawing relative overflow-hidden select-none {className}"
  style="background-color:{bgColor};"
  role="img"
  aria-label={alt}
  data-testid="dp-outfit-drawing"
>
  {#if design && hasContent}
    <svg
      class="block w-full h-full"
      viewBox={`0 0 ${ICON_VIEWBOX_SIZE} ${ICON_VIEWBOX_SIZE}`}
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
    >
      <rect x="0" y="0" width={ICON_VIEWBOX_SIZE} height={ICON_VIEWBOX_SIZE} fill={bgColor} />
      {#each design.strokes as stroke}
        {#if stroke.points.length === 1}
          <circle
            cx={stroke.points[0].x}
            cy={stroke.points[0].y}
            r={getIconStrokeRenderWidth(stroke.size) / 2}
            fill={safeStrokeColor(stroke.color)}
          />
        {:else}
          <path
            d={pointsToPath(stroke.points)}
            fill="none"
            stroke={safeStrokeColor(stroke.color)}
            stroke-width={getIconStrokeRenderWidth(stroke.size)}
            stroke-linecap="round"
            stroke-linejoin="round"
          />
        {/if}
      {/each}
    </svg>

    {#each design.stickers as sticker}
      <span
        class="absolute leading-none pointer-events-none"
        style="left:{sticker.x}%;top:{sticker.y}%;transform:translate(-50%,-50%);font-size:{sticker.size}%;"
      >{sticker.emoji}</span>
    {/each}

    {#if design.text?.value}
      <span
        class="absolute font-black leading-none tracking-tight pointer-events-none whitespace-nowrap"
        style="left:{design.text.x}%;top:{design.text.y}%;transform:translate(-50%,-50%);color:{textColor};text-shadow:0 1px 2px rgba(0,0,0,0.45);"
      >{design.text.value}</span>
    {/if}
  {:else}
    <div class="w-full h-full flex items-center justify-center text-white/45 text-xs font-semibold">
      No outfit sketch
    </div>
  {/if}
</div>

<style>
  .dp-drawing {
    aspect-ratio: 1 / 1;
  }
</style>
