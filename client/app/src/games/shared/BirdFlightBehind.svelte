<script context="module" lang="ts">
  let nextId = 0;
</script>

<script lang="ts">
  /**
   * BirdFlightBehind.svelte — the bird seen from behind: its two wings beat
   * at each partner's real amplitude and rate, it rolls into turns, tumbles
   * with dizzy stars after a bonk, and a bar under each wing shows how hard
   * that side is flapping. The TV drives it frame by frame through `pose()`
   * (direct attribute writes, no re-render); with `idle` it flaps gently by
   * itself (naming screens, the phone's team card).
   */
  import type { BehindPose, TeamColor } from "./birdFlight";

  export let color: TeamColor;
  /** Flap by itself (CSS) instead of being posed. */
  export let idle = false;
  /** Highlight one part (the phone's own wing / tail). */
  export let highlight: "left" | "right" | "tail" | "" = "";
  /** Show the left / right power bars (the TV's live view). */
  export let showBars = false;
  export let hasTail = false;
  export let testId: string | undefined = undefined;
  export let label = "A bird seen from behind";

  const uid = `bfb${++nextId}`;

  let wingL: SVGGElement;
  let wingR: SVGGElement;
  let wingLOuter: SVGGElement;
  let wingROuter: SVGGElement;
  let bird: SVGGElement;
  let wobble: SVGGElement;
  let horizon: SVGGElement;
  let tailEl: SVGGElement;
  let stars: SVGGElement;
  let shadow: SVGEllipseElement;
  let clouds: SVGGElement;
  let streaks: SVGGElement;
  let barL: SVGRectElement;
  let barR: SVGRectElement;
  let barT: SVGRectElement;
  let cloudShift = 0;

  const BAR_HALF = 76;

  /** Apply one frame (called by the TV's animation loop). */
  export function pose(p: BehindPose): void {
    if (!wingL || !wingR || !bird) return;
    wingL.setAttribute("transform", `rotate(${p.left.toFixed(1)})`);
    wingR.setAttribute("transform", `rotate(${(-p.right).toFixed(1)})`);
    wingLOuter.setAttribute("opacity", p.leftEmpty ? "0.38" : "1");
    wingROuter.setAttribute("opacity", p.rightEmpty ? "0.38" : "1");
    const y = 80 - p.alt * 12;
    bird.setAttribute("transform", `translate(100 ${y.toFixed(1)}) rotate(${p.bank.toFixed(1)})`);
    horizon.setAttribute("transform", `rotate(${(-p.bank * 0.45).toFixed(1)} 100 104)`);
    tailEl.setAttribute("transform", `rotate(${p.tail.toFixed(1)})`);
    wobble.classList.toggle("tumble", p.stunned);
    stars.setAttribute("opacity", p.stunned ? "1" : "0");
    const s = 1.15 - p.alt * 0.45;
    shadow.setAttribute("transform", `translate(100 131) scale(${s.toFixed(2)} 1)`);
    shadow.setAttribute("opacity", (0.12 + (1 - p.alt) * 0.14).toFixed(2));
    cloudShift = (cloudShift + p.dt * (4 + p.speed * 40)) % 240;
    clouds.setAttribute("transform", `translate(${(-cloudShift).toFixed(1)} 0)`);
    streaks.setAttribute("opacity", Math.max(0, (p.speed - 0.35) * 1.4).toFixed(2));
    if (barL && barR) {
      const wl = Math.max(0, Math.min(1, p.lp)) * BAR_HALF;
      const wr = Math.max(0, Math.min(1, p.rp)) * BAR_HALF;
      barL.setAttribute("x", (100 - wl).toFixed(1));
      barL.setAttribute("width", wl.toFixed(1));
      barR.setAttribute("width", wr.toFixed(1));
    }
    if (barT) {
      const h = Math.max(0, Math.min(1, p.tp)) * 10;
      barT.setAttribute("y", (136 - h).toFixed(1));
      barT.setAttribute("height", h.toFixed(1));
    }
  }

  // Wing outline (the left wing; the right one is mirrored), shoulder at 0,0.
  const WING =
    "M4 -6 C-14 -21 -46 -23 -75 -12 C-71 -7 -67 -5 -62 -4 C-66 0 -66 3 -63 6 C-57 4 -52 4 -48 4 " +
    "C-51 8 -50 11 -47 14 C-40 10 -34 9 -30 9 C-31 12 -30 15 -27 18 C-20 12 -12 9 -6 8 C-6 10 -4 12 -2 13 C2 8 4 2 4 -6 Z";
  const COVERT = "M2 -5 C-12 -16 -34 -17 -54 -10 C-40 -4 -20 -1 0 4 Z";
</script>

<svg
  viewBox="0 0 200 140"
  class="behind"
  class:idle
  preserveAspectRatio="xMidYMid meet"
  role="img"
  aria-label={label}
  data-testid={testId}
