<script lang="ts">
  /**
   * Evil-laugh stock clips (see ../catalogue.ts). 160×100 scenes; every part
   * of a scene loops on the same beat. Moving parts sit in a translated <g>
   * so their own (0,0) is the pivot; the transform attribute on an animated
   * element is its still pose (reduced motion).
   *
   *   villain    4 s — schemes, lightning, throws his head back and cackles
   *   scientist  4 s — pulls the lever, sparks fly, "IT'S ALIVE", a hand rises
   *   cat        4.5 s — stares you down, pushes the glass off, smash
   */
  export let variant: string;
  export let fit: "cover" | "contain" = "cover";
  $: par = fit === "cover" ? "xMidYMid slice" : "xMidYMid meet";

  const SHARDS = [
    { d: "M0 0 L3 -1 L1 3 Z", dx: -12, dy: -9, r: -140 },
    { d: "M0 0 L2.5 -2 L3 2 Z", dx: -4, dy: -14, r: 200 },
    { d: "M0 0 L3 0 L1.5 -3 Z", dx: 6, dy: -12, r: 160 },
    { d: "M0 0 L2 -3 L3.5 1 Z", dx: 13, dy: -6, r: -220 },
    { d: "M0 0 L3 1 L0.5 2.5 Z", dx: 17, dy: -1, r: 120 },
  ];
</script>

