<script lang="ts">
  /**
   * TierDoneRow — S-Tier Ranking's "who's in" row: each expected player's
   * sticker, dimmed until they're done, then popping to full colour with a
   * check badge. Used for entries and rankings on the phone and the TV.
   * Caps at `max` stickers with a "+N" bubble so 16 players never overflow.
   */
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import type { PlayerState } from "../../../../shared/types";

  export let players: { id: string; player: PlayerState | undefined }[];
  export let doneIds: readonly string[];
  export let size = 32;
  export let max = 16;

  $: done = new Set(doneIds);
  // Done players first so the "+N" never hides a fresh tick.
  $: ordered = [...players].sort((a, b) => Number(done.has(b.id)) - Number(done.has(a.id)));
  $: shown = ordered.length > max ? ordered.slice(0, Math.max(0, max - 1)) : ordered;
  $: more = ordered.length - shown.length;
</script>

<ul class="tdr" style="--sz:{size}px" aria-label="{doneIds.length} of {players.length} done">
  {#each shown as p (p.id)}
    <li class="who" class:done={done.has(p.id)} title={p.player?.name ?? ""} data-testid="tr-done-{done.has(p.id) ? 'yes' : 'no'}">
      <PlayerIcon player={p.player} {size} />
      {#if done.has(p.id)}
        <span class="badge"><Icon name="check" size="100%" /></span>
      {/if}
    </li>
  {/each}
  {#if more > 0}
    <li class="more">+{more}</li>
  {/if}
</ul>

<style>
  .tdr {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: calc(var(--sz) * 0.22);
    margin: 0;
    padding: 0;
    list-style: none;
  }
  .who {
    position: relative;
    width: var(--sz);
    height: var(--sz);
    opacity: 0.38;
    filter: grayscale(0.8);
    transform: scale(0.9);
    transition: opacity 220ms ease, transform 320ms cubic-bezier(0.2, 0.9, 0.3, 1.4), filter 220ms ease;
  }
  .who.done {
    opacity: 1;
    filter: none;
    transform: scale(1);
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
    animation: tdr-pop 420ms cubic-bezier(0.2, 0.9, 0.3, 1.5) both;
  }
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
  @keyframes tdr-pop {
    from { transform: scale(0); opacity: 0; }
  }
</style>
