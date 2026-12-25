<script lang="ts">
  /**
   * Dance stock clips (see ../catalogue.ts). Same rules as EvilScenes. These
   * loop on a 120 BPM beat (0.5 s), so a dub can land on the moves.
   *
   *   robot     2 s — the robot hits four poses under the disco ball
   *   penguins  4 s — conga line: sway, sway, sway, KICK
   *   frog      2 s — a frog in headphones bobs on a lily pad
   */
  export let variant: string;
  export let fit: "cover" | "contain" = "cover";
  $: par = fit === "cover" ? "xMidYMid slice" : "xMidYMid meet";

  const TILE_COLORS = ["#ff5cc8", "#3cf2dc", "#ffd84d", "#a78bfa"];
  const TILES = [0, 1].flatMap((row) =>
    Array.from({ length: 8 }, (_, col) => ({ x: col * 20, y: 70 + row * 15, odd: (row + col) % 2 === 1, color: TILE_COLORS[(row * 3 + col) % 4] })),
  );
  const PENGUINS = [-52, -16, 20, 56, 92, 128, 164];
</script>

{#if variant === "robot"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#1a0f33" />
    {#each TILES as t}
      <rect class="b-tile" class:odd={t.odd} x={t.x + 0.5} y={t.y + 0.5} width="19" height="14" fill={t.color} opacity="0.6" />
    {/each}
    <g transform="translate(80 12)">
      <g class="b-beams">
        <path d="M-2 2 L-34 70 H-18 Z" fill="#ffd84d" opacity="0.14" />
        <path d="M2 2 L34 70 H18 Z" fill="#ff5cc8" opacity="0.14" />
      </g>
    </g>
    <path d="M80 0 V4" stroke="#9ca3af" stroke-width="1" />
    <g transform="translate(80 12)">
      <circle r="8" fill="#cbd5e1" class="o" />
      <path d="M-8 0 H8 M-7 -4 H7 M-7 4 H7 M0 -8 V8 M-4 -7 V7 M4 -7 V7" stroke="#94a3b8" stroke-width="0.6" />
      <g class="b-rays">
        <path d="M0 -13 V-17 M0 13 V17 M-13 0 H-17 M13 0 H17" stroke="#ffffff" stroke-width="1.2" stroke-linecap="round" />
      </g>
    </g>

    <g transform="translate(80 70)">
      <g class="b-body">
        <g class="b-bounce">
          <rect x="-8" y="-13" width="6" height="13" rx="1" fill="#94a3b8" class="o" />
          <rect x="2" y="-13" width="6" height="13" rx="1" fill="#94a3b8" class="o" />
          {#each [{ x: -11, cls: "b-sh-l", elbow: "b-el-l" }, { x: 11, cls: "b-sh-r", elbow: "b-el-r" }] as arm}
            <g transform="translate({arm.x} -31)">
              <g class={arm.cls}>
                <rect x="-1.8" y="0" width="3.6" height="9" rx="1.5" fill="#94a3b8" class="o" />
                <g transform="translate(0 9)">
                  <g class={arm.elbow}>
                    <rect x="-1.8" y="0" width="3.6" height="8" rx="1.5" fill="#cbd5e1" class="o" />
                    <path d="M-2.4 8 V11 M2.4 8 V11" stroke="#2a1f45" stroke-width="1.4" stroke-linecap="round" />
                  </g>
                </g>
              </g>
            </g>
          {/each}
          <rect x="-11" y="-34" width="22" height="21" rx="3" fill="#c9d3e8" class="o" />
          <rect x="-6" y="-29" width="12" height="9" rx="1.5" fill="#334155" />
          <circle class="b-led" cx="-3" cy="-24.5" r="1.5" fill="#5ee07e" />
          <circle class="b-led two" cx="1" cy="-24.5" r="1.5" fill="#ff5cc8" />
          <circle class="b-led" cx="4.2" cy="-24.5" r="1" fill="#ffd84d" />
          <g transform="translate(0 -35)">
            <g class="b-head">
              <rect x="-8" y="-13" width="16" height="12" rx="3" fill="#e2e8f0" class="o" />
              <rect x="-6" y="-11" width="12" height="7" rx="2" fill="#1e293b" />
              <rect class="b-eye" x="-4.5" y="-9" width="3" height="3" rx="0.8" fill="#5ad1ff" />
              <rect class="b-eye" x="1.5" y="-9" width="3" height="3" rx="0.8" fill="#5ad1ff" />
              <path d="M0 -13 V-18" stroke="#2a1f45" stroke-width="1.2" />
              <circle class="b-antenna" cy="-19" r="1.8" fill="#ef4444" />
            </g>
          </g>
        </g>
      </g>
    </g>
  </svg>

{:else if variant === "penguins"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#cdeeff" />
    <circle cx="134" cy="18" r="9" fill="#fff3c4" />
    <path d="M0 64 L18 40 L32 58 L46 46 L62 64 Z" fill="#eef9ff" class="o" />
    <path d="M96 64 L116 36 L134 64 Z" fill="#eef9ff" class="o" />
    <path d="M18 40 L22 50 L26 46 M116 36 L120 48 L124 44" stroke="#a9d8f5" stroke-width="1.2" fill="none" />
    <rect y="64" width="160" height="36" fill="#ffffff" />
    <path d="M0 64 H160" stroke="#a9d8f5" stroke-width="1.2" />
    <path d="M10 82 Q30 79 50 82 M90 92 Q112 89 134 92" stroke="#d7eefc" stroke-width="1.4" fill="none" />

    <g class="n-line">
      <!-- Identical penguins, one spacing apart: the line moves one spacing
           per loop, so the jump back at the loop is invisible. -->
      {#each PENGUINS as px}
        <g transform="translate({px} 84)">
          <ellipse cy="1" rx="8" ry="1.6" fill="#d7eefc" />
          <g class="n-sway">
            <g transform="translate(-3 -2)">
              <g class="n-kick"><ellipse cx="0" cy="2" rx="3" ry="1.4" fill="#ff9f43" /></g>
            </g>
            <ellipse cx="3" cy="0" rx="3" ry="1.4" fill="#ff9f43" />
            <ellipse cy="-11" rx="7.5" ry="11" fill="#1f2333" class="o" />
            <ellipse cx="1.6" cy="-9.5" rx="5" ry="8" fill="#ffffff" />
            <circle cx="2.4" cy="-17.5" r="1.4" fill="#ffffff" /><circle cx="2.8" cy="-17.5" r="0.7" fill="#1f2333" />
            <path d="M6 -17.5 L10.5 -16 L6 -15 Z" fill="#ff9f43" class="o" />
            <path d="M3 -11 Q9 -11 12 -14" stroke="#1f2333" stroke-width="2.4" fill="none" stroke-linecap="round" />
            <path d="M-4 -20 L0 -31 L4 -20 Z" fill="#ff5cc8" class="o" />
            <circle cy="-31" r="1.4" fill="#ffd84d" />
          </g>
        </g>
      {/each}
    </g>
  </svg>

{:else}
  <!-- frog -->
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#0e4d4a" />
    <g fill="#ffe9a8">
      <circle class="f-fly" cx="24" cy="22" r="1.2" /><circle class="f-fly two" cx="136" cy="30" r="1.2" /><circle class="f-fly" cx="118" cy="12" r="1" />
    </g>
    <path d="M6 100 Q4 60 10 30 M14 100 Q14 70 20 44 M150 100 Q152 64 146 36 M142 100 Q140 74 136 52" stroke="#14532d" stroke-width="3" fill="none" stroke-linecap="round" />
    <ellipse cx="28" cy="90" rx="14" ry="3.4" fill="#2f7d33" />
    <ellipse cx="134" cy="92" rx="12" ry="3" fill="#2f7d33" />
    {#each [0, 1] as r}
      <g transform="translate(80 84)">
        <ellipse class="f-ripple" class:two={r === 1} rx="30" ry="7" fill="none" stroke="#5eead4" stroke-width="1" opacity="0" />
      </g>
    {/each}
    <ellipse cx="80" cy="84" rx="26" ry="6" fill="#3f9e3c" class="o" />
    <path d="M80 84 L107 82 L105 88 Z" fill="#0e4d4a" />

    <g transform="translate(80 82)">
      <g class="f-bob">
        <path d="M-12 0 Q-20 -6 -10 -11 M12 0 Q20 -6 10 -11" stroke="#16a34a" stroke-width="4.4" fill="none" stroke-linecap="round" />
        <ellipse cx="-14" cy="0" rx="4" ry="1.6" fill="#16a34a" /><ellipse cx="14" cy="0" rx="4" ry="1.6" fill="#16a34a" />
        <g transform="translate(-11 -17)">
          <g class="f-arm-l"><path d="M0 0 V10" stroke="#22c55e" stroke-width="3.4" stroke-linecap="round" /><circle cy="11" r="2" fill="#16a34a" /></g>
        </g>
        <g transform="translate(11 -17)">
          <g class="f-arm-r"><path d="M0 0 V10" stroke="#22c55e" stroke-width="3.4" stroke-linecap="round" /><circle cy="11" r="2" fill="#16a34a" /></g>
        </g>
        <ellipse cy="-12" rx="13" ry="11" fill="#4ade80" class="o" />
        <ellipse cy="-9" rx="8" ry="7" fill="#bbf7d0" />
        <g transform="translate(0 -20)">
          <g class="f-head">
            <ellipse cy="-5" rx="14" ry="8.5" fill="#4ade80" class="o" />
            <circle cx="-8" cy="-12" r="5" fill="#4ade80" class="o" />
            <circle cx="8" cy="-12" r="5" fill="#4ade80" class="o" />
            <path d="M-13 -13 H-3 V-10 Q-3 -8 -6 -8 H-10 Q-13 -8 -13 -10 Z M3 -13 H13 V-10 Q13 -8 10 -8 H6 Q3 -8 3 -10 Z" fill="#111827" />
            <path d="M-3 -12 H3" stroke="#111827" stroke-width="1.2" />
            <path d="M-11.5 -12.2 l2 0" stroke="#ffffff" stroke-width="0.8" stroke-linecap="round" />
            <path d="M-7 -2 Q0 3 7 -2" stroke="#14532d" stroke-width="1.2" fill="none" stroke-linecap="round" />
            <path d="M-15 -8 Q-15 -26 0 -26 Q15 -26 15 -8" stroke="#ef4444" stroke-width="2.4" fill="none" />
            <rect x="-18" y="-11" width="5" height="7" rx="2" fill="#ef4444" class="o" />
            <rect x="13" y="-11" width="5" height="7" rx="2" fill="#ef4444" class="o" />
          </g>
        </g>
      </g>
    </g>
    {#each [{ x: 58, y: 44, cls: "" }, { x: 104, y: 40, cls: "two" }, { x: 82, y: 30, cls: "three" }] as note}
      <g transform="translate({note.x} {note.y})">
        <g class="f-note {note.cls}" opacity="0">
          <path d="M0 0 V-8 L5 -9.5 V-1.5" stroke="#ffd84d" stroke-width="1.4" fill="none" />
          <ellipse cx="-1.6" cy="0.4" rx="2" ry="1.5" fill="#ffd84d" />
          <ellipse cx="3.4" cy="-1.1" rx="2" ry="1.5" fill="#ffd84d" />
        </g>
      </g>
    {/each}
  </svg>
{/if}

<style>
  svg { display: block; width: 100%; height: 100%; }
  .o { stroke: #2a1f45; stroke-width: 1.2; stroke-linejoin: round; }

  /* ── Disco robot (2 s, beats every 0.5 s) ── */
  .b-tile { animation: b-tile 1s steps(1, end) infinite; }
  .b-tile.odd { animation-delay: -0.5s; }
  @keyframes b-tile { 0% { opacity: 0.85; } 50% { opacity: 0.25; } }
  .b-beams { animation: b-beams 1s ease-in-out infinite alternate; }
  @keyframes b-beams { from { transform: rotate(-18deg); } to { transform: rotate(18deg); } }
  .b-rays { animation: b-rays 0.5s linear infinite; }
  @keyframes b-rays { from { transform: rotate(0deg); opacity: 1; } to { transform: rotate(45deg); opacity: 0.4; } }
  .b-led { animation: b-led 0.5s steps(1, end) infinite; }
  .b-led.two { animation-delay: -0.25s; }
  @keyframes b-led { 0% { opacity: 1; } 50% { opacity: 0.2; } }
  .b-antenna { animation: b-led 0.25s steps(1, end) infinite; }
  .b-eye { animation: b-eye 2s steps(1, end) infinite; }
  @keyframes b-eye { 0% { transform: scale(1, 1); } 70% { transform: scale(1, 0.2); } 75% { transform: scale(1, 1); } }
  .b-bounce { animation: b-bounce 0.5s ease-out infinite; }
  @keyframes b-bounce {
    0% { transform: translateY(0); } 25% { transform: translateY(1.8px); } 100% { transform: translateY(0); }
  }
  .b-body { animation: b-body 2s steps(1, end) infinite; }
  @keyframes b-body {
    0% { transform: translateX(-3px); } 25% { transform: translateX(3px); } 50% { transform: translateX(0); } 75% { transform: translateX(0) translateY(-2px); }
  }
  .b-head { animation: b-head 2s steps(1, end) infinite; }
  @keyframes b-head {
    0% { transform: rotate(-9deg); } 25% { transform: rotate(9deg); } 50% { transform: rotate(0deg); } 75% { transform: rotate(0deg) translateY(-1.5px); }
  }
  .b-sh-l { animation: b-sh-l 2s steps(1, end) infinite; }
  @keyframes b-sh-l { 0% { transform: rotate(90deg); } 25% { transform: rotate(20deg); } 50% { transform: rotate(155deg); } 75% { transform: rotate(60deg); } }
  .b-el-l { animation: b-el-l 2s steps(1, end) infinite; }
  @keyframes b-el-l { 0% { transform: rotate(90deg); } 25% { transform: rotate(0deg); } 50% { transform: rotate(0deg); } 75% { transform: rotate(70deg); } }
  .b-sh-r { animation: b-sh-r 2s steps(1, end) infinite; }
  @keyframes b-sh-r { 0% { transform: rotate(-20deg); } 25% { transform: rotate(-90deg); } 50% { transform: rotate(-155deg); } 75% { transform: rotate(-60deg); } }
  .b-el-r { animation: b-el-r 2s steps(1, end) infinite; }
  @keyframes b-el-r { 0% { transform: rotate(0deg); } 25% { transform: rotate(-90deg); } 50% { transform: rotate(0deg); } 75% { transform: rotate(-70deg); } }

  /* ── Penguin conga (4 s: sway, sway, sway, KICK) ── */
  .n-line { animation: n-line 4s linear infinite; }
  @keyframes n-line { from { transform: translateX(0); } to { transform: translateX(36px); } }
  .n-sway { animation: n-sway 4s ease-in-out infinite; }
  @keyframes n-sway {
    0%, 50% { transform: rotate(-8deg) translateY(0); }
    25% { transform: rotate(8deg) translateY(0); }
    68% { transform: rotate(8deg) translateY(0); }
    75%, 84% { transform: rotate(-4deg) translateY(-3px); }
    100% { transform: rotate(-8deg) translateY(0); }
  }
  .n-kick { animation: n-kick 4s ease-out infinite; }
  @keyframes n-kick {
    0%, 70% { transform: rotate(0deg); } 75%, 84% { transform: rotate(-75deg) translateX(4px); } 92%, 100% { transform: rotate(0deg); }
  }

  /* ── Frog (2 s) ── */
  .f-bob { animation: f-bob 0.5s ease-in-out infinite; }
  @keyframes f-bob {
    0%, 100% { transform: translateY(0) scale(1, 1); }
    40% { transform: translateY(1px) scale(1.06, 0.9); }
  }
  .f-head { animation: f-head 1s ease-in-out infinite; }
  @keyframes f-head { 0%, 100% { transform: rotate(-7deg); } 50% { transform: rotate(7deg); } }
  .f-arm-l { animation: f-arm-l 1s ease-in-out infinite; }
  @keyframes f-arm-l { 0%, 100% { transform: rotate(150deg); } 50% { transform: rotate(35deg); } }
  .f-arm-r { animation: f-arm-r 1s ease-in-out infinite; }
  @keyframes f-arm-r { 0%, 100% { transform: rotate(-35deg); } 50% { transform: rotate(-150deg); } }
  .f-ripple { animation: f-ripple 1s ease-out infinite; }
  .f-ripple.two { animation-delay: -0.5s; }
  @keyframes f-ripple {
    from { transform: scale(0.7); opacity: 0.7; }
    to { transform: scale(1.5); opacity: 0; }
  }
  .f-note { animation: f-note 1s ease-out infinite; }
  .f-note.two { animation-delay: -0.33s; }
  .f-note.three { animation-delay: -0.66s; }
  @keyframes f-note {
    0% { transform: translate(0, 4px) rotate(-10deg); opacity: 0; }
    20% { opacity: 1; }
    100% { transform: translate(4px, -22px) rotate(12deg); opacity: 0; }
  }
  .f-fly { animation: f-fly 1s ease-in-out infinite alternate; }
  .f-fly.two { animation-delay: -1s; }
  @keyframes f-fly { from { opacity: 0.2; } to { opacity: 1; } }
</style>
