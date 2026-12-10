<script lang="ts">
  /**
   * Sports stock clips (see ../catalogue.ts). Same rules as EvilScenes.
   *
   *   dunk     3.5 s — run, leap, SLAM, hang on the rim, land
   *   penalty  4 s — run-up, the kick sails over the bar, hands on head
   *   bowling  4 s — swing, roll, the pins explode, celebration
   */
  export let variant: string;
  export let fit: "cover" | "contain" = "cover";
  $: par = fit === "cover" ? "xMidYMid slice" : "xMidYMid meet";

  const PIN = "M-2.3 0 Q-3.3 -5 -1.7 -8 Q-1.1 -10 -1.7 -12 Q0 -15.5 1.7 -12 Q1.1 -10 1.7 -8 Q3.3 -5 2.3 0 Z";
  const PINS = [
    { x: 124, dx: 10, dy: -30, r: 260 },
    { x: 131, dx: 18, dy: -40, r: -300 },
    { x: 138, dx: 22, dy: -22, r: 200 },
    { x: 145, dx: 14, dy: -46, r: -240 },
  ];
  const CROWD = Array.from({ length: 24 }, (_, i) => ({
    x: 4 + i * 6.6,
    y: i % 2 ? 22 : 28,
    c: ["#ff7ad9", "#ffc94a", "#5ad1ff", "#ffffff", "#ff9f43"][i % 5],
  }));
  const SPARKS = [[-12, -20], [10, -26], [20, -10], [-4, -32]];
</script>

