<script context="module" lang="ts">
  let nextId = 0;
</script>

<script lang="ts">
  /**
   * GameCardArt.svelte
   *
   * Animated illustration for each game card (lobby grid + detail view).
   *
   * Rules every scene follows (2026-12 redraw):
   *   - 200×100 viewBox, letterboxed (`meet`) — never full-bleed rects.
   *   - Keep the top-right corner (x > 152, y < 40) free of anything that
   *     matters: the card's ⓘ button sits there. The detail view's Back
   *     button covers the top-left (x < 44, y < 25).
   *   - Text only when it is large enough to read on a phone card (≥ 9 units,
   *     display font).
   *   - Animate only transform / opacity / stroke-dashoffset / fill. A moving
   *     part sits in a `<g transform="translate(px py)">` so its own origin
   *     (0,0) is its pivot — CSS transforms on SVG pivot on 0,0 by default.
   *     A CSS animation overrides the element's `transform` attribute, so the
   *     attribute doubles as the reduced-motion / static pose.
   *   - Animations pause while the card is off-screen (battery on phones).
   */
  import { onMount } from "svelte";

  export let gameId: string;
  export let accent: string = "#818cf8";

  // Unique ids for gradients/clips: the grid and the detail view can render
  // the same game's art at the same time.
  const uid = `gca${++nextId}`;

  let root: HTMLSpanElement;
  let paused = false;

  onMount(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([entry]) => {
      paused = !entry.isIntersecting;
    });
    io.observe(root);
    return () => io.disconnect();
  });

  // Sound Replication waveform (bar heights, viewBox units).
  const SR_BARS = [8, 14, 22, 12, 26, 18, 10, 24, 16, 9, 20, 13, 7];

  // Escape Maze walls (6×4 cells of 20 units, x 30–150, y 12–92).
  const MAZE =
    "M30 32 V92 H150 M150 72 V12 H30 " +
    "M50 32 H70 M90 32 H110 M130 32 H150 " +
    "M30 52 H110 M50 72 H90 M110 72 H150 " +
    "M70 12 V32 M70 72 V92 M90 32 V52 M110 32 V52 M130 32 V72";
  const MAZE_ROUTE = "M40 22 V42 H80 V22 H120 V62 H100 V82 H140 H164";

  // Camp Fire flame (base at 0,0).
  const FLAME =
    "M0 0 C-15 0 -21 -10 -18 -21 C-15 -31 -6 -35 -5 -50 C3 -43 9 -36 12 -27 " +
    "C14 -32 14 -36 13 -40 C21 -31 23 -18 19 -10 C15 -3 9 0 0 0 Z";

  // Yak body (centre at 0,0) — also the clip for the shaved stripe.
  const YAK_BODY =
    "M-40 -4 C-40 -18 -22 -26 0 -26 C24 -26 42 -18 44 -2 C45 8 40 16 36 20 " +
    "L32 26 L28 19 L24 26 L20 19 L16 26 L12 19 L8 26 L4 19 L0 26 L-4 19 L-8 26 " +
    "L-12 19 L-16 26 L-20 19 L-24 26 L-28 19 L-32 25 L-36 16 C-40 10 -40 4 -40 -4 Z";

  // Grid Tap Colors: 4×2 phones and the lit sequence (index into PHONES).
  const GT_PHONES = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => ({
    x: 26 + (i % 4) * 32,
    y: i < 4 ? 12 : 54,
    n: i + 1,
  }));
  const GT_SEQUENCE: { phone: number; color: string }[] = [
    { phone: 1, color: "#3cf2dc" },
    { phone: 6, color: "#ff5cc8" },
    { phone: 0, color: "#ffd84d" },
    { phone: 7, color: "#b6f24a" },
    { phone: 3, color: "#ff8a3d" },
    { phone: 4, color: "#a78bfa" },
  ];

  const OO_BEANS = [
    { x: 34, c: "#ff8fc8" },
    { x: 67, c: "#7c5cff" },
    { x: 100, c: "#3cf2dc" },
    { x: 133, c: "#ffd84d", odd: true },
    { x: 166, c: "#ff8a3d" },
  ];

  const TIERS = [
    { label: "S", color: "#ff7f7f" },
    { label: "A", color: "#ffbf7f" },
    { label: "B", color: "#ffdf7f" },
    { label: "C", color: "#bfff7f" },
  ];

  const PAINTS = ["#ef4444", "#facc15", "#3b82f6", "#f8fafc", "#111827"];
</script>

