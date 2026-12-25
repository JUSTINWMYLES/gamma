<script context="module" lang="ts">
  let nextId = 0;
</script>

<script lang="ts">
  /**
   * HotDogSvg.svelte — Hot Dog Shop's flat hot dog: the phone's fallback dog
   * when WebGL is unavailable, and the TV's dogs (heat lanes, the sloppiest
   * dog, the champion). Display only.
   *
   * `ketchup` / `mustard` are amounts relative to the fill line (0.6 = 60% of
   * the line); `mess` (% over the line + spills) adds blobs, drips and a
   * puddle on the tray. `animate` draws the zigzags in and lets drips fall.
   */
  export let ketchup = 0;
  export let mustard = 0;
  export let mess = 0;
  /** Varies the zigzags between dogs (deterministic). */
  export let seed = 0;
  export let animate = false;
  /** Hide the paper tray (the phone draws its own counter). */
  export let tray = true;

  const uid = `hdsvg${++nextId}`;

  /** A zigzag along the sausage; `phase` shifts it, `amp` is its height. */
  function zigzag(phase: number, amp: number, step: number): string {
    let d = "";
    let up = true;
    for (let x = 22 + phase; x <= 178; x += step) {
      const y = 50 + (up ? -amp : amp);
      d += d ? ` L${x.toFixed(1)} ${y.toFixed(1)}` : `M${x.toFixed(1)} ${y.toFixed(1)}`;
      up = !up;
    }
    return d;
  }

  $: s = Math.abs(Math.round(seed)) % 7;
  $: kLen = Math.max(0, Math.min(100, ketchup * 70));
  $: mLen = Math.max(0, Math.min(100, mustard * 70));
  $: kPath = zigzag(s, 5 + (s % 3), 9 + (s % 4));
  $: mPath = zigzag(4 + ((s * 3) % 5), 3.5 + (s % 2), 7 + ((s + 1) % 3));
  $: blobs = mess > 15 ? Math.min(6, Math.floor((mess - 10) / 10)) : 0;
  $: drips = mess > 40 ? Math.min(5, Math.floor((mess - 30) / 15)) : 0;
  $: puddle = mess > 25 ? Math.min(1, (mess - 25) / 80) : 0;
  $: sauceColor = ketchup >= mustard ? "#d7261e" : "#f2b705";
</script>

<svg viewBox="0 0 200 112" class="hotdog" class:animate aria-hidden="true">
  <defs>
    <linearGradient id="{uid}-saus" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#d4664a" />
      <stop offset="0.55" stop-color="#b5452c" />
      <stop offset="1" stop-color="#7f2a17" />
    </linearGradient>
    <linearGradient id="{uid}-bun" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#f3c27a" />
      <stop offset="1" stop-color="#d48c3a" />
    </linearGradient>
    <pattern id="{uid}-check" width="12" height="12" patternUnits="userSpaceOnUse">
      <rect width="12" height="12" fill="#fff6ea" />
      <rect width="6" height="6" fill="#e8443a" />
      <rect x="6" y="6" width="6" height="6" fill="#e8443a" />
    </pattern>
  </defs>

  {#if tray}
    <path d="M8 80 H192 L182 100 H18 Z" fill="url(#{uid}-check)" stroke="#9c231c" stroke-width="2" stroke-linejoin="round" />
    {#if puddle > 0}
      <ellipse cx="100" cy="88" rx={30 + puddle * 50} ry={4 + puddle * 4} fill={sauceColor} opacity="0.9" />
    {/if}
  {/if}

  <!-- back half of the bun -->
  <rect x="20" y="40" width="160" height="30" rx="15" fill="url(#{uid}-bun)" stroke="#8a4f18" stroke-width="2" />
  <!-- sausage -->
  <rect x="8" y="38" width="184" height="24" rx="12" fill="url(#{uid}-saus)" stroke="#5a1a0e" stroke-width="2" />
  <path d="M18 43 H182" stroke="#fff" stroke-opacity="0.3" stroke-width="3" stroke-linecap="round" />
  {#each [58, 86, 114, 142] as x}
    <path d="M{x} 41 l8 16" stroke="#5a1a0e" stroke-opacity="0.55" stroke-width="3" stroke-linecap="round" />
  {/each}

  <!-- condiments -->
  {#if kLen > 0}
    <path
      d={kPath}
      pathLength="100"
      class="sauce"
      style="--len:{kLen}; --d:0ms"
      stroke="#d7261e"
      stroke-width="5.5"
      fill="none"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
    <path d={kPath} pathLength="100" class="sauce shine" style="--len:{kLen}; --d:0ms" stroke="#ff8a7a" stroke-width="1.6" fill="none" stroke-linecap="round" transform="translate(0 -1.4)" />
  {/if}
  {#if mLen > 0}
    <path
      d={mPath}
      pathLength="100"
      class="sauce"
      style="--len:{mLen}; --d:250ms"
      stroke="#f2b705"
      stroke-width="4"
      fill="none"
      stroke-linecap="round"
      stroke-linejoin="round"
    />
  {/if}

  <!-- front half of the bun -->
  <path d="M16 60 Q16 78 36 80 H164 Q184 78 184 60 Q170 66 100 66 Q30 66 16 60 Z" fill="url(#{uid}-bun)" stroke="#8a4f18" stroke-width="2" stroke-linejoin="round" />

  {#each Array.from({ length: blobs }, (_, i) => i) as i}
    <circle
      cx={34 + ((i * 47 + s * 13) % 132)}
      cy={62 + ((i * 7) % 8)}
      r={3 + (i % 3)}
      fill={i % 2 === 0 ? "#d7261e" : "#f2b705"}
      class="blob"
      style="--d:{500 + i * 90}ms"
    />
  {/each}
  {#each Array.from({ length: drips }, (_, i) => i) as i}
    {@const x = 40 + ((i * 31 + s * 11) % 120)}
    <g transform="translate({x} 74)">
      <path d="M-3 0 Q-3 9 0 12 Q3 9 3 0 Z" fill={i % 2 === 0 ? "#d7261e" : "#f2b705"} />
      <circle class="drop" r="2.6" cy="14" fill={i % 2 === 0 ? "#d7261e" : "#f2b705"} style="--d:{i * 260}ms" />
    </g>
  {/each}
</svg>

<style>
  .hotdog {
    display: block;
    width: 100%;
    height: 100%;
    overflow: visible;
  }
  .sauce {
    stroke-dasharray: calc(var(--len) * 1px) 100px;
  }
  .animate .sauce {
    animation: sauce-draw 900ms cubic-bezier(0.3, 0.7, 0.3, 1) var(--d) both;
  }
  @keyframes sauce-draw {
    from { stroke-dasharray: 0px 100px; }
    to { stroke-dasharray: calc(var(--len) * 1px) 100px; }
  }
  .animate .blob {
    animation: blob-in 360ms cubic-bezier(0.2, 0.9, 0.3, 1.4) var(--d) both;
    transform-box: fill-box;
    transform-origin: center;
  }
  @keyframes blob-in {
    from { opacity: 0; transform: scale(0.2); }
    to { opacity: 1; transform: scale(1); }
  }
  .animate .drop {
    animation: drop-fall 1.3s ease-in var(--d) infinite;
  }
  @keyframes drop-fall {
    0% { opacity: 0; transform: translateY(-6px); }
    20% { opacity: 1; }
    80% { opacity: 1; transform: translateY(10px); }
    100% { opacity: 0; transform: translateY(14px); }
  }
  @media (prefers-reduced-motion: reduce) {
    .animate .sauce, .animate .blob, .animate .drop { animation: none; }
  }
</style>
