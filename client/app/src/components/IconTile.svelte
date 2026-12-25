<script lang="ts">
  /**
   * IconTile.svelte — an Icon on a soft rounded tile in the icon's own main
   * colour (the shape of the landing and role-select tiles). Pastel in both
   * themes, so the icon keeps its deep outline. `size` is any CSS length.
   */
  import Icon from "./Icon.svelte";
  import { iconTileColor } from "../lib/icons";
  import type { IconName } from "../lib/icons";

  export let name: IconName;
  export let size = "3.5rem";
  export let label: string | undefined = undefined;
  let className = "";
  export { className as class };
</script>

<span class="icon-tile {className}" style="--tc:{iconTileColor(name)};--ts:{size}">
  <Icon {name} {label} />
</span>

<style>
  .icon-tile {
    display: inline-grid;
    place-items: center;
    flex: none;
    width: var(--ts);
    height: var(--ts);
    border-radius: calc(var(--ts) * 0.32);
    background: color-mix(in srgb, var(--tc) 34%, #f4f1ff);
    box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--tc) 38%, transparent);
  }
  :global(.light) .icon-tile { background: color-mix(in srgb, var(--tc) 24%, #ffffff); }
  .icon-tile :global(.ic) {
    width: 57%;
    height: 57%;
  }
</style>
