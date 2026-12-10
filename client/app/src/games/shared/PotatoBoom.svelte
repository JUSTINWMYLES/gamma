<script lang="ts">
  /**
   * Hot Potato's hero explosion: a layered cartoon burst (red → orange →
   * yellow → white-hot core) with slowly turning rays and potato chunks that
   * fly out once. Used on the phone BOOM card, the potato phone's takeover and
   * the TV. Decorative only. The small "Burned" badge keeps the `boom` icon.
   */
  export let size: string | number = 160;

  $: dim = typeof size === "number" ? `${size}px` : size;

  /** A jagged star as an SVG points list, centred on (100, 100). */
  function burst(points: number, outer: number, inner: number, wobble: number[], turnDeg: number): string {
    const out: string[] = [];
    for (let i = 0; i < points * 2; i++) {
      const angle = ((i * 180) / points + turnDeg - 90) * (Math.PI / 180);
      const r = i % 2 === 0 ? outer * wobble[(i / 2) % wobble.length] : inner;
      out.push(`${(100 + r * Math.cos(angle)).toFixed(1)},${(100 + r * Math.sin(angle)).toFixed(1)}`);
    }
    return out.join(" ");
  }

  const OUTER = burst(11, 96, 64, [1, 0.88, 0.97, 0.84, 1, 0.92, 0.86, 1, 0.94, 0.89, 0.98], 0);
  const MID = burst(9, 74, 50, [1, 0.9, 0.96, 0.86, 1, 0.92, 0.95, 0.88, 1], 11);
  const INNER = burst(8, 50, 34, [1, 0.9, 0.97, 0.88, 1, 0.92, 0.95, 0.9], 5);
  const RAYS = Array.from({ length: 12 }, (_, i) => i * 30);
  /** Potato chunks: angle (deg), flight distance, size, spin. */
  const CHUNKS = [
    { a: -70, d: 128, s: 1, r: 140 },
    { a: -10, d: 140, s: 0.8, r: -160 },
    { a: 40, d: 120, s: 1.1, r: 120 },
    { a: 110, d: 136, s: 0.85, r: -130 },
    { a: 165, d: 124, s: 1, r: 150 },
    { a: 225, d: 138, s: 0.75, r: -120 },
  ].map((c) => {
    const rad = (c.a * Math.PI) / 180;
    return { ...c, dx: (Math.cos(rad) * c.d).toFixed(1), dy: (Math.sin(rad) * c.d).toFixed(1) };
  });
</script>

<span class="potato-boom" style="--pb-size: {dim}" aria-hidden="true">
  <svg viewBox="0 0 200 200" overflow="visible">
    <g class="rays">
      {#each RAYS as deg}
        <path d="M100 100 L96 0 L104 0 Z" transform="rotate({deg} 100 100)" />
      {/each}
    </g>
    <g class="layers">
      <polygon class="l-outer" points={OUTER} />
      <polygon class="l-mid" points={MID} />
      <polygon class="l-inner" points={INNER} />
      <circle class="l-core" cx="100" cy="100" r="21" />
    </g>
    {#each CHUNKS as c}
      <g class="chunk" style="--dx: {c.dx}px; --dy: {c.dy}px; --spin: {c.r}deg">
        <g transform="translate(100 100) scale({c.s})">
          <path d="M-8 -3 C-7 -8 4 -9 8 -4 C11 0 7 7 0 7 C-6 8 -10 2 -8 -3 Z" class="chunk-skin" />
          <circle cx="-2" cy="-1" r="1.3" class="chunk-eye" />
        </g>
      </g>
    {/each}
  </svg>
</span>

<style>
  .potato-boom {
    display: inline-block;
    width: var(--pb-size);
    height: var(--pb-size);
    line-height: 0;
  }
  svg { width: 100%; height: 100%; overflow: visible; }

  .rays { transform-origin: 100px 100px; animation: pb-turn 9s linear infinite; }
  .rays path { fill: #ffd23f; opacity: 0.32; }

  .l-outer { fill: #e5312b; stroke: #7a1010; stroke-width: 3; stroke-linejoin: round; }
  .l-mid { fill: #ff8a1f; }
  .l-inner { fill: #ffd23f; }
  .l-core { fill: #fff6d6; }
  .layers { transform-origin: 100px 100px; animation: pb-throb 900ms ease-in-out 520ms infinite alternate; }
  .l-mid { transform-origin: 100px 100px; animation: pb-counter 2.4s ease-in-out infinite alternate; }

  .chunk {
    opacity: 0;
    /* Spin each chunk about its own centre, not the SVG's corner. */
    transform-box: fill-box;
    transform-origin: center;
    animation: pb-fly 900ms cubic-bezier(0.15, 0.7, 0.3, 1) 80ms both;
  }
  .chunk-skin { fill: #d98a3a; stroke: #6b3410; stroke-width: 1.6; }
  .chunk-eye { fill: #6b3410; }

  @keyframes pb-turn { to { transform: rotate(360deg); } }
  @keyframes pb-throb {
    from { transform: scale(1); }
    to { transform: scale(1.05); }
  }
  @keyframes pb-counter {
    from { transform: rotate(-4deg); }
    to { transform: rotate(4deg); }
  }
  @keyframes pb-fly {
    0% { opacity: 0; transform: translate(0, 0) rotate(0deg); }
    12% { opacity: 1; }
    75% { opacity: 1; }
    100% { opacity: 0; transform: translate(var(--dx), var(--dy)) rotate(var(--spin)); }
  }

  @media (prefers-reduced-motion: reduce) {
    .rays, .layers, .l-mid { animation: none; }
    .chunk { display: none; }
  }
</style>
