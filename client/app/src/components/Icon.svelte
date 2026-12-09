<script lang="ts">
  /**
   * Icon.svelte — one icon from lib/icons.ts.
   *
   * Full colour by default: bright fills with an outline that contrasts with
   * what is behind it (deep in light mode and on an IconTile, light on the
   * dark theme). `onLight` keeps the deep outline in both themes, for icons
   * on a surface that stays light (gold and silver podium bars). `mono` draws
   * it in the current text colour instead, for icons sitting on a coloured
   * button or badge.
   *
   * Decorative unless `label` is given; then it is announced as an image.
   * Sized 1em by default so it follows the surrounding text; pass `size`
   * (px number or any CSS length) to fix it.
   */
  import { getIcon, iconColorVars } from "../lib/icons";
  import type { IconName } from "../lib/icons";

  export let name: IconName;
  export let size: number | string | undefined = undefined;
  export let mono = false;
  export let onLight = false;
  export let label: string | undefined = undefined;
  let className = "";
  export { className as class };

  $: parts = getIcon(name).parts;
  $: length = typeof size === "number" ? `${size}px` : size;
  $: style = [mono ? "" : iconColorVars(name), length ? `width:${length};height:${length}` : ""].filter(Boolean).join(";");
</script>

<svg
  viewBox="0 0 24 24"
  class="ic {mono ? 'mono' : 'col'} {className}"
  class:on-light={onLight}
  {style}
  role={label ? "img" : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : "true"}
  focusable="false"
>
  {#each parts as p}
    {#if p.kind === "path"}<path d={p.d} class={p.c} />
    {:else if p.kind === "circle"}<circle cx={p.cx} cy={p.cy} r={p.r} class={p.c} />
    {:else if p.kind === "rect"}<rect x={p.x} y={p.y} width={p.w} height={p.h} rx={p.rx} class={p.c} />
    {:else}<text x={p.x} y={p.y} class={p.c}>{p.text}</text>
    {/if}
  {/each}
</svg>

<style>
  .ic {
    display: inline-block;
    flex: none;
    width: 1em;
    height: 1em;
    vertical-align: -0.15em;
    overflow: visible;
    fill: none;
    stroke: currentColor;
    stroke-width: 2;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .ic :global(.fat) { stroke-width: 2.6; }
  .ic :global(.thin) { stroke-width: 1.2; }
  .ic :global(.s),
  .ic :global(.s0),
  .ic :global(.t) { stroke: none; }
  .ic :global(.t) {
    fill: currentColor;
    font: 800 7.5px "Plus Jakarta Sans Variable", system-ui, sans-serif;
    text-anchor: middle;
  }

  /* Full colour. --dd is the deep outline; --d is the outline actually used,
     light on the dark theme so it shows against dark surfaces. */
  .col {
    --dd: color-mix(in srgb, var(--c1) 28%, #1a1030);
    --d: color-mix(in srgb, var(--c1) 35%, #ffffff);
    stroke: var(--d);
  }
  :global(.light) .col,
  :global(.icon-tile) .col,
  .col.on-light { --d: var(--dd); }
  .col :global(.f) { fill: var(--c1); }
  .col :global(.g) { fill: var(--c2); }
  .col :global(.h) { fill: var(--c3); }
  .col :global(.i) { fill: var(--c4); }
  .col :global(.w) { fill: #fff; }
  .col :global(.s),
  .col :global(.t) { fill: var(--dd); }
  .col :global(.dk) { stroke: var(--dd); }
  .col :global(.x) { stroke: #fff; }
  .col :global(.k) { stroke: var(--c1); }
  .col :global(.k2) { stroke: var(--c2); }
  :global(.light) .col :global(.k),
  :global(.icon-tile) .col :global(.k),
  .col.on-light :global(.k) { stroke: color-mix(in srgb, var(--c1) 78%, #1a1030); }
  :global(.light) .col :global(.k2),
  :global(.icon-tile) .col :global(.k2),
  .col.on-light :global(.k2) { stroke: color-mix(in srgb, var(--c2) 78%, #1a1030); }

  /* One colour: outline in currentColor, fills as a soft tint of it. */
  .mono :global(.f),
  .mono :global(.g),
  .mono :global(.h),
  .mono :global(.i) { fill: color-mix(in srgb, currentColor 22%, transparent); }
  .mono :global(.s) { fill: currentColor; }
</style>