<span class="art" class:paused bind:this={root}>
{#if gameId === "registry-03-tap-speed"}
  <!-- Tap Speed: two phones tapped in a 1v1 race -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <radialGradient id="{uid}-glow">
        <stop offset="0" stop-color={accent} stop-opacity="0.45"/>
        <stop offset="1" stop-color={accent} stop-opacity="0"/>
      </radialGradient>
    </defs>
    <ellipse cx="95" cy="56" rx="86" ry="42" fill="url(#{uid}-glow)"/>
    <g stroke-linecap="round" stroke-width="3">
      <line class="ts-streak-l" x1="12" y1="44" x2="30" y2="44" stroke={accent}/>
      <line class="ts-streak-l d2" x1="6" y1="58" x2="28" y2="58" stroke="#ffd84d"/>
      <line class="ts-streak-l d3" x1="14" y1="72" x2="30" y2="72" stroke={accent}/>
      <line class="ts-streak-r" x1="160" y1="50" x2="178" y2="50" stroke="#ffd84d"/>
      <line class="ts-streak-r d2" x1="162" y1="64" x2="186" y2="64" stroke={accent}/>
      <line class="ts-streak-r d3" x1="160" y1="78" x2="178" y2="78" stroke="#ffd84d"/>
    </g>
    {#each [{ x: 62, c: accent, d: 0 }, { x: 128, c: "#ffd84d", d: 0.32 }] as p}
      <g transform="translate({p.x} 54)">
        <rect x="-18" y="-32" width="36" height="64" rx="7" fill="#1a0904" stroke={p.c} stroke-width="2.2"/>
        <rect x="-14" y="-26" width="28" height="50" rx="3.5" fill={p.c} fill-opacity="0.16"/>
        <rect x="-5" y="-29.6" width="10" height="1.8" rx="0.9" fill={p.c} opacity="0.7"/>
        <g transform="translate(0 -5)">
          <circle r="10" fill="none" stroke={p.c} stroke-width="2.4" class="ts-ripple" style="animation-delay: {p.d}s"/>
          <circle r="10" fill={p.c}/>
          <circle cx="-3" cy="-3" r="3.2" fill="#fff" opacity="0.45"/>
          <g transform="translate(1 1) rotate(-16)">
            <g class="ts-finger" style="animation-delay: {p.d}s">
              <path
                d="M-3.4 13 V3.2 C-3.4 1.1 -1.9 -0.5 0 -0.5 C1.9 -0.5 3.4 1.1 3.4 3.2 V11.2 C4.6 10.6 6.2 10.9 7 12.1 C8.3 11.7 9.9 12.4 10.4 13.9 C11.5 14.3 12 15.6 11.8 17.2 L10.7 23.2 C10.2 25.4 8.5 27 6.2 27 H-3.2 C-5.4 27 -7.1 25.5 -7.7 23.5 L-9.4 18.2 C-9.9 16.5 -9 14.6 -7.3 14.2 C-5.8 13.8 -4.4 14.5 -3.4 15.8 Z"
                fill="#ffd6b8"
                stroke="#6b2d10"
                stroke-width="1.35"
                stroke-linejoin="round"
              />
              <rect x="-2.1" y="0.9" width="4.2" height="4.4" rx="2" fill="#fff" opacity="0.65"/>
              <path d="M3.6 12.2 V16.4 M7.1 13.2 V16.8" stroke="#6b2d10" stroke-width="1" stroke-linecap="round" opacity="0.32"/>
              <rect x="-5.2" y="26.5" width="14.4" height="5.8" rx="2.4" fill={p.c} stroke="#1a0904" stroke-width="1.2"/>
            </g>
          </g>
        </g>
      </g>
    {/each}
    <g transform="translate(95 52)">
      <g class="ts-vs">
        <circle r="11.5" fill="#ffd84d" stroke="#1a0904" stroke-width="2.5"/>
        <text y="5" text-anchor="middle" class="art-display" font-size="15" fill="#1a0904">VS</text>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-04-escape-maze"}
  <!-- Escape Maze: a runner dot follows the route out of a real maze -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <radialGradient id="{uid}-glow">
        <stop offset="0" stop-color={accent} stop-opacity="0.9"/>
        <stop offset="1" stop-color={accent} stop-opacity="0"/>
      </radialGradient>
    </defs>
    <rect x="24" y="6" width="132" height="92" rx="7" fill="#0a2614" stroke={accent} stroke-opacity="0.3"/>
    <path d={MAZE} stroke={accent} stroke-opacity="0.22" stroke-width="7" stroke-linecap="round" fill="none"/>
    <path d={MAZE} stroke={accent} stroke-width="3" stroke-linecap="round" fill="none"/>
    <path d={MAZE_ROUTE} pathLength="100" class="em-trail" stroke="#eaffea" stroke-opacity="0.6" stroke-width="2.2"
      stroke-dasharray="100 100" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    <g transform="translate(167 82)">
      <circle r="14" fill="url(#{uid}-glow)" class="em-exit-glow"/>
      <rect x="-7" y="-10" width="14" height="20" rx="2" fill={accent} fill-opacity="0.28" stroke={accent} stroke-width="1.8"/>
      <path d="M-3 -4 L2 0 L-3 4" stroke="#eaffea" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
    </g>
    <text x="167" y="66" text-anchor="middle" class="art-display" font-size="12" fill={accent} stroke="#052e16" stroke-width="2.4" paint-order="stroke">EXIT</text>
    <g class="em-dot" transform="translate(164 82)">
      <circle r="9" fill="url(#{uid}-glow)"/>
      <circle r="4.4" fill="#eaffea" stroke={accent} stroke-width="1.6"/>
    </g>
  </svg>

{:else if gameId === "registry-06-sound-replication"}
  <!-- Sound Replication: the target wave, then your copy of it -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <g transform="translate(26 51)">
      <path d="M-10 -6 H-3 L6 -14 V14 L-3 6 H-10 Z" fill="#3cf2dc" stroke="#06202a" stroke-width="1.2" stroke-linejoin="round"/>
      <path class="sr-arc" d="M10 -6 Q14 0 10 6" stroke="#3cf2dc" stroke-width="2.4" stroke-linecap="round" fill="none"/>
      <path class="sr-arc d2" d="M15 -11 Q22 0 15 11" stroke="#3cf2dc" stroke-width="2.4" stroke-linecap="round" fill="none"/>
    </g>
    <path d="M52 34 H146" stroke="#3cf2dc" stroke-opacity="0.18" stroke-width="1"/>
    <path d="M52 68 H146" stroke={accent} stroke-opacity="0.18" stroke-width="1"/>
    {#each SR_BARS as h, i}
      <g transform="translate({58 + i * 7} 34)">
        <rect class="sr-bar" x="-2" y={-h / 2} width="4" height={h} rx="2" fill="#3cf2dc" style="animation-delay: {i * 0.08}s"/>
      </g>
      <g transform="translate({58 + i * 7} 68)">
        <rect class="sr-bar sr-copy" x="-2" y={-h / 2} width="4" height={h} rx="2" fill={accent} style="animation-delay: {i * 0.08 + 0.2}s"/>
      </g>
    {/each}
    <g transform="translate(170 62)">
      <circle cx="-13" cy="-12" r="2.8" fill="#ff4d6d" class="blink"/>
      <rect x="-6.5" y="-15" width="13" height="22" rx="6.5" fill={accent} stroke="#1a0030" stroke-width="1.2"/>
      <path d="M-6.5 -7 H6.5 M-6.5 -2 H6.5" stroke="#1a0030" stroke-opacity="0.45" stroke-width="1.2"/>
      <path d="M-10 -1 Q-10 11 0 11 Q10 11 10 -1" stroke={accent} stroke-width="2" fill="none" stroke-linecap="round"/>
      <path d="M0 11 V19 M-6 19 H6" stroke={accent} stroke-width="2" stroke-linecap="round"/>
    </g>
  </svg>

{:else if gameId === "registry-07-hot-potato"}
  <!-- Hot Potato: a fused potato lobbed between two players -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <path class="hp-arc" d="M44 56 Q100 -12 156 56" stroke={accent} stroke-width="1.6" stroke-dasharray="3 4" fill="none" opacity="0.5"/>
    {#each [{ x: 36, c: "#7c5cff", flip: 1 }, { x: 164, c: "#3cf2dc", flip: -1 }] as b}
      <g transform="translate({b.x} 86) scale({b.flip} 1)">
        <path d="M-9 -15 L-16 -27 M9 -15 L16 -27" stroke={b.c} stroke-width="4" stroke-linecap="round"/>
        <circle cx="-16" cy="-27.5" r="2.8" fill={b.c}/>
        <circle cx="16" cy="-27.5" r="2.8" fill={b.c}/>
        <rect x="-11" y="-30" width="22" height="30" rx="11" fill={b.c} stroke="#1a1030" stroke-width="1.2"/>
        <circle cx="-3.5" cy="-20" r="3" fill="#fff"/>
        <circle cx="4" cy="-20" r="3" fill="#fff"/>
        <circle cx="-2.5" cy="-21" r="1.5" fill="#1a1030"/>
        <circle cx="5" cy="-21" r="1.5" fill="#1a1030"/>
        <ellipse cx="0.5" cy="-11" rx="2.4" ry="2.8" fill="#1a1030"/>
      </g>
    {/each}
    <g transform="translate(74 88)">
      <rect width="52" height="5" rx="2.5" fill="#000" fill-opacity="0.3"/>
      <rect width="52" height="5" rx="2.5" fill={accent} class="hp-timer"/>
    </g>
    <g class="hp-fly" transform="translate(100 22)">
      <circle r="17" fill="#ff4d1a" opacity="0.28" class="hp-heat"/>
      <g class="hp-spin">
        <path d="M2 -10 Q3 -17 8 -19" stroke="#3b2410" stroke-width="1.8" fill="none" stroke-linecap="round"/>
        <g transform="translate(8 -19)">
          <path class="hp-spark" d="M0 -5 L1.4 -1.4 L5 0 L1.4 1.4 L0 5 L-1.4 1.4 L-5 0 L-1.4 -1.4 Z" fill="#ffd84d" stroke="#ff6a2b" stroke-width="0.8"/>
        </g>
        <path d="M-13 -1 C-13 -9 -5 -12 2 -11 C9 -10 14 -5 13 2 C12 9 5 11 -2 10 C-9 9 -13 6 -13 -1 Z" fill="#d9a066" stroke="#6b3a14" stroke-width="1.5"/>
        <ellipse cx="-8" cy="4" rx="1.6" ry="1.1" fill="#a8743c"/>
        <ellipse cx="8" cy="-5" rx="1.4" ry="1" fill="#a8743c"/>
        <circle cx="-3.5" cy="-2.5" r="2.6" fill="#fff"/>
        <circle cx="3.5" cy="-2.5" r="2.6" fill="#fff"/>
        <circle cx="-3.5" cy="-2" r="1.3" fill="#2a1606"/>
        <circle cx="3.5" cy="-2" r="1.3" fill="#2a1606"/>
        <ellipse cx="0" cy="4.5" rx="2" ry="2.2" fill="#5a1d06"/>
        <path d="M11 -9 C12 -6 14 -6 13 -9 L12 -12 Z" fill="#7dd3fc"/>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-14-dont-get-caught"}
  <!-- Don't Get Caught: ghost guards sweep torch cones; you sneak below the wall -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <radialGradient id="{uid}-cone" cx="0" cy="0" r="50" gradientUnits="userSpaceOnUse">
        <stop offset="0" stop-color="#fff4c2" stop-opacity="0.75"/>
        <stop offset="1" stop-color="#fff4c2" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <defs>
      <clipPath id="{uid}-floor" clipPathUnits="userSpaceOnUse"><rect x="14" y="6" width="172" height="90" rx="8"/></clipPath>
    </defs>
    <rect x="14" y="6" width="172" height="90" rx="8" fill="#17163a" stroke="#4a4880"/>
    <path d="M14 36 H186 M14 66 H186 M44 6 V96 M74 6 V96 M104 6 V96 M134 6 V96 M164 6 V96" stroke="#fff" stroke-opacity="0.06"/>
    <g clip-path="url(#{uid}-floor)">
      <g transform="translate(88 20)">
        <g class="dgc-sweep"><path d="M0 0 L-18 46 A49 49 0 0 0 18 46 Z" fill="url(#{uid}-cone)"/></g>
      </g>
      <g transform="translate(166 80) rotate(90)">
        <g class="dgc-sweep d2"><path d="M0 0 L-16 42 A45 45 0 0 0 16 42 Z" fill="url(#{uid}-cone)"/></g>
      </g>
    </g>
    <g fill="#4b4a7a" stroke="#7a78b0" stroke-width="1">
      <rect x="54" y="6" width="8" height="36" rx="2"/>
      <rect x="54" y="58" width="62" height="8" rx="2"/>
      <rect x="116" y="24" width="8" height="42" rx="2"/>
      <rect x="140" y="50" width="46" height="8" rx="2"/>
    </g>
    <g class="dgc-player" transform="translate(70 81)">
      <g class="dgc-face">
        <circle r="6.5" fill="#15803d"/>
        <circle r="4.8" fill="#4ade80"/>
        <circle cx="2.2" cy="-1.6" r="1.1" fill="#052e16"/>
        <circle cx="2.2" cy="1.6" r="1.1" fill="#052e16"/>
      </g>
    </g>
    {#each [{ x: 88, y: 20, d: 0 }, { x: 166, y: 80, d: 0.6 }] as g}
      <g transform="translate({g.x} {g.y})">
        <g class="dgc-float" style="animation-delay: {g.d}s">
          <circle r="11" fill="#c7d2fe" opacity="0.16"/>
          <path d="M-7 7 V-1 A7 7 0 0 1 7 -1 V7 L4.7 5 L2.3 7 L0 5 L-2.3 7 L-4.7 5 Z" fill="#eef0ff"/>
          <ellipse cx="-2.6" cy="-0.6" rx="1.3" ry="1.9" fill="#1e1b4b"/>
          <ellipse cx="2.6" cy="-0.6" rx="1.3" ry="1.9" fill="#1e1b4b"/>
        </g>
      </g>
    {/each}
    <text x="166" y="69" text-anchor="middle" class="art-display dgc-huh" font-size="12" fill="#fde047">?</text>
  </svg>

{:else if gameId === "registry-17-fire-match-blow-shake"}
  <!-- Camp Fire: strike the match, blow, shake — the fire grows -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <radialGradient id="{uid}-glow">
        <stop offset="0" stop-color="#ffb02e" stop-opacity="0.55"/>
        <stop offset="1" stop-color="#ffb02e" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <ellipse cx="100" cy="72" rx="62" ry="32" fill="url(#{uid}-glow)" class="cf-glow"/>
    <g fill="#fff3c4">
      <circle class="cf-star" cx="52" cy="12" r="1.2"/>
      <circle class="cf-star d2" cx="70" cy="22" r="0.9"/>
      <circle class="cf-star d3" cx="132" cy="12" r="1.1"/>
      <circle class="cf-star" cx="146" cy="30" r="0.9"/>
    </g>
    <g fill="#5b5146" stroke="#2c2620" stroke-width="0.8">
      <ellipse cx="72" cy="91" rx="5" ry="3.2"/>
      <ellipse cx="84" cy="93" rx="5" ry="3"/>
      <ellipse cx="116" cy="93" rx="5" ry="3"/>
      <ellipse cx="128" cy="91" rx="5" ry="3.2"/>
    </g>
    <g transform="translate(100 86)">
      <g transform="rotate(-12)">
        <rect x="-28" y="-4.5" width="56" height="9" rx="4.5" fill="#7a4520" stroke="#3a1d08" stroke-width="1.2"/>
        <circle cx="24" r="3.4" fill="#c58a4f" stroke="#3a1d08" stroke-width="1"/>
      </g>
      <g transform="rotate(12)">
        <rect x="-28" y="-4.5" width="56" height="9" rx="4.5" fill="#8a5228" stroke="#3a1d08" stroke-width="1.2"/>
        <circle cx="-24" r="3.4" fill="#c58a4f" stroke="#3a1d08" stroke-width="1"/>
      </g>
    </g>
    <g transform="translate(100 84)">
      <g class="cf-flame"><path d={FLAME} fill="#ff5a1f"/></g>
      <g class="cf-flame d2"><path d={FLAME} fill="#ff9d1f" transform="scale(0.72)"/></g>
      <g class="cf-flame d3"><path d={FLAME} fill="#ffe680" transform="scale(0.42)"/></g>
    </g>
    {#each [[-6, 0], [5, 0.5], [11, 1.1], [-12, 1.6], [1, 2.1]] as [sx, d]}
      <g transform="translate({100 + sx} 56)">
        <circle r="1.4" fill="#ffd84d" class="cf-spark" style="animation-delay: {d}s"/>
      </g>
    {/each}
    <g stroke="#cfe8ff" stroke-width="2.2" stroke-linecap="round" fill="none">
      <path opacity="0.35" d="M20 38 H50 C58 38 60 30 54 28 C49 26 46 31 50 33"/>
      <path opacity="0.35" d="M26 48 H60 C68 48 70 56 64 58 C59 60 56 55 60 53"/>
      <path class="cf-wind" pathLength="60" d="M20 38 H50 C58 38 60 30 54 28 C49 26 46 31 50 33"/>
      <path class="cf-wind d2" pathLength="60" d="M26 48 H60 C68 48 70 56 64 58 C59 60 56 55 60 53"/>
    </g>
    <g transform="translate(40 90) rotate(-32)">
      <rect x="-1.8" y="-28" width="3.6" height="28" rx="1.2" fill="#f3d9a4" stroke="#8a6a3a" stroke-width="0.6"/>
      <ellipse cy="-30" rx="3.4" ry="4.4" fill="#e23b3b"/>
      <g transform="translate(0 -33)">
        <g class="cf-match-flare"><path d={FLAME} fill="#ffb02e" transform="scale(0.22)"/></g>
      </g>
    </g>
    <g transform="translate(160 68)">
      <path class="cf-shake-arc" d="M-15 -8 Q-19 0 -15 8 M15 -8 Q19 0 15 8" stroke={accent} stroke-width="2" stroke-linecap="round" fill="none"/>
      <g class="cf-shake">
        <rect x="-8.5" y="-14" width="17" height="28" rx="3.5" fill="#1e1405" stroke={accent} stroke-width="1.8"/>
        <path d={FLAME} fill="#ff9d1f" transform="translate(0 6) scale(0.24)"/>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-19-shave-the-yak"}
  <!-- Shave The Yak: clippers cut a stripe through a shaggy yak -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <clipPath id="{uid}-yak" clipPathUnits="userSpaceOnUse"><path d={YAK_BODY}/></clipPath>
    </defs>
    <ellipse cx="104" cy="92" rx="60" ry="5" fill="#000" opacity="0.3"/>
    <g transform="translate(110 58)">
      <g fill="#3e2410">
        <rect x="-28" y="18" width="7" height="14" rx="2.5"/>
        <rect x="-14" y="18" width="7" height="14" rx="2.5"/>
        <rect x="12" y="18" width="7" height="14" rx="2.5"/>
        <rect x="26" y="18" width="7" height="14" rx="2.5"/>
      </g>
      <path d={YAK_BODY} fill="#8a5a30" stroke="#3e2410" stroke-width="1.5" stroke-linejoin="round"/>
      <g stroke="#b07a48" stroke-width="1.6" stroke-linecap="round" fill="none">
        <path d="M-24 -14 q3 4 0 8 M-6 -18 q3 4 0 8 M14 -16 q3 4 0 8 M30 -10 q3 4 0 8 M-16 10 q3 4 0 8 M4 10 q3 4 0 8 M24 8 q3 4 0 8"/>
      </g>
      <g clip-path="url(#{uid}-yak)">
        <g class="yak-stripe">
          <g transform="translate(-30 -11)">
            <g class="yak-shave">
              <rect width="72" height="14" fill="#f6c1b0"/>
              <rect y="2" width="72" height="2.5" fill="#fff" opacity="0.45"/>
            </g>
          </g>
        </g>
      </g>
      <g class="yak-razor" transform="translate(42 -4)">
        <g class="yak-buzz">
          <rect x="-25" y="-6" width="21" height="12" rx="5" fill={accent} stroke="#053d24" stroke-width="1.3"/>
          <rect x="-19" y="-2" width="9" height="4" rx="2" fill="#053d24" opacity="0.5"/>
          <rect x="-5" y="-8.5" width="6" height="17" rx="1.6" fill="#e5e7eb" stroke="#374151" stroke-width="1"/>
          <path d="M1 -6.5 H3 M1 -3 H3 M1 0.5 H3 M1 4 H3 M1 7 H3" stroke="#9ca3af" stroke-width="1"/>
        </g>
        {#each [0, 0.3, 0.6] as d}
          <path class="yak-tuft" d="M-2 6 q2 -3 4 0 q2 3 4 0" stroke="#8a5a30" stroke-width="2" fill="none" stroke-linecap="round" style="animation-delay: {d}s"/>
        {/each}
      </g>
      <g transform="translate(-42 -8)">
        <path d="M-11 -9 C-18 -11 -22 -15 -21 -23" stroke="#f1e4c8" stroke-width="4" stroke-linecap="round" fill="none"/>
        <path d="M11 -9 C18 -11 22 -15 21 -23" stroke="#f1e4c8" stroke-width="4" stroke-linecap="round" fill="none"/>
        <ellipse rx="15" ry="14" fill="#7a4c26" stroke="#3e2410" stroke-width="1.4"/>
        <ellipse cy="6" rx="9.5" ry="6.8" fill="#d9a877" stroke="#3e2410" stroke-width="1"/>
        <ellipse cx="-3.2" cy="6" rx="1.4" ry="1.8" fill="#3e2410"/>
        <ellipse cx="3.2" cy="6" rx="1.4" ry="1.8" fill="#3e2410"/>
        <g transform="translate(-6 -3)"><g class="yak-blink"><circle r="2.7" fill="#fff"/><circle cx="0.6" cy="0.3" r="1.4" fill="#1a0e05"/></g></g>
        <g transform="translate(6 -3)"><g class="yak-blink"><circle r="2.7" fill="#fff"/><circle cx="0.6" cy="0.3" r="1.4" fill="#1a0e05"/></g></g>
        <path d="M-15 -6 L-12 -12 L-8 -7 L-4 -14 L0 -8 L4 -14 L8 -7 L12 -12 L15 -6 C14 -12 8 -16 0 -16 C-8 -16 -14 -12 -15 -6 Z" fill="#8a5a30" stroke="#3e2410" stroke-width="1" stroke-linejoin="round"/>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-20-odd-one-out"}
  <!-- Odd One Out: everyone acts normal… except one. The magnifier finds them. -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <ellipse cx="100" cy="90" rx="84" ry="5" fill="#000" opacity="0.28"/>
    {#each OO_BEANS as b}
      <g transform="translate({b.x} 88)">
        <g class="oo-bob" class:odd={b.odd}>
          <rect x="-11" y="-32" width="22" height="32" rx="11" fill={b.c} stroke="#1a1030" stroke-width="1.2"/>
          <circle cx="-4" cy="-21" r="3.2" fill="#fff"/>
          <circle cx="4" cy="-21" r="3.2" fill="#fff"/>
          <g class="oo-look" class:odd={b.odd}>
            <circle cx="-4" cy="-21" r="1.6" fill="#1a1030"/>
            <circle cx="4" cy="-21" r="1.6" fill="#1a1030"/>
          </g>
          <path d="M-3 -12 Q0 -10 3 -12" stroke="#1a1030" stroke-width="1.3" fill="none" stroke-linecap="round"/>
          {#if b.odd}
            <g transform="translate(10 -12)">
              <g class="oo-scratch">
                <path d="M0 0 L0 13" stroke={b.c} stroke-width="4" stroke-linecap="round"/>
                <circle cy="14" r="2.8" fill={b.c} stroke="#1a1030" stroke-width="0.8"/>
              </g>
            </g>
          {/if}
        </g>
      </g>
    {/each}
    <g transform="translate(133 40)">
      <text y="0" text-anchor="middle" class="art-display oo-bang" font-size="20" fill="#ff5cc8" stroke="#2a0016" stroke-width="1" paint-order="stroke">!</text>
    </g>
    <g class="oo-lens" transform="translate(133 66)">
      <line x1="9" y1="9" x2="19" y2="19" stroke="#e5e7eb" stroke-width="3"/>
      <line x1="14" y1="14" x2="20" y2="20" stroke="#ff5cc8" stroke-width="5" stroke-linecap="round"/>
      <circle r="12.5" fill="#fff" fill-opacity="0.14" stroke="#f5f5f5" stroke-width="3"/>
      <path d="M-7 -5 A8.5 8.5 0 0 1 -1 -8.5" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round" opacity="0.8"/>
    </g>
  </svg>

{:else if gameId === "registry-25-lowball-marketplace"}
  <!-- Lowball Marketplace: a silly listing and ever-lower bids -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <g transform="translate(60 51) rotate(-4)">
      <rect x="-34" y="-41" width="68" height="82" rx="6" fill="#f6faf5" stroke="#0b3d0b" stroke-width="1.4"/>
      <rect x="-29" y="-36" width="58" height="38" rx="3.5" fill="#d7f5d7"/>
      <g transform="translate(2 -16)">
        <path d="M10 -2 C16 -6 18 0 15 3" fill="#ffd84d" stroke="#8a6a00" stroke-width="1"/>
        <ellipse cx="2" cy="4" rx="13" ry="8" fill="#ffd84d" stroke="#8a6a00" stroke-width="1"/>
        <path d="M-2 2 C2 -1 8 0 9 4 C6 6 1 6 -2 2 Z" fill="#f5c400"/>
        <circle cx="-7" cy="-6" r="7" fill="#ffd84d" stroke="#8a6a00" stroke-width="1"/>
        <path d="M-13 -5 L-20 -3 L-13 -0.5 Z" fill="#ff8a3d" stroke="#a04a10" stroke-width="0.8" stroke-linejoin="round"/>
        <circle cx="-8.5" cy="-8" r="1.4" fill="#1f1300"/>
      </g>
      <rect x="-28" y="8" width="44" height="4.5" rx="2.2" fill="#b8c4b8"/>
      <rect x="-28" y="15.5" width="30" height="4.5" rx="2.2" fill="#d5ddd5"/>
      <text x="-28" y="36" class="art-display" font-size="16" fill="#157a2b">$450</text>
      <line x1="-29" y1="30" x2="-3" y2="30" stroke="#d92d2d" stroke-width="2" stroke-linecap="round" class="lb-strike" pathLength="1"/>
    </g>
    <g transform="translate(112 26)">
      <g class="lb-b1">
        <path d="M2 -4 L-5 1 L3 4 Z" fill="#fff" stroke="#1f2937" stroke-width="1.2" stroke-linejoin="round"/>
        <rect x="0" y="-9" width="38" height="18" rx="9" fill="#fff" stroke="#1f2937" stroke-width="1.2"/>
        <text x="19" y="5.5" text-anchor="middle" class="art-display" font-size="15" fill="#1f2937">$200</text>
      </g>
    </g>
    <g transform="translate(122 52)">
      <g class="lb-b2">
        <path d="M2 -4 L-5 1 L3 4 Z" fill="#7ee07e" stroke="#073b07" stroke-width="1.2" stroke-linejoin="round"/>
        <rect x="0" y="-9" width="32" height="18" rx="9" fill="#7ee07e" stroke="#073b07" stroke-width="1.2"/>
        <text x="16" y="5.5" text-anchor="middle" class="art-display" font-size="15" fill="#073b07">$12</text>
        <g transform="translate(34 -8)">
          <g class="lb-ok">
            <circle r="6.5" fill="#22c55e" stroke="#052e16" stroke-width="1.2"/>
            <path d="M-3 0 L-1 2.5 L3.2 -2.5" stroke="#fff" stroke-width="1.8" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
          </g>
        </g>
      </g>
    </g>
    <g transform="translate(110 78)">
      <g class="lb-b3">
        <g class="lb-shake">
          <path d="M2 -4 L-5 1 L3 4 Z" fill="#ff5c5c" stroke="#5c0a0a" stroke-width="1.2" stroke-linejoin="round"/>
          <rect x="0" y="-9" width="28" height="18" rx="9" fill="#ff5c5c" stroke="#5c0a0a" stroke-width="1.2"/>
          <text x="14" y="5.5" text-anchor="middle" class="art-display" font-size="15" fill="#fff">$1</text>
        </g>
        <g transform="translate(31 -7)">
          <g class="lb-no">
            <circle r="6.5" fill="#1f0a0a" stroke="#ff5c5c" stroke-width="1.4"/>
            <path d="M-2.6 -2.6 L2.6 2.6 M2.6 -2.6 L-2.6 2.6" stroke="#ff5c5c" stroke-width="1.8" stroke-linecap="round"/>
          </g>
        </g>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-40-paint-match"}
  <!-- Paint Match: phone sliders mix a colour until it matches the TV -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <g transform="translate(56 44)">
      <rect x="-34" y="-28" width="68" height="46" rx="5" fill="#140a14" stroke={accent} stroke-width="2"/>
      <rect x="-30" y="-24" width="60" height="38" rx="3" fill="#9b6bff"/>
      <path d="M-30 -21 Q-30 -24 -27 -24 H-12 L-30 -6 Z" fill="#fff" opacity="0.16"/>
      <path d="M-10 18 L-15 30 M10 18 L15 30 M-20 30 H20" stroke={accent} stroke-width="2.4" stroke-linecap="round"/>
    </g>
    <g transform="translate(101 42)">
      <g class="pm-wait" opacity="0">
        <circle r="8" fill="#2a1026" stroke="#fff" stroke-opacity="0.3" stroke-width="1.2"/>
        <text y="4.6" text-anchor="middle" class="art-display" font-size="13" fill="#ffd1f0">?</text>
      </g>
      <g class="pm-ok">
        <circle r="8.5" fill="#22c55e" stroke="#052e16" stroke-width="1.2"/>
        <path d="M-3.8 0 L-1.2 3 L4 -3" stroke="#fff" stroke-width="2.2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
      </g>
    </g>
    <g transform="translate(132 55)">
      <rect x="-18" y="-34" width="36" height="68" rx="6" fill="#160a14" stroke="#ffd1f0" stroke-opacity="0.55" stroke-width="1.6"/>
      <circle cy="-15" r="13" fill="#fff" fill-opacity="0.06"/>
      <circle cy="-15" r="11" class="pm-mix" fill="#9b6bff" stroke="#fff" stroke-opacity="0.35" stroke-width="1"/>
      {#each PAINTS as c, i}
        <line x1="-12" x2="12" y1={3 + i * 6} y2={3 + i * 6} stroke={c === "#111827" ? "#4b5563" : c} stroke-opacity="0.55" stroke-width="2" stroke-linecap="round"/>
        <g transform="translate(0 {3 + i * 6})">
          <circle r="2.7" fill={c} stroke="#fff" stroke-width="0.9" class="pm-knob k{i}"/>
        </g>
      {/each}
    </g>
    <g transform="translate(174 74) rotate(32)">
      <rect x="-2.2" y="-4" width="4.4" height="24" rx="2" fill="#a16207"/>
      <rect x="-2.8" y="-9" width="5.6" height="6" rx="1" fill="#d4d4d8"/>
      <path d="M-2.8 -9 C-3 -14 -1 -18 0 -20 C1 -18 3 -14 2.8 -9 Z" fill={accent}/>
    </g>
    <circle cx="158" cy="90" r="3" fill="#facc15" opacity="0.85"/>
    <circle cx="186" cy="58" r="2.4" fill="#3b82f6" opacity="0.85"/>
    <circle cx="164" cy="50" r="2" fill="#ef4444" opacity="0.85"/>
  </svg>

{:else if gameId === "registry-10-grid-tap-colors"}
  <!-- Grid Tap Colors: phones on the floor light up in sequence; tap the lit one -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    {#each GT_PHONES as p}
      <g transform="translate({p.x} {p.y})">
        <rect width="24" height="34" rx="4" fill="#0d2236" stroke={accent} stroke-opacity="0.7" stroke-width="1.4"/>
        <rect x="3" y="4" width="18" height="26" rx="2" fill="#1b3d5a"/>
        {#each GT_SEQUENCE as s, k}
          {#if s.phone === p.n - 1}
            <rect x="3" y="4" width="18" height="26" rx="2" fill={s.color} class="gt-lit" class:first={k === 0} style="animation-delay: {k * 0.6}s"/>
          {/if}
        {/each}
        <text x="12" y="22.5" text-anchor="middle" class="art-display" font-size="13" fill="#fff" fill-opacity="0.85">{p.n}</text>
      </g>
    {/each}
    <g class="gt-hand" transform="translate(70 29)">
      <circle r="7" fill="none" stroke="#fff" stroke-width="2" class="gt-ripple"/>
      <g transform="rotate(-20) scale(0.8)">
        <rect x="-6.5" y="11" width="19" height="17" rx="6.5" fill="#ffd2b0" stroke="#5b2a12" stroke-width="1.3"/>
        <path d="M4 16 H12 M4 21 H12" stroke="#5b2a12" stroke-width="1" opacity="0.55"/>
        <rect x="-10" y="15" width="7.5" height="11" rx="3.75" fill="#ffd2b0" stroke="#5b2a12" stroke-width="1.3"/>
        <rect x="-4" y="-1" width="8" height="19" rx="4" fill="#ffd2b0" stroke="#5b2a12" stroke-width="1.3"/>
        <rect x="-2.6" y="0.4" width="5.2" height="5" rx="2.2" fill="#fff" opacity="0.65"/>
        <rect x="-5.5" y="27" width="17" height="6" rx="2" fill={accent}/>
      </g>
    </g>
    <g transform="translate(172 72)">
      <rect x="-16" y="-12" width="32" height="22" rx="3" fill="#0b1a26" stroke={accent} stroke-width="1.6"/>
      <path d="M-6 14 H6" stroke={accent} stroke-width="2" stroke-linecap="round"/>
      {#each [0, 1, 2, 3, 4, 5, 6, 7] as i}
        <rect x={-11 + (i % 4) * 6} y={i < 4 ? -7 : 0} width="4" height="5" rx="1" fill={accent} opacity="0.45"/>
      {/each}
    </g>
  </svg>

{:else if gameId === "registry-27-word-build"}
  <!-- Word Build: three phones swap places until they spell PARTY -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    {#each [{ x: 52, t: "PA", cls: "wb-pa" }, { x: 92, t: "RT", cls: "wb-rt" }, { x: 132, t: "Y", cls: "wb-y" }] as ph}
      <g transform="translate({ph.x} 50)">
        <g class={ph.cls}>
          <rect x="-17" y="-26" width="34" height="52" rx="6" fill="#2a1606" stroke={accent} stroke-width="1.8"/>
          <rect x="-13" y="-21" width="26" height="40" rx="3" fill="#4a2a0a"/>
          <rect x="-13" y="-21" width="26" height="40" rx="3" fill="#22c55e" opacity="0.35" class="wb-glow"/>
          <text y="7.5" text-anchor="middle" class="art-display" font-size="22" fill="#ffe2b0">{ph.t}</text>
        </g>
      </g>
    {/each}
    <g transform="translate(92 88)">
      <g class="wb-check">
        <circle r="7" fill="#22c55e" stroke="#052e16" stroke-width="1.2"/>
        <path d="M-3.2 0 L-1 2.6 L3.4 -2.6" stroke="#fff" stroke-width="2" fill="none" stroke-linecap="round" stroke-linejoin="round"/>
      </g>
    </g>
    <g transform="translate(174 72)">
      <rect x="-3" y="-19" width="6" height="4" rx="1" fill={accent}/>
      <circle r="13" fill="#2d1b08" stroke={accent} stroke-width="2.2"/>
      <g class="wb-hand"><path d="M0 0 V-9" stroke="#ffe2b0" stroke-width="2" stroke-linecap="round"/></g>
      <circle r="1.8" fill={accent}/>
    </g>
  </svg>

{:else if gameId === "registry-28-wanted-ad"}
  <!-- Wanted Ad: a pencil doodles the outlaw on a dusty poster -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <g transform="translate(36 76)">
      <path d="M0 18 V-14 M0 -4 H-7 V-12 M0 2 H7 V-8" stroke="#4d7c0f" stroke-width="5" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
    </g>
    <g transform="translate(98 52) rotate(-3)">
      <path d="M-34 -46 L34 -46 L36 -20 L33 10 L35 46 L-34 46 L-36 20 L-33 -10 Z" fill="#ead1a1" stroke="#8a5a2b" stroke-width="1.4"/>
      <rect x="-29" y="-41" width="58" height="82" fill="none" stroke="#8a5a2b" stroke-opacity="0.45"/>
      <circle cy="-43" r="2" fill="#6b7280"/>
      <text y="-28" text-anchor="middle" class="art-display" font-size="16" fill="#5a3416">WANTED</text>
      <rect x="-19" y="-24" width="38" height="32" fill="#f6e8c8" stroke="#8a5a2b" stroke-width="1.2"/>
      <g transform="translate(0 -6)" stroke="#3b2410" stroke-width="1.6" stroke-linecap="round" fill="none">
        <path class="wa-face" pathLength="100" d="M0 -9 A9 9 0 1 1 0 9 A9 9 0 1 1 0 -9"/>
        <g class="wa-hat">
          <path d="M-13 -9 H13" stroke-width="2"/>
          <path d="M-7 -9 C-7 -17 7 -17 7 -9" fill="#8a5a2b"/>
        </g>
        <g class="wa-details">
          <circle cx="-3.2" cy="-1.5" r="0.6" fill="#3b2410"/>
          <circle cx="3.2" cy="-1.5" r="0.6" fill="#3b2410"/>
          <path d="M-6 3.5 C-4 1.5 -1 2 0 3 C1 2 4 1.5 6 3.5"/>
        </g>
      </g>
      <path d="M-22 16 H22 M-22 22 H14" stroke="#8a5a2b" stroke-width="1.6" stroke-linecap="round" opacity="0.6"/>
      <text y="39" text-anchor="middle" class="art-display" font-size="13" fill="#9b1c1c">$500 REWARD</text>
      <g class="wa-pencil" transform="translate(30 20)">
        <g transform="rotate(150)">
          <path d="M0 0 L-2 -5 H2 Z" fill="#3b2410"/>
          <path d="M-2 -5 L-2.6 -8 H2.6 L2 -5 Z" fill="#f2c79a"/>
          <rect x="-2.6" y="-26" width="5.2" height="18" fill="#facc15" stroke="#a16207" stroke-width="0.6"/>
          <rect x="-2.6" y="-30" width="5.2" height="4" rx="1" fill="#f472b6"/>
        </g>
      </g>
    </g>
    <g transform="translate(160 70)">
      <g class="wa-star">
        <path d="M0 -13 L3.6 -5 L12.4 -4 L5.8 2 L7.6 10.6 L0 6.2 L-7.6 10.6 L-5.8 2 L-12.4 -4 L-3.6 -5 Z" fill="#facc15" stroke="#854d0e" stroke-width="1.2" stroke-linejoin="round"/>
        <circle r="3" fill="#854d0e" opacity="0.35"/>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-26-audio-overlay"}
  <!-- Audio Overlay: dub your own audio over a looping GIF -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <g transform="translate(62 48)">
      <rect x="-38" y="-32" width="76" height="62" rx="6" fill="#141f52" stroke={accent} stroke-width="2"/>
      <rect x="20" y="-28" width="15" height="10" rx="2" fill={accent}/>
      <text x="27.5" y="-20" text-anchor="middle" class="art-display" font-size="9" fill="#0b1230">GIF</text>
      <g transform="translate(0 22)">
        <g class="ao-dance">
          <ellipse cy="-10" rx="11" ry="10" fill="#ffb86b"/>
          <path d="M-8 -14 L-15 -23 M8 -14 L15 -23" stroke="#ffb86b" stroke-width="4.5" stroke-linecap="round"/>
          <circle cx="-15.5" cy="-24" r="3" fill="#ffb86b" stroke="#7a3d0a" stroke-width="0.8"/>
          <circle cx="15.5" cy="-24" r="3" fill="#ffb86b" stroke="#7a3d0a" stroke-width="0.8"/>
          <g transform="translate(0 -27)">
            <path d="M-10 -6 L-9 -15 L-3 -9 Z M10 -6 L9 -15 L3 -9 Z" fill="#ffb86b" stroke="#7a3d0a" stroke-width="0.8" stroke-linejoin="round"/>
            <circle r="10" fill="#ffb86b" stroke="#7a3d0a" stroke-width="1"/>
            <circle cx="-3.6" cy="-1.5" r="1.6" fill="#1f1300"/>
            <circle cx="3.6" cy="-1.5" r="1.6" fill="#1f1300"/>
            <g transform="translate(0 4)"><ellipse class="ao-mouth" rx="2.6" ry="2.4" fill="#5a1d06"/></g>
          </g>
        </g>
      </g>
    </g>
    {#each [0, 1, 2, 3, 4] as i}
      <g transform="translate({110 + i * 6} 48)">
        <rect class="ao-bar" x="-1.8" y="-8" width="3.6" height="16" rx="1.8" fill={accent} style="animation-delay: {i * 0.12}s"/>
      </g>
    {/each}
    <g transform="translate(160 54)">
      <rect x="-7.5" y="-18" width="15" height="25" rx="7.5" fill="#dfe6ff" stroke={accent} stroke-width="1.6"/>
      <path d="M-7.5 -10 H7.5 M-7.5 -5 H7.5" stroke={accent} stroke-opacity="0.6" stroke-width="1.2"/>
      <path d="M-11 -1 Q-11 12 0 12 Q11 12 11 -1" stroke={accent} stroke-width="2" fill="none" stroke-linecap="round"/>
      <path d="M0 12 V20 M-7 20 H7" stroke={accent} stroke-width="2" stroke-linecap="round"/>
    </g>
    <g transform="translate(150 89)">
      <circle cx="0" cy="-3.4" r="3" fill="#ff4d6d" class="blink"/>
      <text x="6" y="0" class="art-display ao-rec" font-size="11" fill="#ff8aa0">REC</text>
    </g>
  </svg>

{:else if gameId === "registry-43-medical-story"}
  <!-- Medical Story: patient in bed, heart monitor, the diagnosis being written -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <g transform="translate(130 30)">
      <path d="M0 14 V44" stroke="#94a3b8" stroke-width="2"/>
      <rect x="-17" y="-14" width="34" height="28" rx="4" fill="#062320" stroke={accent} stroke-width="1.8"/>
      <path d="M-13 2 H-6 L-3 -8 L0 9 L3 -3 L5 2 H13" stroke={accent} stroke-opacity="0.25" stroke-width="1.6" fill="none" stroke-linejoin="round"/>
      <path class="ms-ecg" pathLength="80" d="M-13 2 H-6 L-3 -8 L0 9 L3 -3 L5 2 H13" stroke="#a7ffef" stroke-width="1.8" fill="none" stroke-linejoin="round" stroke-linecap="round"/>
    </g>
    <g transform="translate(155 50)">
      <path class="ms-heart" d="M0 4 C-7 -1 -6 -7 -2.5 -7 C-1 -7 0 -6 0 -5 C0 -6 1 -7 2.5 -7 C6 -7 7 -1 0 4 Z" fill="#ff4d6d"/>
    </g>
    <g transform="translate(70 74)">
      <path d="M-44 12 V20 M42 12 V20" stroke="#94a3b8" stroke-width="2.5" stroke-linecap="round"/>
      <rect x="-48" y="-26" width="6" height="40" rx="2" fill={accent} class="ms-frame"/>
      <rect x="42" y="-12" width="5" height="26" rx="2" fill={accent} class="ms-frame"/>
      <rect x="-44" y="-2" width="88" height="12" rx="3" fill="#f0fbf9" stroke="#0b4f4a" stroke-width="1"/>
      <ellipse cx="-30" cy="-6.5" rx="12" ry="5.5" fill="#fff" stroke="#94a3b8" stroke-width="1"/>
      <path d="M-21 -2 C-15 -16 34 -16 40 -2 Z" fill="#99f6e4" stroke="#0b4f4a" stroke-width="1.2" stroke-linejoin="round"/>
      <path d="M-10 -10 L-6 -2 M4 -12 L8 -2 M18 -12 L22 -2" stroke="#0b5c52" stroke-width="1.4" opacity="0.5"/>
      <g transform="translate(-29 -15.5)">
        <circle r="9.2" fill="#ffd3b4" stroke="#7a3b1c" stroke-width="1.15"/>
        <path d="M-8.8 -2.6 C-8.2 -8.4 -3.6 -10.4 1.6 -9.6 C5.2 -9 7.8 -6.6 8.8 -3.2 C6.4 -5.8 3.2 -6.6 -0.8 -6.2 C-4.2 -5.9 -6.8 -4.6 -8.8 -2.6 Z" fill="#5c341d"/>
        <g transform="translate(3 -3.5) rotate(16)">
          <rect x="-3.4" y="-1.7" width="6.8" height="3.4" rx="1.4" fill="#fff" stroke="#cbd5e1" stroke-width="0.7"/>
          <path d="M0 -1.1 V1.1 M-1.1 0 H1.1" stroke="#ef4444" stroke-width="0.95" stroke-linecap="round"/>
        </g>
        <circle cx="-5" cy="3.2" r="1.4" fill="#f87171" opacity="0.35"/>
        <circle cx="5" cy="3.2" r="1.4" fill="#f87171" opacity="0.35"/>
        <g transform="translate(-3.3 1.4)"><path class="ms-dizzy" d="M-1.5 0 A1.5 1.5 0 1 1 1.5 0" stroke="#3b1d0e" stroke-width="1.05" fill="none" stroke-linecap="round"/></g>
        <g transform="translate(3.3 1.4)"><path class="ms-dizzy" d="M-1.5 0 A1.5 1.5 0 1 1 1.5 0" stroke="#3b1d0e" stroke-width="1.05" fill="none" stroke-linecap="round"/></g>
        <path d="M-2.2 5.4 Q0 3.8 2.2 5.4" stroke="#3b1d0e" stroke-width="1.05" fill="none" stroke-linecap="round"/>
      </g>
    </g>
    <g transform="translate(172 74) rotate(6)">
      <rect x="-13" y="-17" width="26" height="34" rx="3" fill="#b8865b" stroke="#5a3a1e" stroke-width="1"/>
      <rect x="-10" y="-13" width="20" height="28" rx="1.5" fill="#fff"/>
      <rect x="-5" y="-19.5" width="10" height="5" rx="1.5" fill="#94a3b8"/>
      <path class="ms-write" pathLength="100" d="M-7 -7 H7 M-7 -1 H5 M-7 5 H7 M-7 11 H2" stroke="#0f766e" stroke-width="1.6" stroke-linecap="round" fill="none"/>
    </g>
  </svg>

{:else if gameId === "registry-44-western-standoff"}
  <!-- Western Standoff: sunset duel — DRAW!, a shot, the other hat flies -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <linearGradient id="{uid}-sun" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#ffe27a"/>
        <stop offset="1" stop-color="#ff7a2b"/>
      </linearGradient>
      <radialGradient id="{uid}-glow">
        <stop offset="0" stop-color="#ff9a3d" stop-opacity="0.5"/>
        <stop offset="1" stop-color="#ff9a3d" stop-opacity="0"/>
      </radialGradient>
    </defs>
    <circle cx="100" cy="72" r="52" fill="url(#{uid}-glow)"/>
    <path d="M72 76 A28 28 0 0 1 128 76 Z" fill="url(#{uid}-sun)"/>
    <rect x="6" y="76" width="188" height="20" rx="6" fill="#2b1507"/>
    <path d="M6 76 H194" stroke="#ffb34d" stroke-opacity="0.5" stroke-width="1"/>
    <g fill="#1a0b03">
      <path d="M18 76 V58 a3 3 0 0 1 6 0 V76 Z M24 66 h4 v-6 a2 2 0 0 1 4 0 v10 h-8 Z M18 68 h-4 v-5 a2 2 0 0 0 -4 0 v9 h8 Z"/>
      <path d="M182 76 V62 a2.5 2.5 0 0 1 5 0 V76 Z M187 69 h3 v-4 a1.6 1.6 0 0 1 3.2 0 v7 h-6.2 Z"/>
    </g>
    {#each [{ x: 50, shirt: "#2563eb", scarf: "#dc2626", flip: 1 }, { x: 150, shirt: "#dc2626", scarf: "#2563eb", flip: -1 }] as c}
      <g transform="translate({c.x} 78) scale({c.flip} 1)">
        <path d="M-5 -12 L-6 -1 H-2 L-0.5 -8 H0.5 L2 -1 H6 L5 -12 Z" fill="#3b4a6b"/>
        <path d="M-7.5 -1.5 H-1.5 V0.5 H-7.5 Z M1.5 -1.5 H7.5 V0.5 H1.5 Z" fill="#1a0b03"/>
        <path d="M-7 -26 Q0 -28 7 -26 L8 -11 H-8 Z" fill={c.shirt}/>
        <rect x="-8" y="-13.5" width="16" height="2.6" fill="#1a0b03"/>
        <rect x="-1.4" y="-13.8" width="2.8" height="3.2" rx="0.6" fill="#facc15"/>
        <path d="M5 -24 L16 -20" stroke={c.shirt} stroke-width="3.6" stroke-linecap="round"/>
        <circle cx="16.5" cy="-20" r="2" fill="#f1c27d"/>
        <rect x="17" y="-22.6" width="7.5" height="4.6" rx="1" fill="#111827" stroke="#cbd5e1" stroke-width="0.6"/>
        <path d="M-4 -26.5 H4 L0 -22.5 Z" fill={c.scarf}/>
        <circle cy="-30.5" r="4.6" fill="#f1c27d"/>
        <circle cx="2" cy="-31" r="0.9" fill="#1a0b03"/>
        {#if c.flip === 1}
          <ellipse cy="-34.5" rx="10" ry="2.2" fill="#8b5a2b"/>
          <path d="M-5 -35 Q-5 -42 0 -42 Q5 -42 5 -35 Z" fill="#8b5a2b"/>
          <rect x="-5" y="-37" width="10" height="1.6" fill="#3b2410"/>
        {:else}
          <g transform="translate(0 -36)">
            <g class="ws-hat">
              <ellipse cy="1.5" rx="10" ry="2.2" fill="#6b4423"/>
              <path d="M-5 1 Q-5 -6 0 -6 Q5 -6 5 1 Z" fill="#6b4423"/>
              <rect x="-5" y="-1" width="10" height="1.6" fill="#1a0b03"/>
            </g>
          </g>
        {/if}
      </g>
    {/each}
    <g transform="translate(76 58)">
      <path class="ws-flash" d="M0 -6 L2 -2 L7 0 L2 2 L0 6 L-1 2 L-4 0 L-1 -2 Z" fill="#fff4a8" stroke="#ffb02e" stroke-width="0.8"/>
    </g>
    <g transform="translate(100 28)">
      <g class="ws-draw">
        <text y="6" text-anchor="middle" class="art-display" font-size="20" fill="#fff4e0" stroke="#b91c1c" stroke-width="2.4" paint-order="stroke">DRAW!</text>
      </g>
    </g>
    <g class="ws-weed" transform="translate(100 85)">
      <g class="ws-roll">
        <circle r="7" fill="none" stroke="#d6a35c" stroke-width="1.4"/>
        <path d="M-5 -3 C-1 -8 4 -4 5 1 M-4 4 C0 0 3 5 5 -4 M-6 1 C-2 3 1 -1 2 -6" stroke="#e7c48a" stroke-width="1.2" fill="none"/>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-45-news-broadcast"}
  <!-- News Broadcast: anchor on air, LIVE bug, breaking-news ticker -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <linearGradient id="{uid}-studio" x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stop-color="#1e2a5e"/>
        <stop offset="1" stop-color="#0c1230"/>
      </linearGradient>
      <clipPath id="{uid}-ticker" clipPathUnits="userSpaceOnUse"><rect x="64" y="68" width="80" height="12"/></clipPath>
    </defs>
    <rect x="24" y="10" width="126" height="80" rx="8" fill="#0d0f1e" stroke={accent} stroke-width="2"/>
    <rect x="30" y="16" width="114" height="68" rx="4" fill="url(#{uid}-studio)"/>
    <g transform="translate(118 44)" stroke="#60a5fa" stroke-opacity="0.45" fill="none" stroke-width="1.2">
      <circle r="16"/>
      <path d="M-16 0 H16 M-14 -8 H14 M-14 8 H14"/>
      <ellipse class="ns-globe" rx="7" ry="16"/>
    </g>
    <g transform="translate(76 62)">
      <path d="M-20 0 C-20 -12 -12 -16 0 -16 C12 -16 20 -12 20 0 Z" fill="#273553"/>
      <path d="M-6 -16 L0 -6 L6 -16 Z" fill="#f8fafc"/>
      <path d="M0 -14 L-2.4 -10 L0 -2 L2.4 -10 Z" fill={accent}/>
      <circle cy="-25" r="9.5" fill="#f1c27d" stroke="#7a4a1c" stroke-width="0.8"/>
      <path d="M-9.5 -26 C-10 -36 10 -37 9.5 -26 C6 -31 -4 -32 -9.5 -26 Z" fill="#3b2410"/>
      <circle cx="-3.4" cy="-25" r="1.3" fill="#1f1300"/>
      <circle cx="3.4" cy="-25" r="1.3" fill="#1f1300"/>
      <g transform="translate(0 -19.5)"><ellipse class="ns-talk" rx="2.8" ry="1.8" fill="#7a1d1d"/></g>
    </g>
    <rect x="38" y="60" width="78" height="8" rx="2" fill="#334155"/>
    <rect x="30" y="68" width="34" height="12" fill="#dc2626"/>
    <text x="47" y="77.6" text-anchor="middle" class="art-display" font-size="10.5" fill="#fff">BREAKING</text>
    <rect x="64" y="68" width="80" height="12" fill="#f8fafc"/>
    <g clip-path="url(#{uid}-ticker)">
      <g class="ns-ticker">
        <text x="66" y="77.6" class="art-display" font-size="10" fill="#111827" textLength="168" lengthAdjust="spacing">DOG ELECTED MAYOR • MOON MADE OF CHEESE •</text>
        <text x="234" y="77.6" class="art-display" font-size="10" fill="#111827" textLength="168" lengthAdjust="spacing">DOG ELECTED MAYOR • MOON MADE OF CHEESE •</text>
      </g>
    </g>
    <g transform="translate(132 23)">
      <rect x="-12" y="-5" width="24" height="10" rx="2" fill="#dc2626"/>
      <circle cx="-7" r="2" fill="#fff" class="blink"/>
      <text x="2.5" y="3.6" text-anchor="middle" class="art-display" font-size="10" fill="#fff">LIVE</text>
    </g>
    <g transform="translate(174 64)">
      <path d="M0 8 L-9 30 M0 8 L9 30 M0 8 V30" stroke="#94a3b8" stroke-width="1.8" stroke-linecap="round"/>
      <rect x="-10" y="-8" width="22" height="16" rx="3" fill="#334155" stroke="#94a3b8" stroke-width="1"/>
      <rect x="-17" y="-4.5" width="8" height="9" rx="1.5" fill="#1e293b" stroke="#94a3b8" stroke-width="1"/>
      <circle cx="7" cy="-3" r="1.8" fill="#ef4444" class="blink"/>
    </g>
  </svg>

{:else if gameId === "registry-11-tier-ranking"}
  <!-- S-Tier Ranking: a tier list; one more entry gets dragged into S -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    {#each TIERS as t, i}
      <g transform="translate(24 {10 + i * 20})">
        <rect width="126" height="18" rx="3" class="tr-row"/>
        <rect width="18" height="18" rx="3" fill={t.color}/>
        <text x="9" y="14" text-anchor="middle" class="art-display" font-size="15" fill="#1a1308">{t.label}</text>
      </g>
    {/each}
    <!-- S: pizza -->
    <g transform="translate(46 12)">
      <rect width="14" height="14" rx="3" fill="#3a2a10"/>
      <path d="M2 3 L12 3 L7 12 Z" fill="#fbbf24" stroke="#b45309" stroke-width="0.8" stroke-linejoin="round"/>
      <circle cx="6" cy="5.5" r="1.1" fill="#dc2626"/><circle cx="8.4" cy="7.6" r="1" fill="#dc2626"/>
    </g>
    <!-- A: cat, star -->
    <g transform="translate(46 32)">
      <rect width="14" height="14" rx="3" fill="#3a2a10"/>
      <path d="M3 6 L3.5 2.5 L5.6 4.6 Z M11 6 L10.5 2.5 L8.4 4.6 Z" fill="#fb923c"/>
      <circle cx="7" cy="8" r="4" fill="#fb923c"/>
      <circle cx="5.6" cy="7.6" r="0.7" fill="#1f1300"/><circle cx="8.4" cy="7.6" r="0.7" fill="#1f1300"/>
    </g>
    <g transform="translate(64 32)">
      <rect width="14" height="14" rx="3" fill="#3a2a10"/>
      <path d="M7 2.5 L8.4 5.6 L11.6 5.9 L9.2 8 L9.9 11.2 L7 9.6 L4.1 11.2 L4.8 8 L2.4 5.9 L5.6 5.6 Z" fill="#fde047"/>
    </g>
    <!-- B: ball, heart, cloud -->
    <g transform="translate(46 52)">
      <rect width="14" height="14" rx="3" fill="#3a2a10"/>
      <circle cx="7" cy="7" r="4.4" fill="#60a5fa"/><path d="M2.6 7 H11.4 M7 2.6 V11.4" stroke="#1e3a8a" stroke-width="0.8"/>
    </g>
    <g transform="translate(64 52)">
      <rect width="14" height="14" rx="3" fill="#3a2a10"/>
      <path d="M7 11 C2 7.6 2.6 3.6 5 3.6 C6 3.6 6.6 4.2 7 5 C7.4 4.2 8 3.6 9 3.6 C11.4 3.6 12 7.6 7 11 Z" fill="#f472b6"/>
    </g>
    <g transform="translate(82 52)">
      <rect width="14" height="14" rx="3" fill="#3a2a10"/>
      <path d="M3.6 9.6 H10.6 A2.4 2.4 0 0 0 10 5 A3 3 0 0 0 4.4 5.4 A2.2 2.2 0 0 0 3.6 9.6 Z" fill="#e5e7eb"/>
    </g>
    <!-- C: sock -->
    <g transform="translate(46 72)">
      <rect width="14" height="14" rx="3" fill="#3a2a10"/>
      <path d="M5 2.5 H9 V8 L11 10 A2 2 0 0 1 8.4 12 L5 9 Z" fill="#a3e635"/>
    </g>
    <text x="72" y="14" text-anchor="middle" class="art-display tr-plus" font-size="12" fill="#ffd166" stroke="#3a2205" stroke-width="2" paint-order="stroke">+1</text>
    <g class="tr-drag" transform="translate(64 12)">
      <g class="tr-item">
        <rect width="14" height="14" rx="3" fill="#3a2a10" stroke="#ffd166" stroke-width="1.2"/>
        <circle cx="7" cy="7" r="4.6" fill="#f9a8d4"/>
        <circle cx="7" cy="7" r="1.6" fill="#3a2a10"/>
        <path d="M4.6 4.8 L5.4 5.2 M8.8 4.4 L9.4 5 M9.4 8.6 L10 9.2" stroke="#7c3aed" stroke-width="0.8" stroke-linecap="round"/>
      </g>
      <g class="tr-cursor" transform="translate(9 9)">
        <path d="M0 0 L0 11 L3 8.4 L5.2 12.6 L7 11.8 L4.8 7.6 L8.6 7.4 Z" fill="#fff" stroke="#1a1308" stroke-width="0.9" stroke-linejoin="round"/>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-41-hot-dog-shop"}
  <!-- Hot Dog Shop: a ketchup bottle squeezed along a hot dog, the meter
       fills to the line, the dog slides off and the next slides in -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <radialGradient id="{uid}-glow">
        <stop offset="0" stop-color={accent} stop-opacity="0.4"/>
        <stop offset="1" stop-color={accent} stop-opacity="0"/>
      </radialGradient>
    </defs>
    <ellipse cx="96" cy="62" rx="84" ry="36" fill="url(#{uid}-glow)"/>
    <!-- the dog on its tray (slides off right, next one slides in) -->
    <g transform="translate(92 66)">
      <g class="hd-dog">
        <path d="M-50 9 H50 L44 19 H-44 Z" fill="#e8443a" stroke="#6b1a12" stroke-width="1.2" stroke-linejoin="round"/>
        <path d="M-30 9 L-27 19 M-10 9 L-9 19 M10 9 L9 19 M30 9 L27 19" stroke="#fff6ea" stroke-width="4" opacity="0.85"/>
        <rect x="-40" y="-11" width="80" height="15" rx="7.5" fill="#e8a74e" stroke="#6b2d10" stroke-width="1.2"/>
        <rect x="-47" y="-9" width="94" height="11" rx="5.5" fill="#c2462c" stroke="#5a1a0e" stroke-width="1.2"/>
        <path d="M-40 -6.5 H40" stroke="#fff" stroke-width="1.4" stroke-linecap="round" opacity="0.35"/>
        <path
          class="hd-sauce"
          d="M-34 -3 L-28 -6.5 L-22 -3 L-16 -6.5 L-10 -3 L-4 -6.5 L2 -3 L8 -6.5 L14 -3 L20 -6.5 L26 -3 L32 -6.5"
          pathLength="100"
          stroke-dasharray="100"
          stroke-dashoffset="0"
          stroke="#e0231b"
          stroke-width="2.8"
          fill="none"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <path d="M-43 0 Q-43 12 -31 12 H31 Q43 12 43 0 Q31 5 0 5 Q-31 5 -43 0 Z" fill="#f0b860" stroke="#6b2d10" stroke-width="1.2" stroke-linejoin="round"/>
      </g>
    </g>
    <!-- the ketchup bottle, nozzle down, squeezing as it moves along -->
    <g transform="translate(64 18)">
      <g class="hd-bottle">
        <path class="hd-stream" d="M0 24 V40" stroke="#e0231b" stroke-width="2.6" stroke-linecap="round"/>
        <g class="hd-squeeze">
          <rect x="-8" y="-14" width="16" height="26" rx="6" fill="#e0231b" stroke="#6b0f0a" stroke-width="1.3"/>
          <rect x="-4.5" y="-6" width="9" height="9" rx="2" fill="#fff6ea"/>
          <path d="M-5 -10 V6" stroke="#fff" stroke-width="1.6" stroke-linecap="round" opacity="0.45"/>
        </g>
        <rect x="-5" y="11" width="10" height="6" rx="1.5" fill="#fff6ea" stroke="#6b0f0a" stroke-width="1.2"/>
        <path d="M-2.2 17 H2.2 L1 24 H-1 Z" fill="#fff6ea" stroke="#6b0f0a" stroke-width="1.1" stroke-linejoin="round"/>
      </g>
    </g>
    <!-- the mustard, waiting its turn -->
    <g transform="translate(172 66)">
      <rect x="-9" y="-16" width="18" height="30" rx="6" fill="#f5c400" stroke="#6b5000" stroke-width="1.3"/>
      <rect x="-5.5" y="-14" width="11" height="6" rx="1.5" fill="#e0231b" stroke="#6b5000" stroke-width="1.1" transform="translate(0 -6)"/>
      <path d="M-2 -26 H2 L1 -20 H-1 Z" fill="#e0231b" stroke="#6b5000" stroke-width="1" stroke-linejoin="round"/>
      <path d="M-5 -10 V8" stroke="#fff" stroke-width="1.6" stroke-linecap="round" opacity="0.45"/>
    </g>
    <!-- the meter, filling to the line -->
    <g transform="translate(46 90)">
      <rect width="96" height="6" rx="3" fill="#000" fill-opacity="0.3"/>
      <rect width="64" height="6" rx="3" fill="#ffd23f" class="hd-meter"/>
      <rect x="63" y="-2.5" width="2.4" height="11" rx="1.2" fill="#fff"/>
    </g>
  </svg>

{:else if gameId === "registry-35-bird-flight"}
  <!-- Bird Flight: a bird seen from above flaps down a meadow lane, swaying
       to steer as trees, a pole and a balloon scroll past; a phone either
       side flaps along as its wing -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <defs>
      <radialGradient id="{uid}-glow">
        <stop offset="0" stop-color={accent} stop-opacity="0.35"/>
        <stop offset="1" stop-color={accent} stop-opacity="0"/>
      </radialGradient>
      <clipPath id="{uid}-lane"><rect x="56" y="0" width="88" height="100" rx="6"/></clipPath>
    </defs>
    <ellipse cx="100" cy="66" rx="84" ry="34" fill="url(#{uid}-glow)"/>
    <!-- the lane, scrolling towards the bird -->
    <g clip-path="url(#{uid}-lane)">
      <rect x="56" y="0" width="88" height="100" fill="#8fd16a" fill-opacity="0.6"/>
      <g class="bfl-scroll">
        {#each [0, -100] as off}
          <g transform="translate(0 {off})">
            <rect x="56" y="0" width="88" height="12.5" fill="#fff" fill-opacity="0.1"/>
            <rect x="56" y="25" width="88" height="12.5" fill="#fff" fill-opacity="0.1"/>
            <rect x="56" y="50" width="88" height="12.5" fill="#fff" fill-opacity="0.1"/>
            <rect x="56" y="75" width="88" height="12.5" fill="#fff" fill-opacity="0.1"/>
            <!-- tree -->
            <circle cx="79" cy="22" r="10" fill="#3f9a3f" stroke="#1f5e22" stroke-width="1.4"/>
            <circle cx="75" cy="19" r="4.5" fill="#4fae49"/>
            <circle cx="83" cy="25" r="4" fill="#4fae49"/>
            <circle cx="75.5" cy="17.5" r="2" fill="#7fd16f"/>
            <!-- hot-air balloon from above -->
            <g transform="translate(124 56)">
              <circle r="9" fill="#ff6b6b" stroke="#3b2a4a" stroke-width="1.2"/>
              <path d="M0 0 L0 -9 A9 9 0 0 1 9 0 Z M0 0 L0 9 A9 9 0 0 1 -9 0 Z" fill="#fff1d6"/>
              <circle r="9" fill="none" stroke="#3b2a4a" stroke-width="1.2"/>
              <circle r="1.8" fill="#3b2a4a"/>
            </g>
            <!-- telegraph pole -->
            <g transform="translate(82 78)">
              <rect x="-9" y="-1.3" width="18" height="2.6" rx="1" fill="#6b4426" stroke="#3b2416" stroke-width="0.8"/>
              <circle r="2.4" fill="#8a5a33" stroke="#3b2416" stroke-width="0.8"/>
            </g>
            <!-- small tree -->
            <circle cx="126" cy="94" r="7" fill="#3f9a3f" stroke="#1f5e22" stroke-width="1.2"/>
            <circle cx="123.5" cy="92" r="2.4" fill="#7fd16f"/>
          </g>
        {/each}
      </g>
      <path d="M58.5 0 V100 M141.5 0 V100" stroke="#2c6e2e" stroke-width="4" stroke-dasharray="5 3"/>
    </g>
    <!-- the bird: sways side to side as one wing beats harder -->
    <g transform="translate(100 74)">
      <g class="bfl-sway">
        <ellipse cx="5" cy="8" rx="15" ry="4.5" fill="#000" fill-opacity="0.2"/>
        <g transform="translate(-4 -2)">
          <g class="bfl-wing">
            <path d="M0 -2 C-6 -8 -15 -9 -23 -5 C-21 -3 -20 -2 -19 0 C-20 1 -19 3 -17 4 C-14 3 -11 4 -9 5 C-7 6 -4 6 0 5 Z" fill="#ffc94a" stroke="#7a4a00" stroke-width="1.3" stroke-linejoin="round"/>
          </g>
        </g>
        <g transform="translate(4 -2)">
          <g class="bfl-wing">
            <path d="M0 -2 C6 -8 15 -9 23 -5 C21 -3 20 -2 19 0 C20 1 19 3 17 4 C14 3 11 4 9 5 C7 6 4 6 0 5 Z" fill="#ffc94a" stroke="#7a4a00" stroke-width="1.3" stroke-linejoin="round"/>
          </g>
        </g>
        <path d="M-3.5 7 L0 14 L3.5 7 Z" fill="#c2412d" stroke="#5a1a0e" stroke-width="1.1" stroke-linejoin="round"/>
        <ellipse cx="0" cy="1" rx="5.5" ry="8.5" fill="#ff6b6b" stroke="#5a1a0e" stroke-width="1.3"/>
        <circle cx="0" cy="-8" r="4.6" fill="#ff6b6b" stroke="#5a1a0e" stroke-width="1.3"/>
        <path d="M-1.8 -12 L0 -15.5 L1.8 -12 Z" fill="#ff9f43" stroke="#5a1a0e" stroke-width="0.9" stroke-linejoin="round"/>
        <circle cx="-1.7" cy="-8.8" r="0.9" fill="#1a1030"/>
        <circle cx="1.7" cy="-8.8" r="0.9" fill="#1a1030"/>
      </g>
    </g>
    <!-- a phone either side, flapping as its wing -->
    <g transform="translate(28 84)">
      <g class="bfl-phone-l">
        <rect x="-7" y="-28" width="14" height="24" rx="3.5" fill="#fff" stroke="#173a5e" stroke-width="1.4"/>
        <text y="-11" text-anchor="middle" class="art-display" font-size="13" fill="#0b5a7a">L</text>
      </g>
    </g>
    <g transform="translate(172 84)">
      <g class="bfl-phone-r">
        <rect x="-7" y="-28" width="14" height="24" rx="3.5" fill="#fff" stroke="#173a5e" stroke-width="1.4"/>
        <text y="-11" text-anchor="middle" class="art-display" font-size="13" fill="#0b5a7a">R</text>
      </g>
    </g>
  </svg>

{:else if gameId === "registry-46-street-match"}
  <!-- Street Match: a folded world map with a bouncing pin linked to a street-view frame -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <!-- folded 2D map panel -->
    <g transform="translate(64 56) rotate(-4)">
      <path d="M-38 -26 L-12 -32 L14 -24 L38 -30 V26 L14 32 L-12 24 L-38 30 Z" fill="#0d3b52" stroke={accent} stroke-width="1.5" stroke-linejoin="round"/>
      <path d="M-12 -32 V24 M14 -24 V32" stroke="#fff" stroke-opacity="0.22" stroke-width="1.2"/>
      <!-- stylized green road coverage line -->
      <path d="M-30 12 Q-12 -4 6 6 T30 -10" fill="none" stroke="#34d399" stroke-width="2.4" stroke-linecap="round"/>
      <path d="M-24 -14 Q0 -10 18 14" fill="none" stroke="#38bdf8" stroke-opacity="0.7" stroke-width="1.6" stroke-linecap="round"/>
      <!-- pulsing radar ring + bouncing location pin -->
      <g transform="translate(6 4)">
        <circle r="7" fill="none" stroke={accent} stroke-width="1.6" class="sm-art-ring"/>
        <g class="sm-art-pin">
          <path d="M0 0 C-5.5 -6 -7.5 -10.5 -7.5 -14.5 A7.5 7.5 0 1 1 7.5 -14.5 C7.5 -10.5 5.5 -6 0 0 Z" fill="#ff5f6d" stroke="#5b1224" stroke-width="1.3"/>
          <circle cy="-14.5" r="2.7" fill="#fff"/>
        </g>
      </g>
    </g>
    <!-- framed Street View postcard -->
    <g transform="translate(142 52) rotate(5)">
      <rect x="-32" y="-24" width="64" height="48" rx="6" fill="#0f172a" stroke="#fff" stroke-opacity="0.85" stroke-width="1.6"/>
      <rect x="-27" y="-19" width="54" height="31" rx="3" fill="#0ea5e9"/>
      <!-- horizon + perspective street -->
      <rect x="-27" y="-2" width="54" height="14" fill="#1e293b"/>
      <polygon points="-5,-2 5,-2 17,12 -17,12" fill="#475569"/>
      <line x1="0" y1="0" x2="0" y2="11" stroke="#facc15" stroke-width="1.5" stroke-dasharray="3 2"/>
      <!-- tiny buildings & sun -->
      <circle cx="14" cy="-11" r="4" fill="#fde047"/>
      <rect x="-23" y="-13" width="12" height="11" fill="#334155"/>
      <rect x="11" y="-10" width="12" height="8" fill="#1e3a5f"/>
      <!-- caption bar -->
      <text y="20" text-anchor="middle" class="art-display" font-size="9.5" fill={accent}>STREET VIEW</text>
    </g>
  </svg>

{:else if gameId === "registry-47-dream-pitch"}
  <!-- Dream Pitch: three fanned pitch cards (Map Pin, GIF Play, Drawn Outfit) lit by a stage spotlight -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <!-- soft stage spotlight beam -->
    <polygon points="100,2 42,96 158,96" fill={accent} fill-opacity="0.14"/>
    <!-- Card 1: Location pin -->
    <g transform="translate(56 58) rotate(-9)">
      <g class="dp-art-c1">
        <rect x="-20" y="-26" width="40" height="52" rx="6" fill="#0f2e3a" stroke="#2dd4bf" stroke-width="1.6"/>
        <path d="M-13 6 Q-2 -6 12 4" fill="none" stroke="#34d399" stroke-width="2" stroke-linecap="round"/>
        <path d="M0 0 C-4.5 -5 -6 -8.5 -6 -11.5 A6 6 0 1 1 6 -11.5 C6 -8.5 4.5 -5 0 0 Z" fill="#fb7185"/>
        <circle cy="-11.5" r="2.2" fill="#fff"/>
        <text y="19" text-anchor="middle" class="art-display" font-size="9" fill="#5eead4">SPOT</text>
      </g>
    </g>
    <!-- Card 2: Activity GIF -->
    <g transform="translate(100 52)">
      <g class="dp-art-c2">
        <rect x="-22" y="-28" width="44" height="56" rx="6" fill="#2d1b4e" stroke="#fbbf24" stroke-width="1.8"/>
        <circle cy="-4" r="12" fill="#fbbf24" fill-opacity="0.22" stroke="#fbbf24" stroke-width="1.4"/>
        <polygon points="-4,-10 8,-4 -4,2" fill="#fde047"/>
        <text y="20" text-anchor="middle" class="art-display" font-size="9.5" fill="#fde047">GIF</text>
      </g>
    </g>
    <!-- Card 3: Hand-drawn Outfit -->
    <g transform="translate(144 58) rotate(9)">
      <g class="dp-art-c3">
        <rect x="-20" y="-26" width="40" height="52" rx="6" fill="#3a122e" stroke={accent} stroke-width="1.6"/>
        <!-- tiny sketched t-shirt -->
        <path d="M-6 -14 L-13 -8 L-9 -4 L-6 -7 V8 H6 V-7 L9 -4 L13 -8 L6 -14 Q0 -10 -6 -14 Z" fill="none" stroke="#fff" stroke-width="1.8" stroke-linejoin="round"/>
        <text y="19" text-anchor="middle" class="art-display" font-size="9" fill="#fda4af">LOOK</text>
      </g>
    </g>
  </svg>

{:else}
  <!-- Fallback: dice -->
  <svg viewBox="0 0 200 100" class="card-svg" aria-hidden="true">
    <g transform="translate(86 52) rotate(-10)">
      <rect x="-16" y="-16" width="32" height="32" rx="7" fill={accent} fill-opacity="0.85" stroke="#fff" stroke-opacity="0.4"/>
      <circle cx="-7" cy="-7" r="3" fill="#fff"/><circle r="3" fill="#fff"/><circle cx="7" cy="7" r="3" fill="#fff"/>
    </g>
    <g transform="translate(120 58) rotate(14)">
      <rect x="-13" y="-13" width="26" height="26" rx="6" fill="#fff" fill-opacity="0.9"/>
      <circle cx="-5" cy="-5" r="2.6" fill={accent}/><circle cx="5" cy="5" r="2.6" fill={accent}/>
    </g>
  </svg>
{/if}
</span>

<style>
  .art {
    display: block;
    width: 100%;
    height: 100%;
  }
  .card-svg {
    width: 100%;
    height: 100%;
    display: block;
    overflow: visible;
  }
  .art-display {
    font-family: var(--font-display);
    letter-spacing: 0.02em;
  }
  .paused * {
    animation-play-state: paused !important;
  }

  /* Shared */
  .blink { animation: blink 1.2s steps(2, jump-none) infinite; }
  @keyframes blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.15; }
  }

  /* ── Tap Speed ── */
  .ts-finger { animation: ts-press 0.64s ease-in-out infinite; }
  .ts-ripple { animation: ts-ripple 0.64s ease-out infinite; }
  .ts-vs { animation: ts-vs 1.28s ease-in-out infinite; }
  .ts-streak-l { animation: ts-streak-l 0.9s ease-out infinite; }
  .ts-streak-r { animation: ts-streak-r 0.9s ease-out infinite; }
  .ts-streak-l.d2, .ts-streak-r.d2 { animation-delay: 0.3s; }
  .ts-streak-l.d3, .ts-streak-r.d3 { animation-delay: 0.6s; }
  @keyframes ts-press {
    0%, 100% { transform: translateY(6px); }
    35%, 50% { transform: translateY(0); }
  }
  @keyframes ts-ripple {
    0%, 30% { opacity: 0; transform: scale(1); }
    36% { opacity: 0.95; transform: scale(1); }
    100% { opacity: 0; transform: scale(2.1); }
  }
  @keyframes ts-vs {
    0%, 100% { transform: scale(1) rotate(-6deg); }
    50% { transform: scale(1.12) rotate(6deg); }
  }
  @keyframes ts-streak-l {
    0% { opacity: 0; transform: translateX(6px); }
    30% { opacity: 0.9; }
    100% { opacity: 0; transform: translateX(-8px); }
  }
  @keyframes ts-streak-r {
    0% { opacity: 0; transform: translateX(-6px); }
    30% { opacity: 0.9; }
    100% { opacity: 0; transform: translateX(8px); }
  }

  /* ── Escape Maze: 4 s along the route, a beat at the exit, reset ── */
  .em-dot { animation: em-run 5s linear infinite; }
  .em-trail { animation: em-trail 5s linear infinite; }
  .em-exit-glow { animation: em-exit 5s ease-out infinite; }
  @keyframes em-run {
    0% { transform: translate(40px, 22px); opacity: 1; }
    6.06% { transform: translate(40px, 42px); }
    18.18% { transform: translate(80px, 42px); }
    24.24% { transform: translate(80px, 22px); }
    36.36% { transform: translate(120px, 22px); }
    48.48% { transform: translate(120px, 62px); }
    54.55% { transform: translate(100px, 62px); }
    60.61% { transform: translate(100px, 82px); }
    72.73% { transform: translate(140px, 82px); }
    80%, 88% { transform: translate(164px, 82px); opacity: 1; }
    93% { transform: translate(164px, 82px); opacity: 0; }
    94% { transform: translate(40px, 22px); opacity: 0; }
    100% { transform: translate(40px, 22px); opacity: 1; }
  }
  @keyframes em-trail {
    0% { stroke-dashoffset: 100; opacity: 1; }
    80%, 88% { stroke-dashoffset: 0; opacity: 1; }
    93% { stroke-dashoffset: 0; opacity: 0; }
    94% { stroke-dashoffset: 100; opacity: 0; }
    100% { stroke-dashoffset: 100; opacity: 1; }
  }
  @keyframes em-exit {
    0%, 78% { transform: scale(0.7); opacity: 0.5; }
    84% { transform: scale(1.5); opacity: 1; }
    100% { transform: scale(0.7); opacity: 0.5; }
  }

  /* ── Sound Replication ── */
  .sr-bar { animation: sr-bar 0.9s ease-in-out infinite; }
  .sr-arc { animation: sr-arc 1.2s ease-in-out infinite; }
  .sr-arc.d2 { animation-delay: 0.2s; }
  @keyframes sr-bar {
    0%, 100% { transform: scaleY(0.35); }
    50% { transform: scaleY(1); }
  }
  @keyframes sr-arc {
    0%, 100% { opacity: 0.2; }
    50% { opacity: 1; }
  }

  /* ── Hot Potato: lobbed left → right → left along the dashed arc ── */
  .hp-fly { animation: hp-fly 3.2s linear infinite; }
  .hp-spin { animation: hp-spin 3.2s linear infinite; }
  .hp-spark { animation: hp-spark 0.3s ease-in-out infinite alternate; }
  .hp-timer { animation: hp-timer 3.2s linear infinite; }
  .hp-heat { animation: hp-heat 0.5s ease-in-out infinite alternate; }
  @keyframes hp-heat {
    from { transform: scale(0.85); opacity: 0.2; }
    to { transform: scale(1.1); opacity: 0.38; }
  }
  @keyframes hp-fly {
    0% { transform: translate(44px, 56px); }
    5% { transform: translate(58px, 41.1px); }
    10% { transform: translate(72px, 30.5px); }
    15% { transform: translate(86px, 24.1px); }
    20% { transform: translate(100px, 22px); }
    25% { transform: translate(114px, 24.1px); }
    30% { transform: translate(128px, 30.5px); }
    35% { transform: translate(142px, 41.1px); }
    40%, 50% { transform: translate(156px, 56px); }
    55% { transform: translate(142px, 41.1px); }
    60% { transform: translate(128px, 30.5px); }
    65% { transform: translate(114px, 24.1px); }
    70% { transform: translate(100px, 22px); }
    75% { transform: translate(86px, 24.1px); }
    80% { transform: translate(72px, 30.5px); }
    85% { transform: translate(58px, 41.1px); }
    90%, 100% { transform: translate(44px, 56px); }
  }
  @keyframes hp-spin {
    0% { transform: rotate(0deg); }
    40%, 50% { transform: rotate(360deg); }
    90%, 100% { transform: rotate(720deg); }
  }
  @keyframes hp-spark {
    from { transform: scale(0.7) rotate(0deg); }
    to { transform: scale(1.25) rotate(25deg); }
  }
  @keyframes hp-timer {
    0% { transform: scaleX(1); fill: #ffb02e; }
    80% { fill: #ff3b30; }
    100% { transform: scaleX(0); fill: #ff3b30; }
  }

  /* ── Don't Get Caught ── */
  .dgc-sweep { animation: dgc-sweep 3s ease-in-out infinite alternate; }
  .dgc-sweep.d2 { animation-duration: 2.4s; }
  .dgc-float { animation: dgc-float 1.6s ease-in-out infinite alternate; }
  .dgc-player { animation: dgc-sneak 6s ease-in-out infinite; }
  .dgc-face { animation: dgc-face 6s steps(1, end) infinite; }
  .dgc-huh { animation: dgc-huh 2.4s ease-in-out infinite; }
  @keyframes dgc-sweep {
    from { transform: rotate(-38deg); }
    to { transform: rotate(38deg); }
  }
  @keyframes dgc-float {
    from { transform: translateY(-1.5px); }
    to { transform: translateY(1.5px); }
  }
  @keyframes dgc-sneak {
    0%, 8% { transform: translate(28px, 81px); }
    30% { transform: translate(58px, 83px); }
    40% { transform: translate(58px, 83px); }
    55%, 62% { transform: translate(102px, 81px); }
    90% { transform: translate(40px, 82px); }
    100% { transform: translate(28px, 81px); }
  }
  @keyframes dgc-face {
    0% { transform: scaleX(1); }
    62% { transform: scaleX(-1); }
  }
  @keyframes dgc-huh {
    0%, 40%, 100% { opacity: 0; transform: translateY(2px); }
    55%, 80% { opacity: 1; transform: translateY(0); }
  }

  /* ── Camp Fire ── */
  .cf-flame { animation: cf-flicker 0.9s ease-in-out infinite alternate; }
  .cf-flame.d2 { animation-duration: 0.7s; animation-delay: 0.1s; }
  .cf-flame.d3 { animation-duration: 0.55s; animation-delay: 0.2s; }
  .cf-glow { animation: cf-glow 1.8s ease-in-out infinite alternate; }
  .cf-spark { animation: cf-spark 2.4s ease-out infinite; }
  .cf-star { animation: cf-twinkle 2.2s ease-in-out infinite alternate; }
  .cf-star.d2 { animation-delay: 0.7s; }
  .cf-star.d3 { animation-delay: 1.4s; }
  .cf-wind { stroke-dasharray: 22 38; animation: cf-wind 1.6s linear infinite; }
  .cf-wind.d2 { animation-delay: 0.5s; }
  .cf-match-flare { animation: cf-flicker 0.4s ease-in-out infinite alternate; }
  .cf-shake { animation: cf-shake 0.36s ease-in-out infinite alternate; }
  .cf-shake-arc { animation: sr-arc 0.72s ease-in-out infinite; }
  @keyframes cf-flicker {
    0% { transform: scale(0.94, 0.9) skewX(-3deg); }
    100% { transform: scale(1.05, 1.08) skewX(3deg); }
  }
  @keyframes cf-glow {
    from { opacity: 0.75; transform: scale(0.97); }
    to { opacity: 1; transform: scale(1.03); }
  }
  @keyframes cf-spark {
    0% { opacity: 0; transform: translate(0, 0); }
    10% { opacity: 1; }
    100% { opacity: 0; transform: translate(5px, -44px); }
  }
  @keyframes cf-twinkle {
    from { opacity: 0.25; }
    to { opacity: 1; }
  }
  @keyframes cf-wind {
    from { stroke-dashoffset: 60; }
    to { stroke-dashoffset: 0; }
  }
  @keyframes cf-shake {
    from { transform: rotate(-12deg); }
    to { transform: rotate(12deg); }
  }

  /* ── Shave The Yak: clippers run 2.7 s, hold, fur grows back ── */
  .yak-razor { animation: yak-razor 4.5s linear infinite; }
  .yak-shave { animation: yak-shave 4.5s linear infinite; }
  .yak-stripe { animation: yak-stripe 4.5s linear infinite; }
  .yak-buzz { animation: yak-buzz 0.1s linear infinite alternate; }
  .yak-tuft { animation: yak-tuft 0.9s ease-in infinite; }
  .yak-blink { animation: yak-blink 3.2s ease-in-out infinite; }
  @keyframes yak-razor {
    0% { transform: translate(-30px, -4px); opacity: 1; }
    60% { transform: translate(42px, -4px); opacity: 1; }
    66%, 92% { transform: translate(50px, -12px); opacity: 0; }
    93% { transform: translate(-30px, -4px); opacity: 0; }
    100% { transform: translate(-30px, -4px); opacity: 1; }
  }
  @keyframes yak-shave {
    0% { transform: scaleX(0); }
    60%, 100% { transform: scaleX(1); }
  }
  @keyframes yak-stripe {
    0%, 80% { opacity: 1; }
    92%, 100% { opacity: 0; }
  }
  @keyframes yak-buzz {
    from { transform: translateY(-0.6px); }
    to { transform: translateY(0.6px); }
  }
  @keyframes yak-tuft {
    0% { opacity: 1; transform: translate(0, 0) rotate(0deg); }
    100% { opacity: 0; transform: translate(-8px, 20px) rotate(60deg); }
  }
  @keyframes yak-blink {
    0%, 90%, 100% { transform: scaleY(1); }
    94% { transform: scaleY(0.1); }
  }

  /* ── Odd One Out ── */
  .oo-bob { animation: oo-bob 1.4s ease-in-out infinite alternate; }
  .oo-bob.odd { animation-delay: -0.7s; }
  .oo-look { animation: oo-look 2.8s ease-in-out infinite; }
  .oo-look.odd { animation-direction: reverse; }
  .oo-scratch { animation: oo-scratch 0.5s ease-in-out infinite alternate; }
  .oo-lens { animation: oo-lens 5s ease-in-out infinite; }
  .oo-bang { animation: oo-bang 5s ease-out infinite; }
  @keyframes oo-bob {
    from { transform: translateY(0); }
    to { transform: translateY(-2.5px); }
  }
  @keyframes oo-look {
    0%, 100% { transform: translateX(-1.2px); }
    50% { transform: translateX(1.2px); }
  }
  @keyframes oo-scratch {
    from { transform: rotate(-150deg); }
    to { transform: rotate(-185deg); }
  }
  @keyframes oo-lens {
    0%, 14% { transform: translate(34px, 66px); opacity: 1; }
    20%, 32% { transform: translate(67px, 66px); }
    38%, 50% { transform: translate(100px, 66px); }
    56%, 90% { transform: translate(133px, 66px); opacity: 1; }
    95% { transform: translate(133px, 66px); opacity: 0; }
    96% { transform: translate(34px, 66px); opacity: 0; }
    100% { transform: translate(34px, 66px); opacity: 1; }
  }
  @keyframes oo-bang {
    0%, 56% { opacity: 0; transform: scale(0.3); }
    62% { opacity: 1; transform: scale(1.3); }
    66%, 88% { opacity: 1; transform: scale(1); }
    94%, 100% { opacity: 0; transform: scale(1); }
  }

  /* ── Lowball Marketplace: bids pop in lower and lower ── */
  .lb-b1 { animation: lb-b1 5s ease-out infinite; }
  .lb-b2 { animation: lb-b2 5s ease-out infinite; }
  .lb-b3 { animation: lb-b3 5s ease-out infinite; }
  .lb-shake { animation: lb-shake 5s linear infinite; }
  .lb-no { animation: lb-no 5s ease-out infinite; }
  .lb-ok { animation: lb-ok 5s ease-out infinite; }
  .lb-strike { stroke-dasharray: 1 1; animation: lb-strike 5s ease-out infinite; }
  @keyframes lb-b1 {
    0% { transform: scale(0); opacity: 1; }
    6% { transform: scale(1.15); }
    10%, 88% { transform: scale(1); opacity: 1; }
    95%, 100% { transform: scale(1); opacity: 0; }
  }
  @keyframes lb-b2 {
    0%, 20% { transform: scale(0); opacity: 1; }
    26% { transform: scale(1.15); }
    30%, 88% { transform: scale(1); opacity: 1; }
    95%, 100% { transform: scale(1); opacity: 0; }
  }
  @keyframes lb-b3 {
    0%, 40% { transform: scale(0); opacity: 1; }
    46% { transform: scale(1.15); }
    50%, 88% { transform: scale(1); opacity: 1; }
    95%, 100% { transform: scale(1); opacity: 0; }
  }
  @keyframes lb-shake {
    0%, 52%, 64%, 100% { transform: translateX(0); }
    55%, 61% { transform: translateX(-2.5px); }
    58% { transform: translateX(2.5px); }
  }
  @keyframes lb-no {
    0%, 56% { transform: scale(0); }
    61% { transform: scale(1.25); }
    65%, 100% { transform: scale(1); }
  }
  @keyframes lb-ok {
    0%, 68% { transform: scale(0); }
    73% { transform: scale(1.25); }
    77%, 100% { transform: scale(1); }
  }
  @keyframes lb-strike {
    0%, 8% { stroke-dashoffset: 1; opacity: 1; }
    16%, 88% { stroke-dashoffset: 0; opacity: 1; }
    95%, 100% { stroke-dashoffset: 0; opacity: 0; }
  }

  /* ── Paint Match: the mix drifts to the TV colour, then a tick ── */
  .pm-mix { animation: pm-mix 5s ease-in-out infinite; }
  .pm-wait { animation: pm-wait 5s ease-in-out infinite; }
  .pm-ok { animation: pm-ok 5s ease-out infinite; }
  .pm-knob { animation: pm-knob 5s ease-in-out infinite; }
  .pm-knob.k0 { --a: -7px; --b: 3px; }
  .pm-knob.k1 { --a: 6px; --b: -9px; }
  .pm-knob.k2 { --a: -9px; --b: 5px; }
  .pm-knob.k3 { --a: -4px; --b: 2px; }
  .pm-knob.k4 { --a: 4px; --b: -8px; }
  @keyframes pm-mix {
    0%, 6% { fill: #e2574c; }
    30% { fill: #c75aa6; }
    55%, 92% { fill: #9b6bff; }
    100% { fill: #e2574c; }
  }
  @keyframes pm-knob {
    0%, 6% { transform: translateX(var(--a)); }
    55%, 92% { transform: translateX(var(--b)); }
    100% { transform: translateX(var(--a)); }
  }
  @keyframes pm-wait {
    0%, 52% { opacity: 1; transform: scale(1); }
    56%, 94% { opacity: 0; transform: scale(0.4); }
    100% { opacity: 1; transform: scale(1); }
  }
  @keyframes pm-ok {
    0%, 55% { opacity: 0; transform: scale(0.3); }
    61% { opacity: 1; transform: scale(1.3); }
    65%, 92% { opacity: 1; transform: scale(1); }
    98%, 100% { opacity: 0; transform: scale(1); }
  }

  /* ── Grid Tap Colors: 6 steps × 0.6 s ── */
  .gt-lit { opacity: 0; animation: gt-lit 3.6s linear infinite; }
  .gt-hand { animation: gt-hand 3.6s ease-in-out infinite; }
  .gt-ripple { animation: gt-ripple 0.6s ease-out infinite; }
  @keyframes gt-lit {
    0% { opacity: 0; }
    1.5%, 15% { opacity: 1; }
    16.67%, 100% { opacity: 0; }
  }
  @keyframes gt-hand {
    0%, 12% { transform: translate(70px, 29px); }
    16.67%, 28.67% { transform: translate(102px, 71px); }
    33.33%, 45.33% { transform: translate(38px, 29px); }
    50%, 62% { transform: translate(134px, 71px); }
    66.67%, 78.67% { transform: translate(134px, 29px); }
    83.33%, 95.33% { transform: translate(38px, 71px); }
    100% { transform: translate(70px, 29px); }
  }
  @keyframes gt-ripple {
    0% { opacity: 0.9; transform: scale(0.5); }
    100% { opacity: 0; transform: scale(1.7); }
  }

  /* ── Word Build: PA and Y swap so the phones spell PARTY ── */
  .wb-pa { animation: wb-pa 4.4s ease-in-out infinite; }
  .wb-y { animation: wb-y 4.4s ease-in-out infinite; }
  .wb-rt { animation: wb-rt 4.4s ease-in-out infinite; }
  .wb-glow { animation: wb-glow 4.4s ease-in-out infinite; }
  .wb-check { animation: wb-check 4.4s ease-out infinite; }
  .wb-hand { animation: wb-hand 4.4s linear infinite; }
  @keyframes wb-pa {
    0%, 16% { transform: translate(80px, 0); }
    28% { transform: translate(40px, -16px); }
    40%, 82% { transform: translate(0, 0); }
    89% { transform: translate(40px, -16px); }
    96%, 100% { transform: translate(80px, 0); }
  }
  @keyframes wb-y {
    0%, 16% { transform: translate(-80px, 0); }
    28% { transform: translate(-40px, 10px); }
    40%, 82% { transform: translate(0, 0); }
    89% { transform: translate(-40px, 10px); }
    96%, 100% { transform: translate(-80px, 0); }
  }
  @keyframes wb-rt {
    0%, 22%, 34%, 100% { transform: translateY(0); }
    28% { transform: translateY(-4px); }
  }
  @keyframes wb-glow {
    0%, 42% { opacity: 0; }
    48%, 78% { opacity: 0.35; }
    84%, 100% { opacity: 0; }
  }
  @keyframes wb-check {
    0%, 42% { opacity: 0; transform: scale(0.3); }
    48% { opacity: 1; transform: scale(1.25); }
    52%, 78% { opacity: 1; transform: scale(1); }
    84%, 100% { opacity: 0; transform: scale(1); }
  }
  @keyframes wb-hand {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

  /* ── Wanted Ad: the pencil draws the face, then the hat and moustache ── */
  .wa-face { stroke-dasharray: 100 100; animation: wa-face 5s linear infinite; }
  .wa-hat { animation: wa-hat 5s ease-out infinite; }
  .wa-details { animation: wa-details 5s ease-out infinite; }
  .wa-pencil { animation: wa-pencil 5s ease-in-out infinite; }
  .wa-star { animation: wa-star 4s ease-in-out infinite; }
  @keyframes wa-face {
    0% { stroke-dashoffset: 100; opacity: 1; }
    32%, 88% { stroke-dashoffset: 0; opacity: 1; }
    95% { stroke-dashoffset: 0; opacity: 0; }
    96%, 100% { stroke-dashoffset: 100; opacity: 1; }
  }
  @keyframes wa-details {
    0%, 34% { opacity: 0; }
    40%, 88% { opacity: 1; }
    95%, 100% { opacity: 0; }
  }
  @keyframes wa-hat {
    0%, 42% { opacity: 0; transform: translateY(-4px); }
    48%, 88% { opacity: 1; transform: translateY(0); }
    95%, 100% { opacity: 0; transform: translateY(0); }
  }
  /* Tip follows the r=9 face circle (centre 0,-6) clockwise from the top. */
  @keyframes wa-pencil {
    0% { transform: translate(0, -15px); }
    4% { transform: translate(6.4px, -12.4px); }
    8% { transform: translate(9px, -6px); }
    12% { transform: translate(6.4px, 0.4px); }
    16% { transform: translate(0, 3px); }
    20% { transform: translate(-6.4px, 0.4px); }
    24% { transform: translate(-9px, -6px); }
    28% { transform: translate(-6.4px, -12.4px); }
    32% { transform: translate(0, -15px); }
    38% { transform: translate(4px, -4px); }
    46% { transform: translate(-2px, -17px); }
    56%, 88% { transform: translate(30px, 20px); }
    100% { transform: translate(0, -15px); }
  }
  @keyframes wa-star {
    0%, 100% { transform: rotate(-8deg) scale(1); }
    50% { transform: rotate(8deg) scale(1.08); }
  }

  /* ── Audio Overlay ── */
  .ao-dance { animation: ao-dance 0.8s ease-in-out infinite alternate; }
  .ao-mouth { animation: ao-mouth 0.4s ease-in-out infinite alternate; }
  .ao-bar { animation: sr-bar 0.6s ease-in-out infinite; }
  @keyframes ao-dance {
    from { transform: rotate(-9deg) translateY(0); }
    to { transform: rotate(9deg) translateY(-2px); }
  }
  @keyframes ao-mouth {
    from { transform: scaleY(0.4); }
    to { transform: scaleY(1.2); }
  }

  /* ── Medical Story ── */
  .ms-ecg { stroke-dasharray: 22 58; animation: ms-ecg 1.4s linear infinite; }
  .ms-heart { animation: ms-heart 0.7s ease-in-out infinite; }
  .ms-dizzy { animation: ms-dizzy 1s linear infinite; }
  .ms-write { stroke-dasharray: 100 100; animation: ms-write 4s linear infinite; }
  @keyframes ms-ecg {
    from { stroke-dashoffset: 80; }
    to { stroke-dashoffset: 0; }
  }
  @keyframes ms-heart {
    0%, 100% { transform: scale(1); }
    20% { transform: scale(1.3); }
    40% { transform: scale(1); }
  }
  @keyframes ms-dizzy {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  @keyframes ms-write {
    0% { stroke-dashoffset: 100; opacity: 1; }
    60%, 85% { stroke-dashoffset: 0; opacity: 1; }
    95% { stroke-dashoffset: 0; opacity: 0; }
    96%, 100% { stroke-dashoffset: 100; opacity: 1; }
  }

  /* ── Western Standoff: DRAW!, a flash, the rival's hat flies ── */
  .ws-draw { animation: ws-draw 4s ease-out infinite; }
  .ws-flash { animation: ws-flash 4s ease-out infinite; }
  .ws-hat { animation: ws-hat 4s ease-out infinite; }
  .ws-weed { animation: ws-weed 4s linear infinite; }
  .ws-roll { animation: ws-roll 1s linear infinite; }
  @keyframes ws-draw {
    0%, 30% { opacity: 0; transform: scale(0.3); }
    36% { opacity: 1; transform: scale(1.25); }
    40%, 84% { opacity: 1; transform: scale(1); }
    90%, 100% { opacity: 0; transform: scale(1); }
  }
  @keyframes ws-flash {
    0%, 50% { opacity: 0; transform: scale(0.4); }
    53% { opacity: 1; transform: scale(1.6); }
    60%, 100% { opacity: 0; transform: scale(1); }
  }
  @keyframes ws-hat {
    0%, 52% { transform: translate(0, 0) rotate(0deg); opacity: 1; }
    70% { transform: translate(-14px, -22px) rotate(-200deg); opacity: 1; }
    80% { transform: translate(-18px, -10px) rotate(-320deg); opacity: 0; }
    92% { transform: translate(0, 0) rotate(0deg); opacity: 0; }
    100% { transform: translate(0, 0) rotate(0deg); opacity: 1; }
  }
  @keyframes ws-weed {
    0% { transform: translate(-10px, 85px); opacity: 0; }
    8% { opacity: 1; }
    92% { opacity: 1; }
    100% { transform: translate(210px, 85px); opacity: 0; }
  }
  @keyframes ws-roll {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }

  /* ── News Broadcast ── */
  .ns-ticker { animation: ns-ticker 8s linear infinite; }
  .ns-talk { animation: ao-mouth 0.28s ease-in-out infinite alternate; }
  .ns-globe { animation: ns-globe 4s ease-in-out infinite alternate; }
  @keyframes ns-ticker {
    from { transform: translateX(0); }
    to { transform: translateX(-168px); }
  }
  @keyframes ns-globe {
    from { transform: scaleX(1); }
    to { transform: scaleX(-1); }
  }

  /* ── S-Tier Ranking: drag a new entry up into S ── */
  .tr-drag { animation: tr-drag 4.5s ease-in-out infinite; }
  .tr-item { animation: tr-item 4.5s ease-out infinite; }
  .tr-cursor { animation: tr-cursor 4.5s ease-out infinite; }
  .tr-plus { animation: tr-plus 4.5s ease-out infinite; }
  @keyframes tr-drag {
    0%, 12% { transform: translate(166px, 78px); opacity: 1; }
    28% { transform: translate(142px, 48px); }
    44%, 86% { transform: translate(64px, 12px); opacity: 1; }
    94% { transform: translate(64px, 12px); opacity: 0; }
    95% { transform: translate(166px, 78px); opacity: 0; }
    100% { transform: translate(166px, 78px); opacity: 1; }
  }
  @keyframes tr-item {
    0%, 44% { transform: scale(1.12); }
    50%, 100% { transform: scale(1); }
  }
  @keyframes tr-cursor {
    0%, 46% { opacity: 1; }
    54%, 100% { opacity: 0; }
  }
  @keyframes tr-plus {
    0%, 48% { opacity: 0; transform: translateY(4px); }
    54%, 80% { opacity: 1; transform: translateY(-2px); }
    88%, 100% { opacity: 0; transform: translateY(-6px); }
  }

  /* ── Hot Dog Shop: squeeze along the dog, meter to the line, next dog ── */
  .hd-bottle { animation: hd-bottle 4s ease-in-out infinite; }
  .hd-squeeze { animation: hd-squeeze 0.3s ease-in-out infinite alternate; }
  .hd-stream { animation: hd-stream 4s linear infinite; }
  .hd-sauce { animation: hd-sauce 4s linear infinite; }
  .hd-dog { animation: hd-dog 4s cubic-bezier(0.4, 0, 0.2, 1) infinite; }
  .hd-meter { animation: hd-meter 4s linear infinite; }
  @keyframes hd-bottle {
    0%, 6% { transform: translate(0, -5px); }
    12% { transform: translate(0, 0); }
    58% { transform: translate(52px, 0); }
    64% { transform: translate(52px, -5px); }
    84%, 100% { transform: translate(0, -5px); }
  }
  @keyframes hd-squeeze {
    from { transform: scale(1, 1); }
    to { transform: scale(1.12, 0.94); }
  }
  @keyframes hd-stream {
    0%, 11% { opacity: 0; }
    13%, 57% { opacity: 1; }
    59%, 100% { opacity: 0; }
  }
  @keyframes hd-sauce {
    0%, 12% { stroke-dashoffset: 100; }
    58%, 76% { stroke-dashoffset: 0; }
    77%, 100% { stroke-dashoffset: 100; }
  }
  @keyframes hd-dog {
    0%, 64% { transform: translateX(0); opacity: 1; }
    76% { transform: translateX(96px); opacity: 0; }
    77% { transform: translateX(-96px); opacity: 0; }
    92%, 100% { transform: translateX(0); opacity: 1; }
  }
  @keyframes hd-meter {
    0%, 12% { transform: scaleX(0); }
    58%, 66% { transform: scaleX(1); }
    72%, 100% { transform: scaleX(0); }
  }

  /* ── Bird Flight ── */
  .bfl-scroll { animation: bfl-scroll 5s linear infinite; }
  .bfl-sway { animation: bfl-sway 3.2s ease-in-out infinite alternate; }
  .bfl-wing { animation: bfl-flap 0.45s ease-in-out infinite alternate; }
  .bfl-phone-l,
  .bfl-phone-r { animation: bfl-phone 0.45s ease-in-out infinite alternate; }
  .bfl-phone-r { animation-name: bfl-phone-r; }
  @keyframes bfl-scroll {
    from { transform: translateY(0); }
    to { transform: translateY(100px); }
  }
  @keyframes bfl-sway {
    from { transform: translateX(-13px) rotate(-12deg); }
    to { transform: translateX(13px) rotate(12deg); }
  }
  @keyframes bfl-flap {
    from { transform: scaleX(1); }
    to { transform: scaleX(0.45); }
  }
  @keyframes bfl-phone {
    from { transform: rotate(-24deg); }
    to { transform: rotate(18deg); }
  }
  @keyframes bfl-phone-r {
    from { transform: rotate(24deg); }
    to { transform: rotate(-18deg); }
  }

  /* ── Street Match ── */
  .sm-art-pin { animation: sm-art-pin 2.2s ease-in-out infinite; }
  .sm-art-ring { animation: sm-art-ring 2.2s ease-out infinite; }
  @keyframes sm-art-pin {
    0%, 100% { transform: translateY(0); }
    45% { transform: translateY(-5px); }
  }
  @keyframes sm-art-ring {
    0% { transform: scale(0.5); opacity: 0.9; }
    100% { transform: scale(1.8); opacity: 0; }
  }

  /* ── Dream Pitch ── */
  .dp-art-c1 { animation: dp-art-card 3s ease-in-out infinite; }
  .dp-art-c2 { animation: dp-art-card 3s ease-in-out 0.45s infinite; }
  .dp-art-c3 { animation: dp-art-card 3s ease-in-out 0.9s infinite; }
  @keyframes dp-art-card {
    0%, 100% { transform: translateY(0); }
    50% { transform: translateY(-4px); }
  }

  /* ── Light mode: parts that would blend into the brighter backdrops ── */
  .tr-row { fill: rgba(255, 255, 255, 0.1); }
  :global(.light) .tr-row { fill: rgba(40, 16, 0, 0.2); }
  :global(.light) .ts-streak-l,
  :global(.light) .ts-streak-r,
  :global(.light) .hp-arc { stroke: #fff; opacity: 0.85; }
  :global(.light) .sr-copy,
  :global(.light) .ao-bar,
  :global(.light) .ao-rec { fill: #fff; }
  :global(.light) .ms-frame { fill: #0f766e; }

  @media (prefers-reduced-motion: reduce) {
    .card-svg * {
      animation: none !important;
    }
    .gt-lit.first { opacity: 1; }
  }
</style>
