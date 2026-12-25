<script lang="ts">
  /**
   * WantedMiniPoster.svelte — a small parchment wanted poster: number badge,
   * portrait, outlaw name and reward line. The TV's vote grid sizes it in
   * px from the screen (`width`, 3:4); on phones it fills its grid cell.
   * Everything inside is in `em`, so it scales with its own font size.
   */
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import type { PlayerState } from "../../../../shared/types";
  import { DEFAULT_PLAYER_STATE } from "../../../../shared/types";
  import type { WantedPosterViewData } from "../../components/WantedPosterCard.svelte";

  export let poster: WantedPosterViewData;
  export let number: number | null = null;
  /** Fixed width in px (height follows at 4:3); omit to fill the parent. */
  export let width: number | null = null;
  /** Portrait size in px when `width` is not set. */
  export let portraitPx = 64;
  export let highlight = false;
  export let dim = false;

  const ASPECT = 4 / 3;

  $: nameLine = poster.characterName?.trim() || "Unknown Outlaw";
  $: bountyLine = poster.bounty?.trim() || "Reward negotiable";
  $: portraitPlayer = {
    ...DEFAULT_PLAYER_STATE,
    id: `wanted-${poster.characterCreatorId || poster.authorId || "mystery"}`,
    name: nameLine,
    isConnected: true,
    iconDesign: poster.portraitDesign ?? "",
  } satisfies PlayerState;
  $: fixed = typeof width === "number" && width > 0;
  $: portrait = fixed ? Math.max(24, Math.round((width ?? 0) * 0.46)) : portraitPx;
  $: style = fixed
    ? `width:${width}px;height:${Math.round((width ?? 0) * ASPECT)}px;font-size:${((width ?? 0) * 0.078).toFixed(1)}px`
    : "";
</script>

<div class="mini" class:fixed class:highlight class:dim {style} data-testid="wa-mini-poster">
  {#if number !== null}
    <span class="mini-num" aria-label={`Poster ${number}`}>{number}</span>
  {/if}
  <p class="mini-wanted" aria-hidden="true">Wanted</p>
  <span class="mini-portrait"><PlayerIcon player={portraitPlayer} size={portrait} /></span>
  <p class="mini-name">{nameLine}</p>
  <p class="mini-bounty"><span class="sr-only">Reward: </span>{bountyLine}</p>
  <slot />
</div>

<style>
  .mini {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.32em;
    width: 100%;
    min-width: 0;
    padding: 0.7em 0.6em 0.75em;
    font-size: 14px;
    color: #4d2208;
    text-align: center;
    border-radius: 0.9em;
    border: 0.15em solid rgba(91, 47, 18, 0.7);
    background:
      radial-gradient(circle at top, rgba(255, 242, 207, 0.92), rgba(243, 227, 186, 0.98) 45%, rgba(219, 183, 116, 0.98) 100%),
      #f3e3ba;
    box-shadow: 0 0.6em 1.4em -0.6em rgba(28, 12, 3, 0.55), inset 0 0 0 0.12em rgba(255, 250, 234, 0.3);
    transition: transform 320ms cubic-bezier(0.2, 0.9, 0.3, 1.2), opacity 320ms ease, box-shadow 320ms ease;
  }
  .mini.fixed {
    justify-content: center;
    padding: 0.6em 0.5em;
  }
  .mini.highlight {
    transform: scale(1.04) rotate(-1deg);
    box-shadow:
      0 0 0 0.22em #ffd166,
      0 0 2.2em 0.2em rgba(255, 196, 80, 0.45),
      0 1em 2em -0.8em rgba(28, 12, 3, 0.6);
    z-index: 2;
  }
  .mini.dim {
    opacity: 0.72;
  }
  .mini-num {
    position: absolute;
    top: -0.5em;
    left: -0.45em;
    display: grid;
    place-items: center;
    min-width: 1.9em;
    height: 1.9em;
    padding: 0 0.35em;
    border-radius: 999px;
    font-family: var(--font-display);
    font-size: 1.15em;
    line-height: 1;
    color: #fff8ea;
    background: #8a2a10;
    border: 0.12em solid #fff1d6;
    box-shadow: 0 0.2em 0.5em rgba(40, 14, 2, 0.45);
  }
  .mini-wanted {
    margin: 0;
    font-family: var(--font-display);
    font-size: 1.45em;
    line-height: 0.9;
    letter-spacing: 0.16em;
    text-indent: 0.16em;
  }
  .mini-portrait {
    display: grid;
    place-items: center;
    padding: 0.22em;
    border-radius: 999px;
    border: 0.12em solid rgba(91, 47, 18, 0.55);
    background: rgba(255, 255, 255, 0.35);
  }
  .mini-name {
    margin: 0;
    max-width: 100%;
    font-weight: 900;
    font-size: 1.05em;
    line-height: 1.1;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    overflow-wrap: anywhere;
    display: -webkit-box;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  .mini-bounty {
    margin: 0;
    max-width: 100%;
    font-weight: 800;
    font-size: 0.86em;
    line-height: 1.15;
    color: #7a2a0c;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
</style>