{#if variant === "villain"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#24164a" />
    <circle cx="130" cy="19" r="9" fill="#fff3c4" />
    <circle cx="134" cy="16" r="8" fill="#24164a" />
    <g fill="#ffffff" opacity="0.7">
      <circle cx="20" cy="14" r="0.9" /><circle cx="44" cy="8" r="0.7" /><circle cx="70" cy="18" r="0.8" /><circle cx="150" cy="40" r="0.7" />
    </g>
    <path class="v-bolt" d="M94 0 L86 17 L93 17 L84 38 L100 13 L92 13 L100 0 Z" fill="#ffe066" opacity="0" />
    <g fill="#120a28">
      <path d="M100 84 V50 h3 v-4 h3 v4 h3 v-4 h3 v4 h3 V84 Z" />
      <path d="M115 84 V34 l7.5 -13 l7.5 13 V84 Z" />
      <path d="M130 84 V54 h3 v-4 h3 v4 h3 v-4 h3 v4 h3 V84 Z" />
    </g>
    <g fill="#ffd84d">
      <rect x="121" y="40" width="3" height="5" rx="1" /><rect x="106" y="60" width="3" height="4" rx="1" /><rect x="136" y="64" width="3" height="4" rx="1" />
    </g>
    <path d="M0 86 Q40 80 80 84 T160 84 V100 H0 Z" fill="#160d30" />

    <g transform="translate(56 86)">
      <path d="M-15 -40 Q-27 -14 -25 0 L25 0 Q27 -14 15 -40 Z" fill="#b3123b" class="o" />
      <path d="M-6 -14 V-1 M6 -14 V-1" stroke="#1d1d2b" stroke-width="5" stroke-linecap="round" />
      <path d="M-11 -40 Q-13 -24 -9 -12 H9 Q13 -24 11 -40 Z" fill="#2a2a40" class="o" />
      <path d="M-13 -41 L-18 -56 L-6 -44 Z M13 -41 L18 -56 L6 -44 Z" fill="#b3123b" class="o" />
      <g transform="translate(-10 -38)">
        <g class="v-arm-l" transform="rotate(-32)">
          <path d="M0 0 V15" stroke="#2a2a40" stroke-width="5" stroke-linecap="round" />
          <circle cy="17" r="3" fill="#cfe9bf" class="o" />
        </g>
      </g>
      <g transform="translate(10 -38)">
        <g class="v-arm-r" transform="rotate(32)">
          <path d="M0 0 V15" stroke="#2a2a40" stroke-width="5" stroke-linecap="round" />
          <circle cy="17" r="3" fill="#cfe9bf" class="o" />
        </g>
      </g>
      <g transform="translate(0 -42)">
        <g class="v-head">
          <g class="v-bob">
            <ellipse cy="-10" rx="9" ry="10.5" fill="#cfe9bf" class="o" />
            <path d="M-9 -12 Q-9 -22.5 0 -22.5 Q9 -22.5 9 -12 Q5 -17 0 -10.5 Q-5 -17 -9 -12 Z" fill="#1d1d2b" />
            <path d="M-7 -13.5 L-2 -11 M7 -13.5 L2 -11" stroke="#1d1d2b" stroke-width="1.6" stroke-linecap="round" />
            <circle cx="-4" cy="-8.8" r="1.3" fill="#1d1d2b" />
            <circle cx="4" cy="-8.8" r="1.3" fill="#1d1d2b" />
            <g transform="translate(0 -2.4)">
              <ellipse class="v-mouth" rx="3.8" ry="2.8" fill="#5a1022" transform="scale(1 0.25)" />
            </g>
            <path d="M0 -5.6 Q-4 -7.2 -7 -5.2 Q-9.2 -3.2 -7 -2 M0 -5.6 Q4 -7.2 7 -5.2 Q9.2 -3.2 7 -2" stroke="#1d1d2b" stroke-width="1.6" fill="none" stroke-linecap="round" />
          </g>
        </g>
      </g>
    </g>
    <rect class="v-flash" width="160" height="100" fill="#ffffff" opacity="0" />
  </svg>

{:else if variant === "scientist"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#1d4a4f" />
    <path d="M0 20 H160 M0 40 H160 M0 60 H160 M34 0 V20 M96 0 V20 M62 20 V40 M128 20 V40 M30 40 V60 M104 40 V60" stroke="#174046" stroke-width="1.5" />
    <rect y="80" width="160" height="20" fill="#12302f" />

    {#each [14, 146] as x}
      <circle class="s-glow" cx={x} cy="22" r="10" fill="#7dd3fc" opacity="0" />
      <rect x={x - 6} y="66" width="12" height="14" rx="2" fill="#4b5563" class="o" />
      <rect x={x - 3} y="26" width="6" height="40" fill="#b45309" class="o" />
      <path d="M{x - 3} 33 h6 M{x - 3} 40 h6 M{x - 3} 47 h6 M{x - 3} 54 h6 M{x - 3} 61 h6" stroke="#7c2d12" stroke-width="1" />
      <circle cx={x} cy="22" r="5" fill="#cbd5e1" class="o" />
    {/each}
    <path class="s-spark a" d="M19 22 L33 15 L45 27 L60 13 L74 25 L88 12 L102 26 L116 14 L128 25 L141 22" fill="none" stroke="#a5f3fc" stroke-width="2" stroke-linejoin="round" opacity="0" />
    <path class="s-spark b" d="M19 22 L31 28 L47 14 L58 26 L76 13 L90 27 L100 15 L118 27 L130 16 L141 22" fill="none" stroke="#ffffff" stroke-width="1.6" stroke-linejoin="round" opacity="0" />

    <!-- The slab: the monster's hand rises from under the sheet. -->
    <g transform="translate(128 60)">
      <g class="s-hand" transform="translate(0 16)">
        <path d="M-3.5 0 V-13 M0 0 V-15 M3.5 0 V-13 M6.5 -1 V-8" stroke="#65a30d" stroke-width="2.6" stroke-linecap="round" />
        <rect x="-5.5" y="-4" width="13" height="10" rx="2.5" fill="#84cc16" />
      </g>
    </g>
    <path d="M104 64 Q110 53 120 56 Q130 51 140 56 Q147 58 149 64 Z" fill="#e5e7eb" class="o" />
    <rect x="102" y="64" width="48" height="6" rx="1.5" fill="#6b7280" class="o" />
    <path d="M107 70 V80 M145 70 V80" stroke="#4b5563" stroke-width="3" />

    <rect x="38" y="66" width="16" height="14" rx="2" fill="#374151" class="o" />
    <g transform="translate(46 68)">
      <g class="s-lever" transform="rotate(-35)">
        <path d="M0 0 V-18" stroke="#9ca3af" stroke-width="3" stroke-linecap="round" />
        <circle cy="-19" r="3.2" fill="#ef4444" class="o" />
      </g>
    </g>

    <g transform="translate(80 82)">
      <path d="M-5 -14 V-1 M5 -14 V-1" stroke="#374151" stroke-width="4.5" stroke-linecap="round" />
      <path d="M-12 -40 Q-15 -20 -14 -10 H14 Q15 -20 12 -40 Z" fill="#f8fafc" class="o" />
      <path d="M0 -40 V-12 M-4 -40 L0 -32 L4 -40" stroke="#94a3b8" stroke-width="1" fill="none" />
      <g transform="translate(-11 -37)">
        <g class="s-arm-l" transform="rotate(20)">
          <path d="M0 0 V14" stroke="#f8fafc" stroke-width="5" stroke-linecap="round" />
          <circle cy="16" r="2.8" fill="#ffd2a8" class="o" />
        </g>
      </g>
      <g transform="translate(11 -37)">
        <g class="s-arm-r" transform="rotate(-20)">
          <path d="M0 0 V14" stroke="#f8fafc" stroke-width="5" stroke-linecap="round" />
          <circle cy="16" r="2.8" fill="#ffd2a8" class="o" />
        </g>
      </g>
      <g transform="translate(0 -40)">
        <g class="s-head">
          <g transform="translate(0 -10)">
            <g class="s-hair">
              {#each [[-9, -2, 5], [9, -2, 5], [-6, -8, 5], [6, -8, 5], [0, -10, 5], [-11, 4, 4], [11, 4, 4]] as [cx, cy, r]}
                <circle {cx} {cy} {r} fill="#f1f5f9" class="o" />
              {/each}
            </g>
          </g>
          <ellipse cy="-10" rx="8.5" ry="9.5" fill="#ffd2a8" class="o" />
          <circle cx="-3.6" cy="-11" r="3.2" fill="#a5f3fc" class="o" />
          <circle cx="3.6" cy="-11" r="3.2" fill="#a5f3fc" class="o" />
          <circle cx="-3.6" cy="-11" r="1" fill="#1f2937" />
          <circle cx="3.6" cy="-11" r="1" fill="#1f2937" />
          <g transform="translate(0 -3.6)">
            <ellipse class="s-mouth" rx="3" ry="2.6" fill="#7f1d1d" transform="scale(1 0.3)" />
          </g>
        </g>
      </g>
    </g>
  </svg>

{:else}
  <!-- cat -->
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#f6d9a8" />
    <path d="M0 30 H160 M0 45 H160 M18 30 V45 M48 30 V45 M78 30 V45 M108 30 V45 M138 30 V45" stroke="#e9c48a" stroke-width="1" />
    <rect x="118" y="10" width="30" height="22" rx="2" fill="#bfe9ff" class="o" />
    <path d="M133 10 V32 M118 21 H148" stroke="#2a1f45" stroke-width="1" />
    <rect y="92" width="160" height="8" fill="#d29b62" />
    <g transform="translate(114 93)"><ellipse class="c-puddle" rx="12" ry="1.8" fill="#7cc8ff" opacity="0" /></g>

    <rect x="0" y="65" width="100" height="35" fill="#a0673a" />
    <path d="M8 74 H44 M54 74 H92" stroke="#7b4a2a" stroke-width="1.4" />
    <circle cx="26" cy="80" r="1.4" fill="#7b4a2a" /><circle cx="73" cy="80" r="1.4" fill="#7b4a2a" />
    <rect x="-2" y="60" width="102" height="5" rx="1" fill="#7b4a2a" class="o" />

    <g transform="translate(86 60)">
      <g class="c-slide">
        <g transform="translate(5 0)">
          <g class="c-fall">
            <g transform="translate(-5 0)">
              <path d="M-5 0 L-6 -15 H6 L5 0 Z" fill="#e6f6ff" stroke="#5b8cff" stroke-width="1" />
              <path d="M-5.5 -7 H5.5 L5 0 H-5 Z" fill="#7cc8ff" opacity="0.75" />
            </g>
          </g>
        </g>
      </g>
    </g>
    <g transform="translate(110 91)">
      {#each SHARDS as s}
        <path class="c-shard" d={s.d} fill="#dff4ff" stroke="#5b8cff" stroke-width="0.6" opacity="0" style="--dx:{s.dx}px;--dy:{s.dy}px;--r:{s.r}deg" />
      {/each}
    </g>

    <g transform="translate(54 60)">
      <g transform="translate(-10 -4)">
        <g class="c-tail">
          <path d="M0 0 Q-14 -2 -14 -14 Q-14 -22 -8 -24" fill="none" stroke="#e07b1f" stroke-width="4" stroke-linecap="round" />
        </g>
      </g>
      <path d="M-12 0 Q-15 -18 -6 -24 Q0 -26 6 -24 Q15 -18 12 0 Z" fill="#ff9f43" class="o" />
      <path d="M-10 -12 Q-6 -10 -4 -13 M10 -12 Q6 -10 4 -13 M-11 -6 Q-7 -4 -5 -7" stroke="#e07b1f" stroke-width="1.5" fill="none" />
      <ellipse cx="-4" cy="-1" rx="3" ry="2" fill="#ffb76b" class="o" />
      <g transform="translate(7 -14)">
        <g class="c-paw">
          <path d="M0 0 Q4 8 4 13" stroke="#ff9f43" stroke-width="4.5" fill="none" stroke-linecap="round" />
          <ellipse cx="4.5" cy="13.5" rx="3" ry="2" fill="#ffb76b" class="o" />
        </g>
      </g>
      <g transform="translate(0 -24)">
        <g class="c-head">
          <path d="M-8 -6 L-7 -15 L-2 -10 Z M8 -6 L7 -15 L2 -10 Z" fill="#ff9f43" class="o" />
          <path d="M-6.5 -8 L-6.2 -12.5 L-3.6 -9.6 Z M6.5 -8 L6.2 -12.5 L3.6 -9.6 Z" fill="#ffb3c1" />
          <ellipse cy="-6" rx="9" ry="8" fill="#ff9f43" class="o" />
          <ellipse cx="-3.5" cy="-7" rx="2.4" ry="2.6" fill="#d9f99d" />
          <ellipse cx="3.5" cy="-7" rx="2.4" ry="2.6" fill="#d9f99d" />
          <ellipse cx="-3.5" cy="-7" rx="0.9" ry="2" fill="#1f2937" />
          <ellipse cx="3.5" cy="-7" rx="0.9" ry="2" fill="#1f2937" />
          <g transform="translate(0 -9.8)">
            <rect class="c-lid" x="-6.4" y="0" width="12.8" height="5.4" fill="#ff9f43" transform="scale(1 0)" />
          </g>
          <path d="M-6 -9.6 L-1.4 -8.6 M6 -9.6 L1.4 -8.6" stroke="#7c2d12" stroke-width="0.9" stroke-linecap="round" />
          <path d="M-1 -3.6 H1 L0 -2.6 Z" fill="#e11d48" />
          <path d="M0 -2.6 Q-1.5 -1 -3 -1.8 M0 -2.6 Q1.5 -1 3 -1.8" stroke="#7c2d12" stroke-width="0.8" fill="none" />
          <path d="M-4 -3 H-11 M-4 -2 L-10 0 M4 -3 H11 M4 -2 L10 0" stroke="#7c2d12" stroke-width="0.5" />
        </g>
      </g>
    </g>
  </svg>
{/if}

<style>
  svg { display: block; width: 100%; height: 100%; }
  .o { stroke: #2a1f45; stroke-width: 1.2; stroke-linejoin: round; }

  /* ── Villain (4 s) ── */
  .v-flash { animation: v-flash 4s linear infinite; }
  .v-bolt { animation: v-bolt 4s linear infinite; }
  @keyframes v-flash {
    0%, 27% { opacity: 0; } 29% { opacity: 0.55; } 31% { opacity: 0; }
    34% { opacity: 0.35; } 37%, 100% { opacity: 0; }
  }
  @keyframes v-bolt {
    0%, 27% { opacity: 0; } 28%, 32% { opacity: 1; } 33% { opacity: 0; }
    34%, 37% { opacity: 1; } 39%, 100% { opacity: 0; }
  }
  .v-head { animation: v-head 4s ease-in-out infinite; }
  @keyframes v-head {
    0%, 26% { transform: rotate(0deg); }
    32%, 76% { transform: rotate(-15deg); }
    84%, 100% { transform: rotate(0deg); }
  }
  .v-bob { animation: v-bob 4s linear infinite; }
  @keyframes v-bob {
    0%, 28% { transform: translateY(0); }
    32%, 40%, 48%, 56%, 64%, 72% { transform: translateY(-1.6px); }
    36%, 44%, 52%, 60%, 68%, 76% { transform: translateY(0.6px); }
    82%, 100% { transform: translateY(0); }
  }
  .v-mouth { animation: v-mouth 4s linear infinite; }
  @keyframes v-mouth {
    0%, 28% { transform: scale(1, 0.25); }
    32%, 40%, 48%, 56%, 64%, 72% { transform: scale(1, 1.05); }
    36%, 44%, 52%, 60%, 68%, 76% { transform: scale(1, 0.45); }
    82%, 100% { transform: scale(1, 0.25); }
  }
  .v-arm-l { animation: v-arm-l 4s ease-in-out infinite; }
  .v-arm-r { animation: v-arm-r 4s ease-in-out infinite; }
  @keyframes v-arm-l {
    0%, 8%, 16%, 24% { transform: rotate(-32deg); }
    4%, 12%, 20% { transform: rotate(-22deg); }
    32%, 76% { transform: rotate(150deg); }
    86%, 100% { transform: rotate(-32deg); }
  }
  @keyframes v-arm-r {
    0%, 8%, 16%, 24% { transform: rotate(32deg); }
    4%, 12%, 20% { transform: rotate(22deg); }
    32%, 76% { transform: rotate(-150deg); }
    86%, 100% { transform: rotate(32deg); }
  }

  /* ── Mad scientist (4 s) ── */
  .s-lever { animation: s-lever 4s ease-in-out infinite; }
  @keyframes s-lever {
    0%, 18% { transform: rotate(-35deg); }
    26%, 88% { transform: rotate(35deg); }
    96%, 100% { transform: rotate(-35deg); }
  }
  .s-arm-l { animation: s-arm-l 4s ease-in-out infinite; }
  @keyframes s-arm-l {
    0%, 12% { transform: rotate(20deg); }
    19%, 26% { transform: rotate(62deg); }
    33%, 78% { transform: rotate(155deg); }
    88%, 100% { transform: rotate(20deg); }
  }
  .s-arm-r { animation: s-arm-r 4s ease-in-out infinite; }
  @keyframes s-arm-r {
    0%, 26% { transform: rotate(-20deg); }
    33%, 78% { transform: rotate(-155deg); }
    88%, 100% { transform: rotate(-20deg); }
  }
  .s-spark { animation: s-spark 4s steps(1, end) infinite; }
  .s-spark.b { animation-name: s-spark-b; }
  @keyframes s-spark {
    0% { opacity: 0; } 27% { opacity: 1; } 31% { opacity: 0.2; } 35% { opacity: 1; } 40% { opacity: 0; }
    44% { opacity: 1; } 50% { opacity: 0.3; } 55% { opacity: 1; } 62% { opacity: 0; } 66% { opacity: 1; }
    72% { opacity: 0.2; } 76% { opacity: 1; } 80%, 100% { opacity: 0; }
  }
  @keyframes s-spark-b {
    0% { opacity: 0; } 29% { opacity: 1; } 33% { opacity: 0; } 38% { opacity: 1; } 47% { opacity: 0; }
    52% { opacity: 1; } 59% { opacity: 0; } 64% { opacity: 1; } 70% { opacity: 0; } 74% { opacity: 1; }
    79%, 100% { opacity: 0; }
  }
  .s-glow { animation: s-glow 4s ease-in-out infinite; }
  @keyframes s-glow {
    0%, 26% { opacity: 0; } 30%, 78% { opacity: 0.55; } 84%, 100% { opacity: 0; }
  }
  .s-hair { animation: s-hair 4s ease-in-out infinite; }
  @keyframes s-hair {
    0%, 27% { transform: scale(1); }
    32%, 44%, 56%, 68% { transform: scale(1.28); }
    38%, 50%, 62%, 74% { transform: scale(1.16); }
    84%, 100% { transform: scale(1); }
  }
  .s-mouth { animation: s-mouth 4s linear infinite; }
  @keyframes s-mouth {
    0%, 28% { transform: scale(1, 0.3); }
    34%, 46%, 58%, 70% { transform: scale(1, 1.1); }
    40%, 52%, 64%, 76% { transform: scale(1, 0.7); }
    84%, 100% { transform: scale(1, 0.3); }
  }
  .s-head { animation: s-head 4s ease-in-out infinite; }
  @keyframes s-head {
    0%, 30% { transform: rotate(0deg); }
    36%, 48%, 60%, 72% { transform: rotate(-5deg); }
    42%, 54%, 66% { transform: rotate(4deg); }
    80%, 100% { transform: rotate(0deg); }
  }
  .s-hand { animation: s-hand 4s ease-in-out infinite; }
  @keyframes s-hand {
    0%, 42% { transform: translateY(16px) rotate(0deg); }
    52% { transform: translateY(0) rotate(0deg); }
    58%, 70% { transform: translateY(0) rotate(-10deg); }
    64%, 76% { transform: translateY(0) rotate(8deg); }
    82% { transform: translateY(0) rotate(0deg); }
    92%, 100% { transform: translateY(16px) rotate(0deg); }
  }

  /* ── Evil cat (4.5 s) ── */
  .c-tail { animation: c-tail 4.5s ease-in-out infinite; }
  @keyframes c-tail {
    0%, 50%, 100% { transform: rotate(-10deg); }
    25%, 75% { transform: rotate(12deg); }
    62%, 88% { transform: rotate(18deg); }
  }
  .c-lid { animation: c-lid 4.5s ease-in-out infinite; }
  @keyframes c-lid {
    0%, 14% { transform: scale(1, 0); }
    24%, 60% { transform: scale(1, 0.55); }
    68%, 74% { transform: scale(1, 0.5); }
    80%, 92% { transform: scale(1, 0.85); }
    100% { transform: scale(1, 0); }
  }
  .c-head { animation: c-head 4.5s ease-in-out infinite; }
  @keyframes c-head {
    0%, 30% { transform: rotate(0deg); }
    36%, 50% { transform: rotate(9deg); }
    56%, 62% { transform: rotate(15deg); }
    70%, 100% { transform: rotate(-4deg); }
  }
  .c-paw { animation: c-paw 4.5s ease-in-out infinite; }
  @keyframes c-paw {
    0%, 30% { transform: translateX(0) rotate(0deg); }
    38% { transform: translateX(0) rotate(-62deg); }
    48%, 52% { transform: translateX(8px) rotate(-62deg); }
    62%, 100% { transform: translateX(0) rotate(0deg); }
  }
  .c-slide { animation: c-slide 4.5s ease-in infinite; }
  @keyframes c-slide {
    0%, 38% { transform: translateX(0); }
    50%, 100% { transform: translateX(14px); }
  }
  .c-fall { animation: c-fall 4.5s linear infinite; }
  @keyframes c-fall {
    0% { transform: none; opacity: 0; }
    5%, 50% { transform: none; opacity: 1; }
    56% { transform: rotate(55deg); opacity: 1; }
    62% { transform: translateY(29px) rotate(95deg); opacity: 1; }
    63%, 100% { transform: translateY(29px) rotate(95deg); opacity: 0; }
  }
  .c-shard { animation: c-shard 4.5s ease-out infinite; }
  @keyframes c-shard {
    0%, 62% { transform: translate(0, 0) rotate(0deg); opacity: 0; }
    63% { transform: translate(0, 0) rotate(0deg); opacity: 1; }
    76% { transform: translate(var(--dx), var(--dy)) rotate(var(--r)); opacity: 1; }
    82% { transform: translate(var(--dx), 0) rotate(var(--r)); opacity: 1; }
    94%, 100% { transform: translate(var(--dx), 0) rotate(var(--r)); opacity: 0; }
  }
  .c-puddle { animation: c-puddle 4.5s ease-out infinite; }
  @keyframes c-puddle {
    0%, 62% { opacity: 0; transform: scaleX(0.3); }
    70%, 90% { opacity: 0.8; transform: scaleX(1); }
    100% { opacity: 0; transform: scaleX(1); }
  }
</style>
