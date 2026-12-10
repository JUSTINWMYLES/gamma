<script lang="ts">
  /**
   * LowballReactionFloats — the "Ha!" reaction float layer (Lowball Funny
   * Messages reveal, P5). The TV puts one over the message being revealed;
   * a phone puts one above its reaction buttons.
   *
   * Capped and pooled so it stays smooth with eight players mashing: a fixed
   * set of `slots` pills is rendered once and reused. `spawn()` takes the
   * first slot whose float has finished and replays a Web Animations rise on
   * it (transform + opacity only); when every slot is busy the reaction is
   * dropped instead of adding DOM. Reduced motion: a short fade in place.
   *
   * Floats are anonymous on purpose: the reveal hides who wrote each message
   * (E), and since an author can't react to their own message, showing who
   * reacted would give the author away by elimination.
   *
   * The layer is absolutely positioned and pointer-transparent; the parent
   * decides where it sits (it needs a positioned ancestor).
   */
  import { onDestroy } from "svelte";
  import Icon from "../../components/Icon.svelte";
  import { floatSpread, freeFloatSlot, reactionMeta } from "./lowballMarketplace";
  import type { FmReactionKind } from "./lowballMarketplace";

  /** Most floats on screen at once (extras are dropped). */
  export let slots = 18;
  /** How far a float rises (any CSS length). */
  export let rise = "12vh";
  /** Pill font size (any CSS length); the pill scales with it. */
  export let size = "2.4vh";
  /** One float's life, ms. */
  export let lifeMs = 1_200;
  /** Horizontal band (fractions of the layer width) random floats start in. */
  export let band: [number, number] = [0.3, 0.92];
  export let testid = "lb-floats";

  interface Slot {
    kind: FmReactionKind;
    x: number;
    active: boolean;
  }

  const count = Math.max(1, Math.round(slots));
  let pool: Slot[] = Array.from({ length: count }, () => ({ kind: "ha", x: 0.5, active: false }));
  let nodes: HTMLElement[] = [];
  const busyUntil: number[] = Array(count).fill(0);
  const running: (Animation | null)[] = Array(count).fill(null);
  let seq = 0;

  const reduced =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  /**
   * Float one reaction up from `at` (0–1 across the layer; a spread position
   * in `band` when omitted). Returns false when the pool is full (dropped).
   */
  export function spawn(kind: FmReactionKind, at?: number): boolean {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const i = freeFloatSlot(busyUntil, now);
    if (i < 0) return false;
    const node = nodes[i];
    if (!node) return false;
    seq += 1;
    const x = typeof at === "number" ? Math.min(0.97, Math.max(0.03, at)) : band[0] + floatSpread(seq) * (band[1] - band[0]);
    const life = reduced ? Math.min(900, lifeMs) : lifeMs;
    busyUntil[i] = now + life;
    pool[i] = { kind, x, active: true };
    pool = pool;
    play(i, node, life, seq % 2 ? 1 : -1);
    return true;
  }

  function play(i: number, node: HTMLElement, life: number, drift: number) {
    running[i]?.cancel();
    if (typeof node.animate !== "function") {
      // No Web Animations: no float, just free the slot on time.
      running[i] = null;
      setTimeout(() => settle(i), life);
      return;
    }
    const keyframes: Keyframe[] = reduced
      ? [{ opacity: 0 }, { opacity: 1, offset: 0.2 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }]
      : [
          { opacity: 0, transform: "translate(-50%, 0) scale(0.45)" },
          { opacity: 1, transform: "translate(-50%, -10%) scale(1.12)", offset: 0.14 },
          { opacity: 1, transform: `translate(calc(-50% + ${drift * 0.5}em), calc(-0.6 * ${rise})) scale(1)`, offset: 0.62 },
          { opacity: 0, transform: `translate(calc(-50% + ${drift * 1}em), calc(-1 * ${rise})) scale(0.9)` },
        ];
    const anim = node.animate(keyframes, { duration: life, easing: "cubic-bezier(0.2, 0.7, 0.3, 1)" });
    running[i] = anim;
    anim.onfinish = () => {
      if (running[i] === anim) settle(i);
    };
  }

  function settle(i: number) {
    running[i] = null;
    if (pool[i]?.active) {
      pool[i] = { ...pool[i], active: false };
      pool = pool;
    }
  }

  onDestroy(() => {
    for (const a of running) a?.cancel();
  });
</script>

<div class="lb-floats" style="--lb-float-size: {size};" data-testid={testid} aria-hidden="true">
  {#each pool as slot, i}
    {@const meta = reactionMeta(slot.kind)}
    <span
      bind:this={nodes[i]}
      class="lb-float {slot.kind}"
      style="left: {(slot.x * 100).toFixed(2)}%;"
      data-testid="{testid}-float"
      data-kind={slot.kind}
      data-active={slot.active ? "true" : "false"}
    ><Icon name={meta.icon} onLight /><span>{meta.label}</span></span>
  {/each}
</div>

<style>
  .lb-floats {
    position: absolute;
    inset: 0;
    pointer-events: none;
    overflow: visible;
    z-index: 5;
  }
  .lb-float {
    position: absolute;
    bottom: 0;
    display: inline-flex;
    align-items: center;
    gap: 0.3em;
    padding: 0.25em 0.65em 0.25em 0.4em;
    border-radius: 9999px;
    font-size: var(--lb-float-size);
    font-weight: 900;
    line-height: 1.1;
    white-space: nowrap;
    color: #1a1033;
    box-shadow: 0 0.35em 0.9em -0.35em rgba(0, 0, 0, 0.55);
    opacity: 0;
    transform: translate(-50%, 0);
    will-change: transform, opacity;
  }
  .lb-float :global(svg) { width: 1.35em; height: 1.35em; flex: none; }
  /* Bright pop colours read the same in light and dark themes; text stays dark. */
  .lb-float.ha { background: var(--pop-pink); }
  .lb-float.savage { background: var(--pop-orange); }
  .lb-float.cheap { background: var(--pop-teal); }
</style>
