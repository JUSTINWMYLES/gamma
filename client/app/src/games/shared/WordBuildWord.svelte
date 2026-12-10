<script lang="ts">
  /**
   * Word Build (registry-27): the revealed word as letter tiles that flip in
   * one by one. Used by the phone (reveal + result) and the TV.
   * Reduced motion: no stagger, and the global clamp makes the flip instant.
   */
  export let word: string;
  /** Flip the letters in (false shows them already face-up). */
  export let animate = true;
  export let size: "phone" | "tv" | "tv-small" = "phone";
  /** Delay between letters (ms). */
  export let stagger = 90;
  export let testid: string | undefined = undefined;

  $: letters = [...word];
</script>

<div
  class="wbw"
  class:animate
  class:tv={size === "tv"}
  class:tv-small={size === "tv-small"}
  style="--n: {Math.max(1, letters.length)}"
  role="img"
  aria-label={word}
  data-testid={testid}
>
  {#each letters as letter, i}
    <span class="wbw-cell" style="animation-delay: {i * stagger}ms" aria-hidden="true">{letter}</span>
  {/each}
</div>

<style>
  .wbw {
    --cell: min(calc((100vw - 2.5rem) / var(--n) - 0.35rem), 3.25rem);
    display: flex;
    justify-content: center;
    gap: 0.35rem;
    perspective: 700px;
  }
  .wbw.tv {
    --cell: min(calc(82vw / var(--n) - 0.9vw), 15vh);
    gap: 0.9vw;
  }
  .wbw.tv-small {
    --cell: min(calc(60vw / var(--n) - 0.6vw), 9.5vh);
    gap: 0.6vw;
  }
  /* A board-game letter tile: cream face, deep ink, a darker bottom edge. */
  .wbw-cell {
    display: grid;
    place-items: center;
    width: var(--cell);
    height: calc(var(--cell) * 1.18);
    border-radius: calc(var(--cell) * 0.16);
    background: linear-gradient(180deg, #fff6e2 0%, #ffe8bd 100%);
    color: #2a1f45;
    box-shadow: 0 calc(var(--cell) * 0.07) 0 #c98a2e, 0 calc(var(--cell) * 0.16) calc(var(--cell) * 0.3) rgba(0, 0, 0, 0.28);
    font-family: var(--font-display);
    font-size: calc(var(--cell) * 0.82);
    line-height: 1;
    padding-top: calc(var(--cell) * 0.08);
    transform-origin: 50% 100%;
  }
  .animate .wbw-cell {
    animation: wbw-flip 420ms cubic-bezier(0.2, 0.9, 0.3, 1.15) both;
  }
  @keyframes wbw-flip {
    from { opacity: 0; transform: rotateX(90deg); }
    to { opacity: 1; transform: rotateX(0deg); }
  }
  @media (prefers-reduced-motion: reduce) {
    .wbw-cell { animation-delay: 0ms !important; }
  }
</style>
