<script lang="ts">
  /**
   * MedicalStoryDoneRow — Medical Story's live "who's in" row (review M3/V4).
   * Each expected player's sticker: dimmed with a little typing indicator
   * while they're still writing/voting, then full colour with a popping
   * check badge. Done players come first so "+N" never hides a fresh tick;
   * at most `max` stickers (the TV caps at two rows).
   */
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import type { PlayerState } from "../../../../shared/types";

  export let expectedIds: readonly string[];
  export let doneIds: readonly string[];
  export let playerOf: (id: string) => PlayerState | undefined;
  /** Sticker size in px (the TV derives it from the window height). */
  export let size = 36;
  export let max = 12;
  /** Overlapping stack without typing dots (phone waiting panels). */
  export let compact = false;

  $: done = new Set(doneIds);
  $: ordered = [...expectedIds].sort((a, b) => Number(done.has(b)) - Number(done.has(a)));
  $: shown = ordered.length > max ? ordered.slice(0, Math.max(0, max - 1)) : ordered;
  $: more = ordered.length - shown.length;
</script>

<ul class="msd" class:compact style="--sz:{size}px" aria-label="{doneIds.length} of {expectedIds.length} in" data-testid="ms-done-row">
  {#each shown as id (id)}
    {@const player = playerOf(id)}
    <li class="who" class:done={done.has(id)} title={player?.name ?? ""} data-testid="ms-done-{done.has(id) ? 'yes' : 'no'}">
      <span class="face"><PlayerIcon {player} {size} /></span>
      {#if done.has(id)}
        <span class="badge"><Icon name="check" size="100%" /></span>
      {:else if !compact}
        <span class="typing" aria-hidden="true"><i></i><i></i><i></i></span>
      {/if}
    </li>
  {/each}
  {#if more > 0}
    <li class="more">+{more}</li>
  {/if}
</ul>

<style>
  .msd {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: calc(var(--sz) * 0.28);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .msd.compact { gap: 0; flex-wrap: nowrap; }
  .msd.compact .who + .who,
  .msd.compact .more { margin-left: calc(var(--sz) * -0.22); }
  .who {
    position: relative;
    width: var(--sz);
    height: var(--sz);
    opacity: 0.45;
    filter: grayscale(0.7);
    transform: scale(0.9);
    transition: opacity 220ms ease, transform 320ms cubic-bezier(0.2, 0.9, 0.3, 1.4), filter 220ms ease;
  }
  .who.done {
    opacity: 1;
    filter: none;
    transform: scale(1);
  }
  .face {
    display: block;
    width: 100%;
    height: 100%;
    border-radius: 9999px;
    box-shadow: 0 0 0 2px var(--bg-surface);
  }
  .badge {
    position: absolute;
    right: calc(var(--sz) * -0.12);
    bottom: calc(var(--sz) * -0.12);
    width: calc(var(--sz) * 0.46);
    height: calc(var(--sz) * 0.46);
    display: grid;
    place-items: center;
    border-radius: 9999px;
    background: var(--bg-surface);
    animation: msd-pop 300ms cubic-bezier(0.2, 0.9, 0.3, 1.5) both;
  }
  .typing {
    position: absolute;
    left: 50%;
    bottom: calc(var(--sz) * -0.2);
    display: flex;
    gap: calc(var(--sz) * 0.05);
    padding: calc(var(--sz) * 0.05) calc(var(--sz) * 0.08);
    border-radius: 9999px;
    background: var(--bg-surface);
    border: 1px solid var(--border-default);
    transform: translateX(-50%);
  }
  .typing i {
    width: calc(var(--sz) * 0.09);
    height: calc(var(--sz) * 0.09);
    border-radius: 9999px;
    background: var(--game-accent);
    animation: msd-type 1s ease-in-out infinite;
  }
  .typing i:nth-child(2) { animation-delay: 150ms; }
  .typing i:nth-child(3) { animation-delay: 300ms; }
  .more {
    min-width: var(--sz);
    height: var(--sz);
    padding: 0 calc(var(--sz) * 0.2);
    display: grid;
    place-items: center;
    border-radius: 9999px;
    background: var(--bg-surface-alt);
    border: 1px solid var(--border-default);
    color: var(--text-secondary);
    font-weight: 800;
    font-size: calc(var(--sz) * 0.36);
  }
  @keyframes msd-pop {
    0% { transform: scale(0.5); opacity: 0; }
    65% { transform: scale(1.15); opacity: 1; }
    100% { transform: scale(1); opacity: 1; }
  }
  @keyframes msd-type {
    0%, 100% { transform: translateY(0); opacity: 0.45; }
    40% { transform: translateY(-35%); opacity: 1; }
  }
</style>