{#if variant === "dunk"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#f2b770" />
    <rect y="52" width="160" height="10" fill="#e09a4f" />
    <rect y="82" width="160" height="18" fill="#d88c45" />
    <path d="M0 88 H160 M0 94 H160 M40 82 V88 M90 88 V94 M130 82 V88 M20 94 V100 M70 94 V100" stroke="#c4793a" stroke-width="0.8" />
    <path d="M60 82 Q60 92 40 96" stroke="#ffffff" stroke-width="1" fill="none" opacity="0.7" />

    <rect x="150" y="18" width="4" height="64" fill="#6b7280" />
    <path d="M150 22 H144" stroke="#6b7280" stroke-width="3" />
    <g transform="translate(143 21)">
      <g class="j-board"><rect x="-1.6" y="-13" width="3.2" height="26" rx="1" fill="#f8fafc" class="o" /></g>
    </g>
    <g transform="translate(141 27)">
      <g class="j-rim">
        <path d="M-1 0 L-3.5 8 M-5 0 L-6 8 M-10 0 L-9 8 M-15 0 L-12 8 M-3.5 8 H-12" stroke="#f8fafc" stroke-width="0.9" />
        <path d="M0 0 H-16" stroke="#ef4444" stroke-width="2.4" stroke-linecap="round" />
      </g>
    </g>
    <g transform="translate(134 31)">
      <g class="j-ball" opacity="0">
        <circle r="4" fill="#f97316" class="o" />
        <path d="M-4 0 H4 M0 -4 V4" stroke="#2a1f45" stroke-width="0.6" />
      </g>
    </g>

    <g transform="translate(20 82)">
      <g class="j-player">
        <g transform="translate(-2 -16)">
          <g class="j-leg-a"><path d="M0 0 V15" stroke="#3b2a1a" stroke-width="4" stroke-linecap="round" /><ellipse cx="1.5" cy="16" rx="3.4" ry="1.6" fill="#f8fafc" class="o" /></g>
        </g>
        <g transform="translate(2 -16)">
          <g class="j-leg-b"><path d="M0 0 V15" stroke="#4a3624" stroke-width="4" stroke-linecap="round" /><ellipse cx="1.5" cy="16" rx="3.4" ry="1.6" fill="#f8fafc" class="o" /></g>
        </g>
        <rect x="-5.5" y="-19" width="11" height="6" rx="2" fill="#1d4ed8" class="o" />
        <g transform="translate(-4 -30)">
          <g class="j-arm2"><path d="M0 0 V13" stroke="#4a3624" stroke-width="3.4" stroke-linecap="round" /></g>
        </g>
        <path d="M-6 -14 L-6 -31 Q0 -33 6 -31 L6 -14 Z" fill="#3b82f6" class="o" />
        <path d="M-2 -27 H2 M0 -27 V-19" stroke="#ffffff" stroke-width="1.2" />
        <circle cy="-37" r="5.6" fill="#7a4a2a" class="o" />
        <path d="M-5.6 -38 Q-5 -44 0 -43.5 Q5 -44 5.6 -38 Q2 -40.5 -5.6 -38 Z" fill="#1f1300" />
        <circle cx="2.4" cy="-37.5" r="0.8" fill="#1f1300" />
        <path d="M1 -34 Q3 -33 4.4 -34.5" stroke="#1f1300" stroke-width="0.8" fill="none" />
        <g transform="translate(4 -30)">
          <g class="j-arm">
            <path d="M0 0 V13" stroke="#3b2a1a" stroke-width="3.6" stroke-linecap="round" />
            <g transform="translate(0 16)">
              <g class="j-ball-hand">
                <circle r="4" fill="#f97316" class="o" />
                <path d="M-4 0 H4 M0 -4 V4" stroke="#2a1f45" stroke-width="0.6" />
              </g>
            </g>
          </g>
        </g>
      </g>
    </g>
  </svg>

{:else if variant === "penalty"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#6ec6ff" />
    <rect y="16" width="160" height="20" fill="#4b5563" />
    <g class="e-crowd">
      {#each CROWD as p}
        <circle cx={p.x} cy={p.y} r="2.4" fill={p.c} />
      {/each}
    </g>
    <rect y="36" width="160" height="64" fill="#87d36b" />
    <path d="M0 50 H160 M0 70 H160 M0 90 H160" stroke="#7cc760" stroke-width="8" />
    <path d="M52 66 H108" stroke="#ffffff" stroke-width="1" opacity="0.7" />
    <g stroke="#ffffff" stroke-width="0.5" opacity="0.6">
      {#each [56, 62, 68, 74, 80, 86, 92, 98, 104] as x}<path d="M{x} 36 V66" />{/each}
      {#each [42, 48, 54, 60] as y}<path d="M52 {y} H108" />{/each}
    </g>
    <path d="M52 66 V36 H108 V66" fill="none" stroke="#f8fafc" stroke-width="2.4" />

    <g transform="translate(80 66)">
      <g class="e-keeper">
        <path d="M-3 -10 V-1 M3 -10 V-1" stroke="#1f2937" stroke-width="2.6" stroke-linecap="round" />
        <g transform="translate(-5 -18)">
          <g class="e-karm-l" transform="rotate(40)"><path d="M0 0 V9" stroke="#facc15" stroke-width="2.6" stroke-linecap="round" /><circle cy="10" r="1.8" fill="#16a34a" /></g>
        </g>
        <g transform="translate(5 -18)">
          <g class="e-karm-r" transform="rotate(-40)"><path d="M0 0 V9" stroke="#facc15" stroke-width="2.6" stroke-linecap="round" /><circle cy="10" r="1.8" fill="#16a34a" /></g>
        </g>
        <rect x="-5.5" y="-20" width="11" height="11" rx="3" fill="#facc15" class="o" />
        <circle cy="-24" r="4.2" fill="#ffd2a8" class="o" />
        <circle cx="-1.5" cy="-24.4" r="0.6" fill="#1f2937" /><circle cx="1.5" cy="-24.4" r="0.6" fill="#1f2937" />
      </g>
    </g>

    <g transform="translate(80 90)">
      <g class="e-ball">
        <circle r="4.6" fill="#ffffff" class="o" />
        <path d="M0 -1.8 L1.7 -0.5 L1 1.5 H-1 L-1.7 -0.5 Z" fill="#1f2937" />
      </g>
    </g>

    <g transform="translate(64 100)">
      <g class="e-player">
        <g class="e-knees">
          <g transform="translate(-4 -18)">
            <g class="e-leg-l"><path d="M0 0 V16" stroke="#ffd2a8" stroke-width="4.4" stroke-linecap="round" /><rect x="-2.6" y="13" width="5.2" height="4" rx="1" fill="#111827" /></g>
          </g>
          <g transform="translate(4 -18)">
            <g class="e-leg-r"><path d="M0 0 V16" stroke="#f2c49b" stroke-width="4.4" stroke-linecap="round" /><rect x="-2.6" y="13" width="5.2" height="4" rx="1" fill="#111827" /></g>
          </g>
        </g>
        <g class="e-upper">
          <rect x="-8" y="-24" width="16" height="8" rx="2" fill="#f8fafc" class="o" />
          <g transform="translate(-8 -40)">
            <g class="e-arm-l" transform="rotate(15)"><path d="M0 0 V14" stroke="#ffd2a8" stroke-width="3.8" stroke-linecap="round" /></g>
          </g>
          <g transform="translate(8 -40)">
            <g class="e-arm-r" transform="rotate(-15)"><path d="M0 0 V14" stroke="#ffd2a8" stroke-width="3.8" stroke-linecap="round" /></g>
          </g>
          <path d="M-9 -22 L-9 -41 Q0 -44 9 -41 L9 -22 Z" fill="#ef4444" class="o" />
          <path d="M-4 -37 V-28 M1.5 -37 Q-1 -37 -1 -32.5 Q-1 -28 1.5 -28 Q4 -28 4 -32.5 Q4 -37 1.5 -37 Z" stroke="#ffffff" stroke-width="1.4" fill="none" />
          <g transform="translate(0 -42)">
            <g class="e-head">
              <circle cy="-5" r="6.4" fill="#5b3a1e" class="o" />
              <path d="M-6.4 -3 Q-7 1 -4 2 M6.4 -3 Q7 1 4 2" stroke="#ffd2a8" stroke-width="2" fill="none" />
            </g>
          </g>
        </g>
      </g>
    </g>
  </svg>

{:else}
  <!-- bowling -->
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#3b2a5e" />
    <path d="M0 22 H160" stroke="#ff5cc8" stroke-width="2" />
    <path d="M0 26 H160" stroke="#3cf2dc" stroke-width="1" opacity="0.7" />
    <rect x="112" y="34" width="44" height="22" rx="2" fill="#2a1f45" />
    <path d="M118 50 L124 40 L130 50 M136 40 V50 M142 40 L148 50 M148 40 L142 50" stroke="#ffd84d" stroke-width="1.4" fill="none" opacity="0.8" />
    <rect y="80" width="160" height="20" fill="#2b1f45" />
    <rect y="72" width="160" height="8" fill="#e4b06a" />
    <path d="M0 72 H160 M0 80 H160" stroke="#b9853f" stroke-width="1" />
    <path d="M30 76 h3 M56 76 h3 M82 76 h3" stroke="#b9853f" stroke-width="1.2" />

    {#each PINS as p}
      <g transform="translate({p.x} 74)">
        <g class="w-pin" style="--dx:{p.dx}px;--dy:{p.dy}px;--r:{p.r}deg">
          <path d={PIN} fill="#ffffff" class="o" />
          <path d="M-1.6 -9.6 H1.6 M-1.7 -8 H1.7" stroke="#ef4444" stroke-width="0.9" />
        </g>
      </g>
    {/each}
    <g transform="translate(128 64)">
      <g class="w-burst" opacity="0">
        <path d="M0 -12 L3 -4 L12 -6 L5 0 L12 6 L3 4 L0 12 L-3 4 L-12 6 L-5 0 L-12 -6 L-3 -4 Z" fill="#ffd84d" class="o" />
      </g>
    </g>
    {#each SPARKS as [sx, sy], i}
      <g transform="translate({136 + sx} {64 + sy})">
        <g class="w-spark" style="animation-delay:{i * 0.12}s" opacity="0">
          <path d="M0 -4 L1 -1 L4 0 L1 1 L0 4 L-1 1 L-4 0 L-1 -1 Z" fill="#ffffff" />
        </g>
      </g>
    {/each}

    <g transform="translate(44 76)">
      <g class="w-ball" opacity="0">
        <circle r="4.4" fill="#5b8cff" class="o" />
        <circle cx="-1.2" cy="-1.6" r="0.7" fill="#1e3a8a" /><circle cx="1" cy="-1.8" r="0.7" fill="#1e3a8a" /><circle cx="0" cy="0.4" r="0.7" fill="#1e3a8a" />
      </g>
    </g>

    <g transform="translate(26 80)">
      <g class="w-bowler">
        <g class="w-jump">
          <path d="M-3 -15 L-6 -1 M3 -15 L6 -1" stroke="#1f2937" stroke-width="3.8" stroke-linecap="round" />
          <ellipse cx="-6.5" cy="-0.5" rx="3" ry="1.4" fill="#ef4444" /><ellipse cx="7" cy="-0.5" rx="3" ry="1.4" fill="#ef4444" />
          <g transform="translate(-4 -29)">
            <g class="w-arm2" transform="rotate(30)"><path d="M0 0 V12" stroke="#ffd2a8" stroke-width="3.2" stroke-linecap="round" /></g>
          </g>
          <path d="M-6 -14 L-6 -31 Q0 -33 6 -31 L6 -14 Z" fill="#ff7ad9" class="o" />
          <circle cy="-36" r="5.4" fill="#ffd2a8" class="o" />
          <path d="M-5.4 -37 Q-4 -44 3 -42 Q6 -40 5.4 -37 Q0 -40 -5.4 -37 Z" fill="#7c2d12" />
          <circle cx="2.4" cy="-36.4" r="0.8" fill="#1f2937" />
          <path class="w-grin" d="M0.6 -33 Q2.8 -31.4 4.6 -33.2" stroke="#7f1d1d" stroke-width="0.9" fill="none" />
          <g transform="translate(3 -29)">
            <g class="w-arm">
              <path d="M0 0 V12" stroke="#ffd2a8" stroke-width="3.4" stroke-linecap="round" />
              <g transform="translate(0 15.5)">
                <g class="w-ball-hand">
                  <circle r="4.4" fill="#5b8cff" class="o" />
                  <circle cx="-1.2" cy="-1.6" r="0.7" fill="#1e3a8a" /><circle cx="1" cy="-1.8" r="0.7" fill="#1e3a8a" />
                </g>
              </g>
            </g>
          </g>
        </g>
      </g>
    </g>
  </svg>
{/if}

<style>
  svg { display: block; width: 100%; height: 100%; }
  .o { stroke: #2a1f45; stroke-width: 1.2; stroke-linejoin: round; }

  /* ── Slam dunk (3.5 s) ── */
  .j-player { animation: j-player 3.5s linear infinite; }
  @keyframes j-player {
    0% { transform: translate(0, 0); opacity: 0; }
    4% { transform: translate(8px, 0); opacity: 1; }
    28% { transform: translate(64px, 0); opacity: 1; animation-timing-function: ease-out; }
    38% { transform: translate(88px, -24px); animation-timing-function: ease-in; }
    48% { transform: translate(102px, -18px); }
    52%, 70% { transform: translate(104px, -16px); animation-timing-function: ease-in; }
    78% { transform: translate(104px, 0); }
    82% { transform: translate(104px, -5px); }
    86% { transform: translate(104px, 0); }
    92% { transform: translate(104px, 0); opacity: 1; }
    100% { transform: translate(104px, 0); opacity: 0; }
  }
  .j-arm { animation: j-arm 3.5s ease-in-out infinite; }
  @keyframes j-arm {
    0%, 7%, 14%, 21% { transform: rotate(-30deg); }
    3.5%, 10.5%, 17.5%, 24.5% { transform: rotate(30deg); }
    30% { transform: rotate(-80deg); }
    38%, 45% { transform: rotate(-172deg); }
    48% { transform: rotate(-110deg); }
    53%, 70% { transform: rotate(-168deg); }
    78% { transform: rotate(-60deg); }
    82%, 88% { transform: rotate(-165deg); }
    100% { transform: rotate(-165deg); }
  }
  .j-arm2 { animation: j-arm2 3.5s ease-in-out infinite; }
  @keyframes j-arm2 {
    0%, 7%, 14%, 21% { transform: rotate(30deg); }
    3.5%, 10.5%, 17.5%, 24.5% { transform: rotate(-30deg); }
    38%, 70% { transform: rotate(-150deg); }
    78% { transform: rotate(40deg); }
    82%, 100% { transform: rotate(160deg); }
  }
  .j-leg-a { animation: j-leg-a 3.5s ease-in-out infinite; }
  @keyframes j-leg-a {
    0%, 7%, 14%, 21% { transform: rotate(25deg); }
    3.5%, 10.5%, 17.5%, 24.5% { transform: rotate(-25deg); }
    32%, 48% { transform: rotate(-30deg); }
    54%, 62% { transform: rotate(8deg); }
    58%, 66% { transform: rotate(-6deg); }
    76%, 100% { transform: rotate(0deg); }
  }
  .j-leg-b { animation: j-leg-b 3.5s ease-in-out infinite; }
  @keyframes j-leg-b {
    0%, 7%, 14%, 21% { transform: rotate(-25deg); }
    3.5%, 10.5%, 17.5%, 24.5% { transform: rotate(25deg); }
    32%, 48% { transform: rotate(20deg); }
    54%, 62% { transform: rotate(-6deg); }
    58%, 66% { transform: rotate(8deg); }
    76%, 100% { transform: rotate(0deg); }
  }
  .j-ball-hand { animation: j-ball-hand 3.5s steps(1, end) infinite; }
  @keyframes j-ball-hand { 0% { opacity: 1; } 48% { opacity: 0; } }
  .j-ball { animation: j-ball 3.5s infinite; }
  @keyframes j-ball {
    0%, 47.9% { transform: translate(0, 0); opacity: 0; }
    48% { transform: translate(0, 0); opacity: 1; animation-timing-function: ease-in; }
    56% { transform: translate(0, 47px); animation-timing-function: ease-out; }
    63% { transform: translate(-2px, 30px); animation-timing-function: ease-in; }
    70% { transform: translate(-4px, 47px); animation-timing-function: ease-out; }
    75% { transform: translate(-6px, 40px); animation-timing-function: ease-in; }
    80% { transform: translate(-8px, 47px); opacity: 1; }
    94% { transform: translate(-30px, 47px) rotate(-200deg); opacity: 1; }
    100% { transform: translate(-30px, 47px) rotate(-200deg); opacity: 0; }
  }
  .j-rim { animation: j-rim 3.5s ease-out infinite; }
  @keyframes j-rim {
    0%, 47% { transform: rotate(0deg); }
    52%, 70% { transform: rotate(-14deg); }
    76% { transform: rotate(5deg); }
    82% { transform: rotate(-2deg); }
    88%, 100% { transform: rotate(0deg); }
  }
  .j-board { animation: j-board 3.5s linear infinite; }
  @keyframes j-board {
    0%, 47% { transform: translateX(0); }
    49%, 53%, 57%, 61% { transform: translateX(1px); }
    51%, 55%, 59%, 63% { transform: translateX(-1px); }
    65%, 100% { transform: translateX(0); }
  }

  /* ── Penalty miss (4 s) ── */
  .e-player { animation: e-player 4s linear infinite; }
  @keyframes e-player {
    0% { transform: translate(-22px, 0); opacity: 0; }
    4% { opacity: 1; }
    6%, 14%, 22% { transform: translate(-16px, -1.5px); }
    10%, 18% { transform: translate(-9px, 0); }
    25% { transform: translate(0, 0); }
    92% { transform: translate(0, 0); opacity: 1; }
    100% { transform: translate(0, 0); opacity: 0; }
  }
  .e-leg-r { animation: e-leg-r 4s ease-in-out infinite; }
  @keyframes e-leg-r {
    0%, 22% { transform: rotate(0deg) scale(1, 1); }
    24% { transform: rotate(18deg) scale(1, 0.85); }
    28% { transform: rotate(-20deg) scale(1, 0.75); }
    34%, 100% { transform: rotate(0deg) scale(1, 1); }
  }
  .e-knees { animation: e-knees 4s ease-in-out infinite; }
  @keyframes e-knees {
    0%, 54% { transform: translateY(0) scale(1, 1); }
    62%, 90% { transform: translateY(0) scale(1, 0.45); }
    100% { transform: translateY(0) scale(1, 1); }
  }
  .e-upper { animation: e-upper 4s ease-in-out infinite; }
  @keyframes e-upper {
    0%, 54% { transform: translateY(0); }
    62%, 90% { transform: translateY(9px); }
    100% { transform: translateY(0); }
  }
  .e-arm-l { animation: e-arm-l 4s ease-in-out infinite; }
  @keyframes e-arm-l {
    0%, 22% { transform: rotate(15deg); } 28% { transform: rotate(60deg); } 40% { transform: rotate(15deg); }
    54%, 90% { transform: rotate(165deg); } 100% { transform: rotate(15deg); }
  }
  .e-arm-r { animation: e-arm-r 4s ease-in-out infinite; }
  @keyframes e-arm-r {
    0%, 22% { transform: rotate(-15deg); } 28% { transform: rotate(-60deg); } 40% { transform: rotate(-15deg); }
    54%, 90% { transform: rotate(-165deg); } 100% { transform: rotate(-15deg); }
  }
  .e-head { animation: e-head 4s ease-in-out infinite; }
  @keyframes e-head {
    0%, 58% { transform: rotate(0deg); }
    62%, 70%, 78%, 86% { transform: rotate(-10deg); }
    66%, 74%, 82% { transform: rotate(10deg); }
    92%, 100% { transform: rotate(0deg); }
  }
  .e-ball { animation: e-ball 4s infinite; }
  @keyframes e-ball {
    0% { transform: translate(0, 0) scale(1) rotate(0deg); opacity: 0; }
    4%, 25% { transform: translate(0, 0) scale(1) rotate(0deg); opacity: 1; animation-timing-function: ease-out; }
    46% { transform: translate(6px, -72px) scale(0.45) rotate(540deg); opacity: 1; animation-timing-function: linear; }
    54%, 100% { transform: translate(8px, -98px) scale(0.35) rotate(720deg); opacity: 0; }
  }
  .e-keeper { animation: e-keeper 4s ease-in-out infinite; }
  @keyframes e-keeper {
    0%, 30% { transform: translate(0, 0); }
    38% { transform: translate(-6px, -10px) rotate(-12deg); }
    46% { transform: translate(-6px, 0) rotate(-6deg); }
    54%, 100% { transform: translate(0, 0) rotate(0deg); }
  }
  .e-karm-l { animation: e-karm-l 4s ease-in-out infinite; }
  @keyframes e-karm-l {
    0%, 30% { transform: rotate(40deg); } 38%, 46% { transform: rotate(160deg); }
    56%, 86% { transform: rotate(80deg); } 94%, 100% { transform: rotate(40deg); }
  }
  .e-karm-r { animation: e-karm-r 4s ease-in-out infinite; }
  @keyframes e-karm-r {
    0%, 30% { transform: rotate(-40deg); } 38%, 46% { transform: rotate(-160deg); }
    56%, 86% { transform: rotate(-80deg); } 94%, 100% { transform: rotate(-40deg); }
  }
  .e-crowd { animation: e-crowd 4s ease-in-out infinite; }
  @keyframes e-crowd {
    0%, 26% { transform: translateY(0); } 34%, 40% { transform: translateY(-2px); } 52%, 90% { transform: translateY(1.5px); } 100% { transform: translateY(0); }
  }

  /* ── Bowling strike (4 s) ── */
  .w-arm { animation: w-arm 4s ease-in-out infinite; }
  @keyframes w-arm {
    0%, 2% { transform: rotate(-10deg); }
    11% { transform: rotate(75deg); }
    18% { transform: rotate(-40deg); }
    24% { transform: rotate(-110deg); }
    40% { transform: rotate(-60deg); }
    58% { transform: rotate(-60deg); }
    62%, 70%, 78% { transform: rotate(-165deg); }
    66%, 74%, 82% { transform: rotate(-140deg); }
    92%, 100% { transform: rotate(-10deg); }
  }
  .w-arm2 { animation: w-arm2 4s ease-in-out infinite; }
  @keyframes w-arm2 {
    0%, 8% { transform: rotate(30deg); } 18% { transform: rotate(80deg); } 40%, 58% { transform: rotate(40deg); }
    62%, 70%, 78% { transform: rotate(165deg); } 66%, 74%, 82% { transform: rotate(140deg); } 92%, 100% { transform: rotate(30deg); }
  }
  .w-bowler { animation: w-bowler 4s ease-in-out infinite; }
  @keyframes w-bowler {
    0%, 4% { transform: translateX(0) rotate(0deg); }
    18% { transform: translateX(7px) rotate(10deg); }
    30%, 56% { transform: translateX(7px) rotate(6deg); }
    62%, 100% { transform: translateX(7px) rotate(0deg); }
  }
  .w-jump { animation: w-jump 4s linear infinite; }
  @keyframes w-jump {
    0%, 58% { transform: translateY(0); }
    62%, 70%, 78% { transform: translateY(-7px); animation-timing-function: ease-in; }
    66%, 74%, 82% { transform: translateY(0); animation-timing-function: ease-out; }
    100% { transform: translateY(0); }
  }
  .w-ball-hand { animation: w-ball-hand 4s steps(1, end) infinite; }
  @keyframes w-ball-hand { 0% { opacity: 1; } 18% { opacity: 0; } }
  .w-ball { animation: w-ball 4s infinite; }
  @keyframes w-ball {
    0%, 17.9% { transform: translateX(0) rotate(0deg); opacity: 0; }
    18% { transform: translateX(0) rotate(0deg); opacity: 1; animation-timing-function: linear; }
    54% { transform: translateX(80px) rotate(720deg); opacity: 1; }
    60% { transform: translateX(110px) rotate(860deg); opacity: 0; }
    100% { transform: translateX(110px) rotate(860deg); opacity: 0; }
  }
  .w-pin { animation: w-pin 4s infinite; }
  @keyframes w-pin {
    0% { transform: translate(0, 0) rotate(0deg); opacity: 0; }
    5%, 53% { transform: translate(0, 0) rotate(0deg); opacity: 1; animation-timing-function: ease-out; }
    66% { transform: translate(var(--dx), var(--dy)) rotate(var(--r)); opacity: 1; }
    74% { transform: translate(var(--dx), var(--dy)) rotate(var(--r)); opacity: 0; }
    90%, 100% { transform: translate(0, 0) rotate(0deg); opacity: 0; }
  }
  .w-burst { animation: w-burst 4s ease-out infinite; }
  @keyframes w-burst {
    0%, 53% { opacity: 0; transform: scale(0.2) rotate(0deg); }
    56% { opacity: 1; transform: scale(1.3) rotate(15deg); }
    64% { opacity: 0.9; transform: scale(1) rotate(25deg); }
    70%, 100% { opacity: 0; transform: scale(0.9) rotate(30deg); }
  }
  .w-spark { animation: w-spark 4s ease-out infinite both; }
  @keyframes w-spark {
    0%, 58% { opacity: 0; transform: scale(0.2); }
    62% { opacity: 1; transform: scale(1.3); }
    72% { opacity: 1; transform: scale(0.9); }
    80%, 100% { opacity: 0; transform: scale(0.6); }
  }
</style>
