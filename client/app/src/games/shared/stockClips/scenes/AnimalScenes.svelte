<script lang="ts">
  /**
   * Animal stock clips (see ../catalogue.ts). Same rules as EvilScenes:
   * 160×100, one loop length per scene, transform/opacity only, pivots on
   * translated groups.
   *
   *   goat      3 s — grazing on a rock, head up, SCREAMS, back to grazing
   *   cucumber  4 s — cat eats, a cucumber slides in behind, cat leaps sky-high
   *   panda     4.5 s — baby panda winds up a sneeze; mama panda jumps a mile
   */
  export let variant: string;
  export let fit: "cover" | "contain" = "cover";
  $: par = fit === "cover" ? "xMidYMid slice" : "xMidYMid meet";
</script>

{#if variant === "goat"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#8fd3ff" />
    <g fill="#ffffff" opacity="0.9">
      <ellipse cx="30" cy="18" rx="14" ry="5" /><ellipse cx="40" cy="15" rx="8" ry="5" />
      <ellipse cx="128" cy="24" rx="12" ry="4" /><ellipse cx="136" cy="21" rx="7" ry="4" />
    </g>
    <path d="M0 66 Q30 50 64 62 T160 56 V100 H0 Z" fill="#8bd47f" />
    <path d="M0 78 Q50 66 100 76 T160 74 V100 H0 Z" fill="#6cc46a" />
    <path d="M50 100 L56 80 Q66 70 84 72 Q100 72 108 82 L114 100 Z" fill="#9a8f86" class="o" />
    <path d="M62 86 Q70 82 76 86 M92 90 Q98 86 104 90" stroke="#7d736b" stroke-width="1.2" fill="none" />
    <path d="M100 74 l-1 -5 M102.5 74 l1 -6 M105 74 l2 -4" stroke="#3f9e3c" stroke-width="1.6" stroke-linecap="round" />

    <g transform="translate(80 75)">
      <g class="g-body">
        <path d="M-11 -6 V0 M-5 -6 V0 M6 -6 V0 M12 -6 V0" stroke="#5b4636" stroke-width="2.6" stroke-linecap="round" />
        <path d="M-17 -15 l-4 -4" stroke="#e7ddd0" stroke-width="2.6" stroke-linecap="round" />
        <ellipse cy="-12" rx="17" ry="9" fill="#f4f1ea" class="o" />
        <path d="M-8 -16 Q-4 -13 0 -16 M2 -9 Q6 -7 9 -10" stroke="#ded5c6" stroke-width="1.2" fill="none" />
        <g transform="translate(14 -16)">
          <g class="g-head" transform="rotate(42)">
            <g class="g-shake">
              <path d="M-3 3 L5 -8 L10 -4 L4 5 Z" fill="#f4f1ea" class="o" />
              <path d="M7 -13 Q4 -21 -1 -20 M10 -13 Q9 -22 4 -23" stroke="#8b6b4f" stroke-width="2" fill="none" stroke-linecap="round" />
              <ellipse cx="10" cy="-9" rx="7" ry="5" fill="#f4f1ea" class="o" transform="rotate(22 10 -9)" />
              <path d="M6 -11 L-0.5 -9.5 L5 -7.8 Z" fill="#e7ddd0" class="o" />
              <g transform="translate(10 -11)"><circle class="g-eye" r="1.3" fill="#2a1f45" /></g>
              <path d="M13 -5 L11.5 1 L15.5 -4 Z" fill="#d6cbb9" />
              <g transform="translate(15.2 -6)">
                <ellipse class="g-mouth" rx="2.3" ry="2.6" fill="#5a1022" transform="scale(1 0.2)" />
              </g>
            </g>
          </g>
        </g>
      </g>
    </g>
    <g transform="translate(115 49)">
      <g class="g-yell" opacity="0">
        <path d="M0 -6 Q4 0 0 6 M5 -10 Q11 0 5 10 M10 -14 Q18 0 10 14" stroke="#ffffff" stroke-width="2.2" fill="none" stroke-linecap="round" />
      </g>
    </g>
  </svg>

{:else if variant === "cucumber"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#ffe3c2" />
    <rect x="12" y="12" width="34" height="26" rx="2" fill="#fff6ea" class="o" />
    <path d="M18 32 L24 22 L30 28 L36 18 L42 32 Z" fill="#8bd47f" />
    <rect y="68" width="160" height="4" fill="#d9a774" />
    <rect y="72" width="160" height="28" fill="#e8b97f" />
    <path d="M0 84 H160" stroke="#d9a774" stroke-width="1" />

    <path d="M90 80 H108 L106 87 H92 Z" fill="#5b8cff" class="o" />
    <path d="M92 80 Q95 77 98 80 Q101 77 104 80 Q106 78 107 80" fill="#b45309" />

    <g transform="translate(46 87)">
      <g class="u-cuke">
        <rect x="-14" y="-3.6" width="28" height="7.2" rx="3.6" fill="#4caf50" class="o" />
        <path d="M-9 -1 h3 M-2 1.2 h3 M5 -1 h3" stroke="#2e7d32" stroke-width="1" stroke-linecap="round" />
      </g>
    </g>

    <g transform="translate(76 86)">
      <ellipse class="u-shadow" cy="0.5" rx="15" ry="2" fill="#c4935e" />
      <g class="u-jump">
        <path d="M-10 -6 V0 M-5 -6 V0 M6 -6 V0 M11 -6 V0" stroke="#8a8fa3" stroke-width="2.8" stroke-linecap="round" />
        <g transform="translate(-14 -12)">
          <g class="u-tail">
            <path d="M0 0 Q-8 -2 -9 -12" fill="none" stroke="#b8bccc" stroke-width="3.4" stroke-linecap="round" />
          </g>
        </g>
        <ellipse cy="-11" rx="15" ry="7.5" fill="#b8bccc" class="o" />
        <path d="M-6 -17 Q-4 -13 -6 -10 M0 -18 Q2 -14 0 -11 M6 -17 Q8 -13 6 -10" stroke="#7d8296" stroke-width="1.3" fill="none" />
        <path class="u-fur" d="M-13 -16 l-2 -4 l3 2 l1 -5 l2 4 l2 -5 l1 5 l3 -4 v5 l3 -3 l-1 4" fill="none" stroke="#7d8296" stroke-width="1.2" stroke-linejoin="round" opacity="0" />
        <g transform="translate(12 -14)">
          <g class="u-head" transform="rotate(32)">
            <path d="M1 -5 L2 -11 L6 -6 Z M7 -6 L10 -11 L11 -4 Z" fill="#b8bccc" class="o" />
            <ellipse cx="6" cy="-1" rx="6.5" ry="5.6" fill="#b8bccc" class="o" />
            <g transform="translate(7.5 -2.4)"><ellipse class="u-eye" rx="1.3" ry="1.5" fill="#1f2937" /></g>
            <path d="M11.4 0 l1.4 -0.6 v1.4 Z" fill="#e11d48" />
            <path d="M10 1.5 H15 M10 2.5 L14 4" stroke="#4b5563" stroke-width="0.5" />
          </g>
        </g>
      </g>
    </g>
    <g transform="translate(96 26)">
      <g class="u-bang" opacity="0">
        <rect x="-2.2" y="-15" width="4.4" height="11" rx="2.2" fill="#ef4444" class="o" />
        <circle cy="0" r="2.4" fill="#ef4444" class="o" />
      </g>
    </g>
  </svg>

{:else}
  <!-- panda -->
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#bfe8b5" />
    <g fill="#6fbf5a">
      <rect x="8" y="0" width="6" height="90" rx="2" /><rect x="26" y="0" width="5" height="90" rx="2" /><rect x="146" y="0" width="6" height="90" rx="2" />
    </g>
    <path d="M8 20 h6 M8 46 h6 M8 70 h6 M26 30 h5 M26 58 h5 M146 16 h6 M146 44 h6 M146 70 h6" stroke="#4e9a3f" stroke-width="1.5" />
    <path d="M14 22 q8 -2 12 -8 M31 34 q7 0 10 -6 M146 18 q-8 -2 -12 -8" stroke="#4e9a3f" stroke-width="2" fill="none" stroke-linecap="round" />
    <path d="M0 82 Q80 76 160 82 V100 H0 Z" fill="#8fcf7a" />

    <!-- Mama -->
    <g transform="translate(116 84)">
      <g class="p-mama">
        <ellipse cx="-12" cy="-3" rx="8" ry="5" fill="#1f2333" />
        <ellipse cx="12" cy="-3" rx="8" ry="5" fill="#1f2333" />
        <ellipse cy="-18" rx="19" ry="18" fill="#ffffff" class="o" />
        <path d="M-18 -26 Q0 -34 18 -26 L16 -20 Q0 -27 -16 -20 Z" fill="#1f2333" />
        <g transform="translate(-15 -25)">
          <g class="p-arm-l" transform="rotate(12)"><ellipse cy="8" rx="5" ry="9" fill="#1f2333" /></g>
        </g>
        <g transform="translate(15 -25)">
          <g class="p-arm-r" transform="rotate(-40)"><ellipse cy="8" rx="5" ry="9" fill="#1f2333" /></g>
        </g>
        <g transform="translate(0 -36)">
          <circle cx="-10" cy="-16" r="4.8" fill="#1f2333" />
          <circle cx="10" cy="-16" r="4.8" fill="#1f2333" />
          <circle cy="-7" r="13" fill="#ffffff" class="o" />
          <ellipse cx="-5" cy="-8" rx="3.4" ry="4.4" fill="#1f2333" transform="rotate(25 -5 -8)" />
          <ellipse cx="5" cy="-8" rx="3.4" ry="4.4" fill="#1f2333" transform="rotate(-25 5 -8)" />
          <g transform="translate(-4.6 -8.4)"><circle class="p-mama-eye" r="1.1" fill="#ffffff" /></g>
          <g transform="translate(4.6 -8.4)"><circle class="p-mama-eye" r="1.1" fill="#ffffff" /></g>
          <ellipse cy="-2.5" rx="2" ry="1.4" fill="#1f2333" />
          <g transform="translate(0 1)"><ellipse class="p-chew" rx="2.4" ry="1.8" fill="#7f1d1d" transform="scale(1 0.4)" /></g>
        </g>
      </g>
    </g>
    <g transform="translate(106 56)">
      <g class="p-bamboo">
        <rect x="-1.6" y="-14" width="3.2" height="26" rx="1" fill="#7cc95f" class="o" />
        <path d="M-1.6 -4 h3.2 M-1.6 6 h3.2" stroke="#4e9a3f" stroke-width="0.8" />
        <path d="M0 -14 l-5 -4 M0 -10 l5 -4" stroke="#5aa845" stroke-width="2" stroke-linecap="round" />
      </g>
    </g>

    <!-- Baby -->
    <g transform="translate(46 86)">
      <g class="p-baby">
        <ellipse cx="-6" cy="-2" rx="4.4" ry="3" fill="#1f2333" />
        <ellipse cx="6" cy="-2" rx="4.4" ry="3" fill="#1f2333" />
        <ellipse cy="-10" rx="10" ry="9.5" fill="#ffffff" class="o" />
        <ellipse cx="-8" cy="-11" rx="3" ry="5" fill="#1f2333" transform="rotate(20 -8 -11)" />
        <ellipse cx="8" cy="-11" rx="3" ry="5" fill="#1f2333" transform="rotate(-20 8 -11)" />
        <g transform="translate(0 -17)">
          <g class="p-baby-head">
            <circle cx="-6.5" cy="-11" r="3" fill="#1f2333" />
            <circle cx="6.5" cy="-11" r="3" fill="#1f2333" />
            <circle cy="-5" r="8.5" fill="#ffffff" class="o" />
            <ellipse cx="-3.2" cy="-5.6" rx="2.2" ry="2.8" fill="#1f2333" transform="rotate(25 -3.2 -5.6)" />
            <ellipse cx="3.8" cy="-5.6" rx="2.2" ry="2.8" fill="#1f2333" transform="rotate(-25 3.8 -5.6)" />
            <g transform="translate(-3 -6)"><ellipse class="p-squint" rx="0.8" ry="0.9" fill="#ffffff" /></g>
            <g transform="translate(3.6 -6)"><ellipse class="p-squint" rx="0.8" ry="0.9" fill="#ffffff" /></g>
            <ellipse cx="0.8" cy="-2" rx="1.5" ry="1" fill="#1f2333" />
          </g>
        </g>
      </g>
    </g>
    <g transform="translate(60 66)">
      <g class="p-puff" opacity="0">
        <circle cx="4" cy="0" r="4" fill="#ffffff" /><circle cx="9" cy="-3" r="3.4" fill="#ffffff" />
        <circle cx="10" cy="3" r="3" fill="#ffffff" /><circle cx="15" cy="0" r="2.4" fill="#ffffff" />
        <circle cx="19" cy="-4" r="1.1" fill="#bfe9ff" /><circle cx="20" cy="3" r="1" fill="#bfe9ff" /><circle cx="17" cy="6" r="0.8" fill="#bfe9ff" />
      </g>
    </g>
  </svg>
{/if}

<style>
  svg { display: block; width: 100%; height: 100%; }
  .o { stroke: #2a1f45; stroke-width: 1.2; stroke-linejoin: round; }

  /* ── Screaming goat (3 s) ── */
  .g-head { animation: g-head 3s ease-in-out infinite; }
  @keyframes g-head {
    0%, 16%, 30% { transform: rotate(42deg); }
    8%, 22% { transform: rotate(37deg); }
    36%, 80% { transform: rotate(-14deg); }
    88%, 100% { transform: rotate(42deg); }
  }
  .g-shake { animation: g-shake 3s linear infinite; }
  @keyframes g-shake {
    0%, 40% { transform: translate(0, 0); }
    42%, 46%, 50%, 54%, 58%, 62%, 66%, 70%, 74% { transform: translate(-0.9px, 0.3px); }
    44%, 48%, 52%, 56%, 60%, 64%, 68%, 72%, 76% { transform: translate(0.9px, -0.3px); }
    78%, 100% { transform: translate(0, 0); }
  }
  .g-mouth { animation: g-mouth 3s linear infinite; }
  @keyframes g-mouth {
    0%, 38% { transform: scale(1, 0.2); }
    42%, 50%, 58%, 66%, 74% { transform: scale(1.1, 1.15); }
    46%, 54%, 62%, 70% { transform: scale(1, 0.85); }
    80%, 100% { transform: scale(1, 0.2); }
  }
  .g-eye { animation: g-eye 3s ease-out infinite; }
  @keyframes g-eye {
    0%, 38% { transform: scale(1); } 42%, 78% { transform: scale(1.6); } 84%, 100% { transform: scale(1); }
  }
  .g-yell { animation: g-yell 3s ease-out infinite; }
  @keyframes g-yell {
    0%, 40% { opacity: 0; transform: scale(0.7); }
    44%, 56%, 68% { opacity: 1; transform: scale(1.1); }
    50%, 62%, 74% { opacity: 0.6; transform: scale(0.9); }
    80%, 100% { opacity: 0; transform: scale(0.7); }
  }
  .g-body { animation: g-body 3s linear infinite; }
  @keyframes g-body {
    0%, 41% { transform: translateY(0); }
    43%, 51%, 59%, 67%, 75% { transform: translateY(-0.6px); }
    47%, 55%, 63%, 71% { transform: translateY(0.4px); }
    79%, 100% { transform: translateY(0); }
  }

  /* ── Cucumber cat (4 s) ── */
  .u-cuke { animation: u-cuke 4s ease-out infinite; }
  @keyframes u-cuke {
    0%, 12% { transform: translateX(-70px); }
    30%, 100% { transform: translateX(0); }
  }
  .u-head { animation: u-head 4s ease-in-out infinite; }
  @keyframes u-head {
    0%, 12%, 24%, 36% { transform: rotate(32deg); }
    6%, 18%, 30%, 42% { transform: rotate(24deg); }
    48%, 76% { transform: rotate(-16deg); }
    84%, 100% { transform: rotate(-4deg); }
  }
  .u-jump { animation: u-jump 4s linear infinite; }
  @keyframes u-jump {
    0%, 46% { transform: translateY(0); animation-timing-function: ease-out; }
    56% { transform: translateY(-38px); }
    66% { transform: translateY(-40px); animation-timing-function: ease-in; }
    78% { transform: translateY(0); }
    82% { transform: translateY(-3px); }
    86%, 100% { transform: translateY(0); }
  }
  .u-shadow { animation: u-shadow 4s linear infinite; }
  @keyframes u-shadow {
    0%, 46% { transform: scaleX(1); opacity: 1; }
    56%, 66% { transform: scaleX(0.5); opacity: 0.5; }
    78%, 100% { transform: scaleX(1); opacity: 1; }
  }
  .u-fur { animation: u-fur 4s linear infinite; }
  @keyframes u-fur {
    0%, 46% { opacity: 0; } 48%, 82% { opacity: 1; } 88%, 100% { opacity: 0; }
  }
  .u-tail { animation: u-tail 4s ease-in-out infinite; }
  @keyframes u-tail {
    0%, 23% { transform: rotate(0deg) scale(1); }
    12%, 35% { transform: rotate(12deg) scale(1); }
    48%, 80% { transform: rotate(-40deg) scale(1.35); }
    90%, 100% { transform: rotate(0deg) scale(1); }
  }
  .u-eye { animation: u-eye 4s ease-out infinite; }
  @keyframes u-eye {
    0%, 46% { transform: scale(1, 0.5); } 48%, 92% { transform: scale(1.5, 1.6); } 100% { transform: scale(1, 0.5); }
  }
  .u-bang { animation: u-bang 4s ease-out infinite; }
  @keyframes u-bang {
    0%, 47% { opacity: 0; transform: translateY(6px) scale(0.3); }
    51% { opacity: 1; transform: translateY(0) scale(1.2); }
    55%, 66% { opacity: 1; transform: translateY(0) scale(1); }
    72%, 100% { opacity: 0; transform: translateY(0) scale(1); }
  }

  /* ── Sneezing panda (4.5 s) ── */
  .p-baby-head { animation: p-baby-head 4.5s ease-in-out infinite; }
  @keyframes p-baby-head {
    0%, 6% { transform: rotate(0deg) scale(1); }
    22% { transform: rotate(-6deg) scale(1.04); }
    34% { transform: rotate(-12deg) scale(1.08); }
    40% { transform: rotate(-17deg) scale(1.13); }
    43% { transform: rotate(15deg) scale(0.94); }
    50% { transform: rotate(5deg) scale(1); }
    60%, 100% { transform: rotate(0deg) scale(1); }
  }
  .p-squint { animation: p-squint 4.5s ease-in-out infinite; }
  @keyframes p-squint {
    0%, 26% { transform: scale(1, 1); }
    32%, 43% { transform: scale(1, 0.15); }
    47%, 58% { transform: scale(1.4, 1.5); }
    66%, 100% { transform: scale(1, 1); }
  }
  .p-baby { animation: p-baby 4.5s linear infinite; }
  @keyframes p-baby {
    0%, 42% { transform: translate(0, 0); }
    44% { transform: translate(2.5px, 1px); }
    48% { transform: translate(-1px, 0); }
    52%, 100% { transform: translate(0, 0); }
  }
  .p-puff { animation: p-puff 4.5s ease-out infinite; }
  @keyframes p-puff {
    0%, 42% { opacity: 0; transform: scale(0); }
    44% { opacity: 1; transform: scale(0.6); }
    52% { opacity: 0.95; transform: scale(1.2); }
    64% { opacity: 0; transform: scale(1.5); }
    100% { opacity: 0; transform: scale(0); }
  }
  .p-mama { animation: p-mama 4.5s linear infinite; }
  @keyframes p-mama {
    0%, 44% { transform: translateY(0); animation-timing-function: ease-out; }
    50% { transform: translateY(-18px); }
    56% { transform: translateY(-20px); animation-timing-function: ease-in; }
    62% { transform: translateY(0); }
    66% { transform: translateY(-3px); }
    70%, 100% { transform: translateY(0); }
  }
  .p-arm-l { animation: p-arm-l 4.5s ease-in-out infinite; }
  @keyframes p-arm-l {
    0%, 44% { transform: rotate(12deg); } 48%, 62% { transform: rotate(150deg); } 70%, 100% { transform: rotate(12deg); }
  }
  .p-arm-r { animation: p-arm-r 4.5s ease-in-out infinite; }
  @keyframes p-arm-r {
    0%, 44% { transform: rotate(-40deg); } 48%, 62% { transform: rotate(-150deg); } 70%, 100% { transform: rotate(-40deg); }
  }
  .p-mama-eye { animation: p-mama-eye 4.5s ease-out infinite; }
  @keyframes p-mama-eye {
    0%, 44% { transform: scale(1); } 47%, 70% { transform: scale(2.1); } 80%, 100% { transform: scale(1); }
  }
  .p-chew { animation: p-chew 4.5s linear infinite; }
  @keyframes p-chew {
    0%, 8%, 16%, 24%, 32%, 40% { transform: scale(1, 0.4); }
    4%, 12%, 20%, 28%, 36% { transform: scale(1, 0.9); }
    46%, 66% { transform: scale(1.3, 1.5); }
    72%, 80%, 88%, 96% { transform: scale(1, 0.4); }
    76%, 84%, 92%, 100% { transform: scale(1, 0.9); }
  }
  .p-bamboo { animation: p-bamboo 4.5s linear infinite; }
  @keyframes p-bamboo {
    0% { opacity: 0; transform: translate(0, 0) rotate(0deg); }
    4%, 16%, 32% { opacity: 1; transform: translate(0, 0) rotate(0deg); }
    8%, 24%, 40% { opacity: 1; transform: translate(0, 1px) rotate(-3deg); }
    44% { opacity: 1; transform: translate(0, 0) rotate(0deg); animation-timing-function: ease-out; }
    52% { opacity: 1; transform: translate(-22px, -36px) rotate(-160deg); animation-timing-function: ease-in; }
    62% { opacity: 1; transform: translate(-30px, 26px) rotate(-270deg); }
    92% { opacity: 1; transform: translate(-30px, 26px) rotate(-270deg); }
    100% { opacity: 0; transform: translate(-30px, 26px) rotate(-270deg); }
  }
</style>