>
  <defs>
    <linearGradient id="{uid}-sky" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#7cc6ff" />
      <stop offset="0.62" stop-color="#cdeeff" />
      <stop offset="1" stop-color="#eefaff" />
    </linearGradient>
    <radialGradient id="{uid}-sun">
      <stop offset="0" stop-color="#fff6c4" />
      <stop offset="0.4" stop-color="#ffe27a" stop-opacity="0.85" />
      <stop offset="1" stop-color="#ffe27a" stop-opacity="0" />
    </radialGradient>
    <linearGradient id="{uid}-body" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color={color.hex} />
      <stop offset="1" stop-color={color.deep} />
    </linearGradient>
    <clipPath id="{uid}-clip"><rect width="200" height="140" rx="10" /></clipPath>
  </defs>

  <g clip-path="url(#{uid}-clip)">
    <rect width="200" height="140" fill="url(#{uid}-sky)" />
    <circle cx="168" cy="22" r="24" fill="url(#{uid}-sun)" />
    <g bind:this={clouds}>
      {#each [0, 240] as off}
        <g transform="translate({off} 0)" fill="#ffffff" opacity="0.92">
          <ellipse cx="34" cy="30" rx="16" ry="6" />
          <ellipse cx="44" cy="26" rx="10" ry="7" />
          <ellipse cx="128" cy="46" rx="13" ry="5" />
          <ellipse cx="136" cy="42" rx="8" ry="5.5" />
          <ellipse cx="206" cy="20" rx="12" ry="4.5" />
        </g>
      {/each}
    </g>
    <!-- Ground: rolls against the bird so turns read as banking. -->
    <g bind:this={horizon}>
      <rect x="-60" y="104" width="320" height="80" fill="#8fd16a" />
      <ellipse cx="40" cy="106" rx="70" ry="12" fill="#6fbf59" />
      <ellipse cx="150" cy="108" rx="80" ry="13" fill="#5fae4d" />
      <path d="M100 104 L20 160 M100 104 L70 160 M100 104 L130 160 M100 104 L180 160" stroke="#7cc45d" stroke-width="5" />
      <rect x="-60" y="103" width="320" height="2" fill="#ffffff" opacity="0.35" />
    </g>
    <ellipse bind:this={shadow} rx="34" ry="4.5" fill="#173d12" opacity="0.2" transform="translate(100 131)" />
    <g bind:this={streaks} opacity="0" stroke="#ffffff" stroke-width="2" stroke-linecap="round">
      <path class="streak" d="M14 60 h22" />
      <path class="streak s2" d="M8 92 h18" />
      <path class="streak s3" d="M166 70 h24" />
      <path class="streak s4" d="M172 100 h18" />
    </g>

    <!-- The bird, from behind -->
    <g bind:this={bird} transform="translate(100 80)">
      <g bind:this={wobble} class="wobble">
        {#if highlight === "left" || highlight === "right"}
          <ellipse class="glow" cx={highlight === "left" ? -42 : 42} cy="0" rx="42" ry="20" fill={color.light} />
        {/if}
        <!-- Wings: the outer group is the shoulder pivot, the inner one beats. -->
        <g bind:this={wingLOuter} transform="translate(-13 -9)">
          <g bind:this={wingL} class="wing wl" transform="rotate(10)">
            <path d={WING} fill={color.hex} stroke={color.deep} stroke-width="2" stroke-linejoin="round" />
            <path d={COVERT} fill={color.light} opacity="0.75" />
          </g>
        </g>
        <g bind:this={wingROuter} transform="translate(13 -9)">
          <g bind:this={wingR} class="wing wr" transform="rotate(-10)">
            <g transform="scale(-1 1)">
              <path d={WING} fill={color.hex} stroke={color.deep} stroke-width="2" stroke-linejoin="round" />
              <path d={COVERT} fill={color.light} opacity="0.75" />
            </g>
          </g>
        </g>
        <!-- Tail feathers -->
        <g transform="translate(0 22)">
          <g bind:this={tailEl} class="tail" class:hl={highlight === "tail"}>
            {#if highlight === "tail"}
              <ellipse class="glow" cx="0" cy="12" rx="20" ry="14" fill={color.light} />
            {/if}
            <ellipse cx="-7" cy="10" rx="4.5" ry="11" transform="rotate(24 -7 10)" fill={color.deep} />
            <ellipse cx="7" cy="10" rx="4.5" ry="11" transform="rotate(-24 7 10)" fill={color.deep} />
            <ellipse cx="0" cy="12" rx="5" ry="12" fill={color.deep} stroke={hasTail ? "#ffe27a" : color.deep} stroke-width={hasTail ? 1.6 : 0} />
          </g>
        </g>
        <!-- Feet -->
        <path d="M-8 26 l-3 6 M-8 26 l0 7 M-8 26 l3 6 M8 26 l-3 6 M8 26 l0 7 M8 26 l3 6" stroke="#f08a1c" stroke-width="2.2" stroke-linecap="round" />
        <!-- Body and head -->
        <ellipse cx="0" cy="8" rx="19" ry="22" fill="url(#{uid}-body)" stroke={color.deep} stroke-width="2" />
        <path d="M-9 -4 C-6 6 -6 16 -9 24 M9 -4 C6 6 6 16 9 24" stroke={color.light} stroke-width="2" stroke-linecap="round" fill="none" opacity="0.55" />
        <circle cx="0" cy="-19" r="13" fill={color.hex} stroke={color.deep} stroke-width="2" />
        <path d="M-3 -31 q1 -8 6 -10 M2 -31 q4 -6 10 -5" stroke={color.deep} stroke-width="2.4" stroke-linecap="round" fill="none" />
        <!-- Aviator goggle strap, the buckle at the back -->
        <path d="M-12.6 -21 Q0 -16 12.6 -21" stroke="#3b2416" stroke-width="3.6" fill="none" stroke-linecap="round" />
        <rect x="-3.2" y="-21.4" width="6.4" height="4.8" rx="1.2" fill="#ffd84d" stroke="#3b2416" stroke-width="1.2" />
        <g bind:this={stars} opacity="0" transform="translate(0 -36)">
          <g class="stars">
            {#each [0, 120, 240] as a}
              <path d="M0 -4 L1.2 -1.2 4 0 1.2 1.2 0 4 -1.2 1.2 -4 0 -1.2 -1.2 Z" fill="#ffe27a" stroke="#8a5a00" stroke-width="0.8" transform="rotate({a}) translate(15 0)" />
            {/each}
          </g>
        </g>
      </g>
    </g>

    {#if showBars}
      <g class="bars">
        <rect x={100 - BAR_HALF - 2} y="126" width={BAR_HALF * 2 + 4} height="11" rx="5.5" fill="#0b1a2a" opacity="0.55" />
        <rect bind:this={barL} x="100" y="128" width="0" height="7" rx="3.5" fill={color.hex} />
        <rect bind:this={barR} x="100" y="128" width="0" height="7" rx="3.5" fill={color.hex} />
        {#if hasTail}
          <rect bind:this={barT} x="97" y="136" width="6" height="0" rx="2" fill="#ffe27a" />
        {/if}
        <rect x="99.2" y="125" width="1.6" height="13" fill="#ffffff" opacity="0.9" />
        <text x="18" y="123" class="bar-label">L</text>
        <text x="182" y="123" class="bar-label" text-anchor="end">R</text>
      </g>
    {/if}
  </g>
</svg>

<style>
  .behind {
    display: block;
    width: 100%;
    height: 100%;
  }
  .bar-label {
    font-family: var(--font-display);
    font-size: 15px;
    fill: #ffffff;
    stroke: #0b1a2a;
    stroke-width: 3px;
    paint-order: stroke;
  }
  .glow {
    opacity: 0.75;
    filter: blur(5px);
  }
  .idle .glow {
    animation: glow-pulse 1.4s ease-in-out infinite alternate;
  }
  @keyframes glow-pulse {
    from { opacity: 0.45; }
    to { opacity: 0.95; }
  }
  /* Idle: a gentle flap by itself. The inner group's own origin is the shoulder. */
  .idle .wl {
    animation: idle-l 0.9s ease-in-out infinite alternate;
  }
  .idle .wr {
    animation: idle-r 0.9s ease-in-out infinite alternate;
  }
  .idle .tail {
    animation: idle-tail 1.8s ease-in-out infinite alternate;
  }
  @keyframes idle-l {
    from { transform: rotate(-24deg); }
    to { transform: rotate(34deg); }
  }
  @keyframes idle-r {
    from { transform: rotate(24deg); }
    to { transform: rotate(-34deg); }
  }
  @keyframes idle-tail {
    from { transform: rotate(-6deg); }
    to { transform: rotate(6deg); }
  }
  .wobble:global(.tumble) {
    animation: tumble 0.45s ease-in-out infinite;
  }
  @keyframes tumble {
    0%, 100% { transform: rotate(0deg); }
    25% { transform: rotate(-14deg); }
    75% { transform: rotate(14deg); }
  }
  .stars {
    animation: stars-spin 0.9s linear infinite;
  }
  @keyframes stars-spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  .streak {
    animation: streak 0.5s linear infinite;
  }
  .streak.s2 { animation-delay: 0.12s; }
  .streak.s3 { animation-delay: 0.25s; }
  .streak.s4 { animation-delay: 0.37s; }
  @keyframes streak {
    from { transform: translateY(-10px); opacity: 1; }
    to { transform: translateY(26px); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .idle .wl,
    .idle .wr,
    .idle .tail,
    .idle .glow,
    .streak,
    .stars,
    .wobble:global(.tumble) {
      animation: none;
    }
  }
</style>
