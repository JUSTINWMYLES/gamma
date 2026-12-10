<script lang="ts">
  /**
   * MazeArrow.svelte — Escape Maze's direction arrow (wedge pad, team role
   * badge, team roster). A chunky sticker arrow on the icons.ts 24-unit
   * grid, rotated to face `direction`. Stand-in for a shared `arrow` icon
   * (requested in the hand-off); decorative unless `label` is given.
   */
  import { directionAngle } from "./escapeMaze";

  export let direction: string = "up";
  /** Any CSS length; defaults to 1em so it follows the text size. */
  export let size: string = "1em";
  export let fill: string = "#5ee07e";
  export let outline: string = "#173d24";
  export let label: string | undefined = undefined;
</script>

<svg
  viewBox="0 0 24 24"
  class="maze-arrow"
  style="width:{size};height:{size};transform:rotate({directionAngle(direction)}deg)"
  role={label ? "img" : undefined}
  aria-label={label}
  aria-hidden={label ? undefined : "true"}
  focusable="false"
>
  <path d="M12 3.2 20.6 11.8H15.4V20.8H8.6V11.8H3.4Z" fill={fill} stroke={outline} />
</svg>

<style>
  .maze-arrow {
    display: inline-block;
    flex: none;
    overflow: visible;
    vertical-align: -0.15em;
    stroke-width: 2;
    stroke-linejoin: round;
    stroke-linecap: round;
  }
</style>
