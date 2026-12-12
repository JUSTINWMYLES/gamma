<script lang="ts">
  /**
   * WesternStandoffPick.svelte — the spectator's "Who wins?" card (phone).
   *
   * Two big buttons, one per duelist, with how many spectators back each and
   * a split bar. Open from the duel preview until "Steady…"; then the pick is
   * locked (lock badge) and the buttons go inert. The parent sends the pick
   * (`on:pick` → `{ action: "standoff_pick", side }`); this component never
   * talks to the room.
   */
  import { createEventDispatcher } from "svelte";
  import type { PlayerState } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";

  export let p1: PlayerState | undefined = undefined;
  export let p2: PlayerState | undefined = undefined;
  export let p1Name = "";
  export let p2Name = "";
  export let side1Count = 0;
  export let side2Count = 0;
  /** 0 = no pick yet. */
  export let myPick: 0 | 1 | 2 = 0;
  /** Picking is allowed right now. */
  export let open = false;
  export let locked = false;
  export let bonus = 0;
  export let isPractice = false;

  const dispatch = createEventDispatcher<{ pick: 1 | 2 }>();

  $: total = side1Count + side2Count;
  $: share1 = total > 0 ? side1Count / total : 0.5;
  $: options = [
    { side: 1 as const, player: p1, name: p1Name, count: side1Count },
    { side: 2 as const, player: p2, name: p2Name, count: side2Count },
  ];
  $: hint = locked
    ? myPick
      ? "Your pick is locked in. Watch the TV."
      : "Picks are locked for this duel."
    : !open
      ? "Picks open when the duel is called."
      : isPractice
        ? "Call it before Steady… (practice: no points)"
        : `Call it before Steady… · +${bonus} if you're right`;

  function choose(side: 1 | 2) {
    if (!open || side === myPick) return;
    dispatch("pick", side);
  }
</script>

<section class="pick" data-testid="standoff-pick" data-locked={locked ? "true" : "false"} data-my-pick={myPick}>
  <div class="pick-head">
    <p class="pick-title"><Icon name="vote" size={22} /> Who wins?</p>
    <p class="pick-hint" aria-live="polite">{hint}</p>
  </div>

  <div class="pick-sides">
    {#each options as option (option.side)}
      <button
        type="button"
        class="pick-side"
        class:is-picked={myPick === option.side}
        class:is-other={myPick !== 0 && myPick !== option.side}
        disabled={!open}
        aria-pressed={myPick === option.side}
        on:click={() => choose(option.side)}
        data-testid="standoff-pick-{option.side}"
        data-selected={myPick === option.side ? "true" : "false"}
      >
        <PlayerIcon player={option.player} size={52} />
        <span class="pick-name">{option.name}</span>
        <span class="pick-count">{option.count} {option.count === 1 ? "backer" : "backers"}</span>
        {#if myPick === option.side}
          <span class="pick-badge animate-pop-in">
            <Icon name={locked ? "lock" : "check"} size={14} mono />
            {locked ? "Locked" : "Your pick"}
          </span>
        {/if}
      </button>
    {/each}
  </div>

  <div class="pick-split" aria-hidden="true" data-testid="standoff-pick-split">
    <span class="pick-split-fill" style="transform: scaleX({share1})"></span>
  </div>
</section>

<style>
  .pick {
    display: flex;
    flex-direction: column;
    gap: 0.7rem;
    padding: 0.95rem 0.9rem 1rem;
    border-radius: 1.5rem;
    border: 1px solid rgba(251, 191, 36, 0.3);
    background: rgba(0, 0, 0, 0.34);
  }
  .pick-head { display: flex; flex-direction: column; gap: 0.2rem; text-align: center; }
  .pick-title {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 0.45rem;
    font-family: var(--font-display);
    font-size: 2.1rem;
    line-height: 1;
    letter-spacing: 0.03em;
    color: #fde68a;
  }
  .pick-hint { font-size: 0.88rem; font-weight: 600; line-height: 1.3; color: #fef3c7; }

  .pick-sides { display: grid; grid-template-columns: 1fr 1fr; gap: 0.6rem; }
  .pick-side {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.35rem;
    min-width: 0;
    min-height: 9.5rem;
    padding: 0.85rem 0.5rem 0.75rem;
    border-radius: 1.25rem;
    border: 2px solid rgba(253, 230, 138, 0.28);
    background: rgba(12, 6, 2, 0.72);
    box-shadow: 0 4px 0 rgba(0, 0, 0, 0.45);
    color: #fff;
    transition: transform 120ms ease, border-color 160ms ease, box-shadow 160ms ease, opacity 200ms ease;
    touch-action: manipulation;
  }
  .pick-side:not(:disabled):active { transform: translateY(3px); box-shadow: 0 1px 0 rgba(0, 0, 0, 0.45); }
  .pick-side:focus-visible { outline: 3px solid #ffd84d; outline-offset: 2px; }
  .pick-side.is-picked {
    border-color: var(--game-accent, #f59e0b);
    background: rgba(245, 158, 11, 0.18);
    box-shadow: 0 0 28px -8px rgba(245, 158, 11, 0.8), 0 4px 0 rgba(0, 0, 0, 0.45);
  }
  .pick-side.is-other { opacity: 0.6; }
  .pick-side:disabled { cursor: default; }
  .pick-side:disabled:not(.is-picked) { opacity: 0.55; }
  .pick-name {
    max-width: 100%;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: var(--font-display);
    font-size: 1.6rem;
    line-height: 1;
    color: #fde68a;
  }
  .pick-count { font-size: 0.8rem; font-weight: 700; color: #fef3c7; font-variant-numeric: tabular-nums; }
  .pick-badge {
    position: absolute;
    top: -0.65rem;
    left: 50%;
    display: inline-flex;
    align-items: center;
    gap: 0.25rem;
    padding: 0.15rem 0.55rem;
    border-radius: 999px;
    background: var(--game-accent, #f59e0b);
    color: #1c1305;
    font-size: 0.72rem;
    font-weight: 900;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    white-space: nowrap;
    translate: -50% 0;
  }

  /* The crowd's split: side 1 fills from the left. */
  .pick-split {
    position: relative;
    height: 0.55rem;
    border-radius: 999px;
    overflow: hidden;
    background: rgba(253, 186, 116, 0.55);
  }
  .pick-split-fill {
    position: absolute;
    inset: 0;
    transform-origin: left center;
    background: rgba(103, 232, 249, 0.85);
    transition: transform 260ms ease;
  }

  @media (prefers-reduced-motion: reduce) {
    .pick-side, .pick-split-fill { transition: none; }
  }
</style>
