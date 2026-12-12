<script lang="ts">
  /**
   * A category's icon on a soft tile (IconTile), or its emoji on a matching
   * tile while the icon isn't in lib/icons.ts yet (see categoryIcons.ts).
   */
  import IconTile from "../../../components/IconTile.svelte";
  import { categoryGlyph } from "./categoryIcons";

  export let icon: string | undefined;
  /** Any CSS length. */
  export let size = "3rem";
  let className = "";
  export { className as class };

  $: glyph = categoryGlyph(icon);
</script>

{#if glyph.icon}
  <IconTile name={glyph.icon} {size} class={className} />
{:else}
  <span class="emoji-tile {className}" style="--ts:{size}" aria-hidden="true">{glyph.emoji}</span>
{/if}

<style>
  .emoji-tile {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: var(--ts);
    height: var(--ts);
    border-radius: calc(var(--ts) * 0.32);
    font-size: calc(var(--ts) * 0.55);
    line-height: 1;
    background: color-mix(in srgb, var(--game-accent, #a855f7) 30%, #f4f1ff);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--game-accent, #a855f7) 38%, transparent);
  }
  :global(.light) .emoji-tile { background: color-mix(in srgb, var(--game-accent, #a855f7) 20%, #ffffff); }
</style>
