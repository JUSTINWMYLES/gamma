<script lang="ts">
  import type { PlayerState } from "../../../shared/types";
  import {
    DEFAULT_BRUSH_COLOR,
    DEFAULT_ICON_BG,
    DEFAULT_TEXT_COLOR,
    designFromPlayer,
    isSafeIconColor,
    readableTextOn,
    getIconStrokeRenderWidth,
    ICON_VIEWBOX_SIZE,
    iconDesignHasVisibleContent,
    type IconDesign,
  } from "../../../shared/playerIconDesign";

  /** May be missing briefly (e.g. a bracket slot whose player just left). */
  export let player: Pick<PlayerState, "name" | "iconDesign" | "iconEmoji" | "iconText" | "iconBgColor"> | null | undefined;
  export let size: number = 28;
  export let designOverride: IconDesign | null = null;

  $: design = designOverride ?? designFromPlayer(player);
  $: hasVisibleDesign = iconDesignHasVisibleContent(design);
  $: fallbackText = Array.from(player?.name ?? "")[0]?.toUpperCase() || "?";
  // CLI-06: colours end up in inline styles — only strict hex gets through.
  $: bgColor = isSafeIconColor(design.bgColor) ? design.bgColor : DEFAULT_ICON_BG;
  $: textColor = isSafeIconColor(design.text?.color) ? design.text!.color : DEFAULT_TEXT_COLOR;
  const strokeColor = (c: string) => (isSafeIconColor(c) ? c : DEFAULT_BRUSH_COLOR);
  $: fontSize = Math.round(size * 0.4);
  // The fallback initial sits on bgColor, not on the page, so its colour must
  // follow the circle (it used the theme's text colour: navy on indigo in light mode).
  $: initialColor = readableTextOn(bgColor);

  function pointsToPath(points: Array<{ x: number; y: number }>): string {
    if (points.length === 0) return "";
    const [first, ...rest] = points;
    return `M ${first.x} ${first.y} ${rest.map((point) => `L ${point.x} ${point.y}`).join(" ")}`;
  }
</script>

<span
  class="relative inline-flex items-center justify-center rounded-full flex-shrink-0 overflow-hidden select-none border border-white/10 bg-app-surface-dim"
  style="width:{size}px;height:{size}px;background-color:{bgColor};"
  title={player?.name ?? ""}
>
  {#if hasVisibleDesign}
    <svg class="absolute inset-0 w-full h-full" viewBox={`0 0 ${ICON_VIEWBOX_SIZE} ${ICON_VIEWBOX_SIZE}`} aria-hidden="true">
      <circle cx={ICON_VIEWBOX_SIZE / 2} cy={ICON_VIEWBOX_SIZE / 2} r={ICON_VIEWBOX_SIZE / 2} fill={bgColor} />
      {#each design.strokes as stroke}
        {#if stroke.points.length === 1}
          <circle
            cx={stroke.points[0].x}
            cy={stroke.points[0].y}
            r={getIconStrokeRenderWidth(stroke.size) / 2}
            fill={strokeColor(stroke.color)}
          />
        {:else}
          <path
            d={pointsToPath(stroke.points)}
            fill="none"
            stroke={strokeColor(stroke.color)}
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
        style="left:calc({sticker.x}% - {(sticker.size / 2 / 100) * size}px);top:calc({sticker.y}% - {(sticker.size / 2 / 100) * size}px);font-size:{(sticker.size / 100) * size}px;"
      >{sticker.emoji}</span>
    {/each}

    {#if design.text?.value}
      <span
        class="absolute font-black leading-none tracking-tight pointer-events-none whitespace-nowrap"
        style="left:{design.text.x}%;top:{design.text.y}%;transform:translate(-50%, -50%);font-size:{(design.text.size / 100) * size}px;color:{textColor};text-shadow:0 1px 2px rgba(0,0,0,0.45);"
      >{design.text.value}</span>
    {/if}
  {:else}
    <span class="font-bold leading-none tracking-tight" style="font-size:{fontSize}px;color:{initialColor};">{fallbackText}</span>
  {/if}
</span>
