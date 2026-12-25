<script lang="ts">
  /**
   * Confetti.svelte — a one-shot CSS confetti burst for wins and podiums.
   * Pure decoration: fixed, pointer-events none, aria-hidden, and nothing at
   * all under prefers-reduced-motion.
   */
  export let count = 70;
  /** Seconds the pieces take to fall. */
  export let duration = 3.2;

  const COLORS = ["#7c5cff", "#ff5cc8", "#3cf2dc", "#ffd84d", "#ff8a3d", "#b6f24a"];
  /**
   * Optional palette (any CSS colours, `var(--pop-yellow)` included: each
   * goes into an inline `background`). Empty or missing → the party palette.
   */
  export let colors: readonly string[] | undefined = undefined;
  const palette = colors && colors.length > 0 ? colors : COLORS;

  const pieces = Array.from({ length: count }, (_, i) => {
    const rand = (min: number, max: number) => min + Math.random() * (max - min);
    return {
      left: rand(0, 100),
      delay: rand(0, 0.6),
      fall: duration * rand(0.75, 1.15),
      drift: rand(-90, 90),
      spin: rand(360, 1080) * (Math.random() < 0.5 ? -1 : 1),
      width: rand(6, 11),
      height: rand(10, 18),
      round: i % 5 === 0,
      color: palette[i % palette.length],
    };
  });
</script>

<div class="confetti" aria-hidden="true">
  {#each pieces as p}
    <span
      class="piece"
      class:round={p.round}
      style={`left:${p.left}%;width:${p.width}px;height:${p.round ? p.width : p.height}px;background:${p.color};animation-duration:${p.fall}s;animation-delay:${p.delay}s;--drift:${p.drift}px;--spin:${p.spin}deg`}
    ></span>
  {/each}
</div>

<style>
  .confetti {
    position: fixed;
    inset: 0;
    z-index: 40;
    overflow: hidden;
    pointer-events: none;
  }
  .piece {
    position: absolute;
    top: -24px;
    border-radius: 2px;
    opacity: 0;
    animation-name: confetti-fall;
    animation-timing-function: cubic-bezier(0.25, 0.6, 0.45, 1);
    animation-fill-mode: forwards;
  }
  .piece.round { border-radius: 9999px; }
  @keyframes confetti-fall {
    0% { opacity: 1; transform: translate3d(0, 0, 0) rotate(0deg); }
    85% { opacity: 1; }
    100% { opacity: 0; transform: translate3d(var(--drift), 105vh, 0) rotate(var(--spin)); }
  }
  @media (prefers-reduced-motion: reduce) {
    .confetti { display: none; }
  }
</style>
