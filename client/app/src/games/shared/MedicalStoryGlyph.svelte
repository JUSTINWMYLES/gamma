<script lang="ts">
  /**
   * MedicalStoryGlyph — a Medical Story role/phase/meta glyph: the icon from
   * lib/icons.ts (plain or on an IconTile), or the emoji while a drafted icon
   * (bandage, thermometer, nurse-cap, scalpel, flask) is still to be added.
   */
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import type { Glyph } from "./medicalStory";

  export let glyph: Glyph;
  /** Draw it on a pastel tile (IconTile). */
  export let tile = false;
  /** Tile size, or the icon size without a tile (any CSS length). */
  export let size: string | undefined = undefined;
  export let label: string | undefined = undefined;
  let className = "";
  export { className as class };
</script>

{#if glyph.icon}
  {#if tile}
    <IconTile name={glyph.icon} size={size ?? "3.5rem"} {label} class={className} />
  {:else}
    <Icon name={glyph.icon} {size} {label} class={className} />
  {/if}
{:else}
  <span
    class="ms-emoji {className}"
    class:ms-emoji-tile={tile}
    style={size ? `--ms-glyph:${size}` : undefined}
    role={label ? "img" : undefined}
    aria-label={label}
    aria-hidden={label ? undefined : "true"}
  >{glyph.emoji}</span>
{/if}

<style>
  .ms-emoji {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: var(--ms-glyph, 1em);
    height: var(--ms-glyph, 1em);
    font-size: calc(var(--ms-glyph, 1em) * 0.9);
    line-height: 1;
  }
  .ms-emoji-tile {
    width: var(--ms-glyph, 3.5rem);
    height: var(--ms-glyph, 3.5rem);
    font-size: calc(var(--ms-glyph, 3.5rem) * 0.55);
    border-radius: calc(var(--ms-glyph, 3.5rem) * 0.32);
    background: color-mix(in srgb, #5eead4 34%, #f4f1ff);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, #5eead4 38%, transparent);
  }
  :global(.light) .ms-emoji-tile { background: color-mix(in srgb, #5eead4 24%, #ffffff); }
</style>
