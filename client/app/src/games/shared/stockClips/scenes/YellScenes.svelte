<script lang="ts">
  /**
   * Yell / scream stock clips (see ../catalogue.ts). Same rules as EvilScenes.
   *
   *   ghost   4 s — reading by lamplight, a ghost bursts out of the book
   *   toe     4 s — walks in, stubs a toe on the coffee table, hops in agony
   *   spider  4 s — coffee break, a spider drops in front of their face
   */
  export let variant: string;
  export let fit: "cover" | "contain" = "cover";
  $: par = fit === "cover" ? "xMidYMid slice" : "xMidYMid meet";

  const STAR = "M0 -7 L2 -2 L7 -2 L3 1.5 L4.5 7 L0 3.5 L-4.5 7 L-3 1.5 L-7 -2 L-2 -2 Z";
</script>

{#if variant === "ghost"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#2a1d3f" />
    {#each [0, 1, 2, 3, 4, 5, 6, 7] as i}
      <rect x={i * 20 + 6} y="0" width="8" height="86" fill="#33244d" />
    {/each}
    <rect y="86" width="160" height="14" fill="#1d1430" />
    <path d="M14 34 L0 86 H48 L30 34 Z" fill="#ffe9a8" opacity="0.14" />
    <path d="M22 34 V86 M14 86 H30" stroke="#8b7355" stroke-width="2" />
    <path d="M12 34 L16 22 H28 L32 34 Z" fill="#ffc94a" class="o" />

    <rect x="72" y="40" width="44" height="36" rx="9" fill="#b91c1c" class="o" />
    <path d="M78 78 V86 M110 78 V86" stroke="#4a1d1d" stroke-width="3" />

    <g transform="translate(94 66)">
      <g class="h-person">
        <rect x="-11" y="-2" width="9" height="12" rx="3" fill="#1e3a8a" class="o" />
        <rect x="2" y="-2" width="9" height="12" rx="3" fill="#1e3a8a" class="o" />
        <path d="M-9 0 Q-11 -16 -6 -20 H6 Q11 -16 9 0 Z" fill="#5ad1ff" class="o" />
        <g transform="translate(0 -20)">
          <g transform="translate(0 -15)">
            <g class="h-hair">
              <path d="M-7 0 L-6 -5 L-3 -2 L-1 -7 L1 -2 L4 -6 L5 -1 L7 -3 L7 0 Z" fill="#7c3f12" />
            </g>
          </g>
          <circle cy="-8" r="7.5" fill="#ffd2a8" class="o" />
          <g transform="translate(-3 -9)"><g class="h-eyes"><circle r="1.8" fill="#ffffff" /><circle class="h-pupil" r="0.9" fill="#1f2937" /></g></g>
          <g transform="translate(3 -9)"><g class="h-eyes"><circle r="1.8" fill="#ffffff" /><circle class="h-pupil" r="0.9" fill="#1f2937" /></g></g>
          <g transform="translate(0 -3.5)"><ellipse class="h-mouth" rx="2" ry="1.8" fill="#7f1d1d" transform="scale(1 0.25)" /></g>
        </g>
        <circle cx="-10" cy="-6" r="2.2" fill="#ffd2a8" class="o" />
        <circle cx="10" cy="-6" r="2.2" fill="#ffd2a8" class="o" />
      </g>
    </g>
    <rect x="66" y="56" width="12" height="24" rx="5" fill="#991b1b" class="o" />
    <rect x="110" y="56" width="12" height="24" rx="5" fill="#991b1b" class="o" />

    <g transform="translate(94 60)">
      <g class="h-book">
        <path d="M-10 -6 L0 -4 L10 -6 V4 L0 6 L-10 4 Z" fill="#fff6ea" class="o" />
        <path d="M0 -4 V6 M-7 -2.5 H-2 M-7 0 H-2 M2 -2.5 H7 M2 0 H7" stroke="#2a1f45" stroke-width="0.6" />
      </g>
    </g>
    <g transform="translate(94 56)">
      <g class="h-ghost" opacity="0">
        <path d="M-11 0 V-14 Q-11 -27 0 -27 Q11 -27 11 -14 V0 L7 -3.5 L3.5 0 L0 -3.5 L-3.5 0 L-7 -3.5 Z" fill="#f8fafc" class="o" />
        <ellipse cx="-4" cy="-16" rx="2" ry="3" fill="#1f2937" />
        <ellipse cx="4" cy="-16" rx="2" ry="3" fill="#1f2937" />
        <ellipse cy="-8" rx="3" ry="3.6" fill="#1f2937" />
        <path d="M-11 -10 L-17 -16 M11 -10 L17 -16" stroke="#2a1f45" stroke-width="1.2" stroke-linecap="round" />
      </g>
    </g>
  </svg>

{:else if variant === "toe"}
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#f3e2c7" />
    <rect x="22" y="14" width="26" height="20" rx="1" fill="#5ad1ff" class="o" />
    <path d="M24 32 L32 22 L38 28 L42 24 L46 32 Z" fill="#5ee07e" />
    <rect x="118" y="20" width="22" height="26" rx="1" fill="#ffc94a" class="o" />
    <circle cx="129" cy="31" r="5" fill="#ff7ad9" />
    <rect y="80" width="160" height="20" fill="#c89566" />
    <ellipse cx="96" cy="90" rx="48" ry="5" fill="#b07a4c" />

    <rect x="101" y="69" width="4" height="13" fill="#6b4423" />
    <rect x="131" y="69" width="4" height="13" fill="#6b4423" />
    <rect x="98" y="64" width="40" height="5" rx="1.5" fill="#8b5a2b" class="o" />
    <path d="M122 64 V58 H129 V64" fill="#ffffff" class="o" />

    <g transform="translate(102 77)">
      <g class="t-star" opacity="0"><path d={STAR} fill="#ffd84d" class="o" /></g>
    </g>

    <g transform="translate(88 82)">
      <g class="t-walk">
        <g class="t-hop">
          <g transform="translate(-2 -18)">
            <g class="t-leg-l">
              <path d="M0 0 V16" stroke="#1e3a8a" stroke-width="4.2" stroke-linecap="round" />
              <ellipse cx="2" cy="17.4" rx="3.6" ry="1.7" fill="#111827" />
            </g>
          </g>
          <g transform="translate(3 -18)">
            <g class="t-leg-r">
              <path d="M0 0 V16" stroke="#1e40af" stroke-width="4.2" stroke-linecap="round" />
              <ellipse cx="2" cy="17.4" rx="3.6" ry="1.7" fill="#fde7d4" class="o" />
            </g>
          </g>
          <rect x="-6.5" y="-35" width="13" height="18" rx="4.5" fill="#ff9f43" class="o" />
          <g transform="translate(-5 -32)">
            <g class="t-arm-l"><path d="M0 0 V12" stroke="#ff9f43" stroke-width="3.6" stroke-linecap="round" /><circle cy="13.5" r="2" fill="#ffd2a8" class="o" /></g>
          </g>
          <g transform="translate(5 -32)">
            <g class="t-arm-r"><path d="M0 0 V12" stroke="#ff9f43" stroke-width="3.6" stroke-linecap="round" /><circle cy="13.5" r="2" fill="#ffd2a8" class="o" /></g>
          </g>
          <g transform="translate(0 -35)">
            <circle cy="-8" r="7.5" fill="#ffd2a8" class="o" />
            <circle class="t-red" cy="-8" r="7" fill="#ef4444" opacity="0" />
            <path d="M-7.5 -9 Q-8 -17 0 -16.5 Q8 -17 7.5 -9 Q4 -13 -3 -12 Z" fill="#2a1f45" />
            <g class="t-eyes-open">
              <circle cx="-2.8" cy="-8" r="1" fill="#1f2937" /><circle cx="3.2" cy="-8" r="1" fill="#1f2937" />
            </g>
            <g class="t-eyes-shut" opacity="0">
              <path d="M-4.5 -9.5 L-1.5 -8 L-4.5 -6.5 M4.8 -9.5 L1.8 -8 L4.8 -6.5" stroke="#1f2937" stroke-width="1" fill="none" stroke-linecap="round" />
            </g>
            <g transform="translate(0.4 -3.4)"><ellipse class="t-mouth" rx="2.2" ry="2" fill="#7f1d1d" transform="scale(1 0.2)" /></g>
            <g class="t-zing" opacity="0">
              <path d="M-11 -14 L-14 -17 M11 -14 L14 -17 M0 -19 V-23 M-9 -3 L-13 -2 M9 -3 L13 -2" stroke="#ef4444" stroke-width="1.3" stroke-linecap="round" />
            </g>
          </g>
        </g>
      </g>
    </g>
  </svg>

{:else}
  <!-- spider -->
  <svg viewBox="0 0 160 100" preserveAspectRatio={par} aria-hidden="true">
    <rect width="160" height="100" fill="#d7f0e6" />
    <rect width="160" height="5" fill="#b7dccd" />
    <path d="M30 5 l4 6 l-2 4 l5 5" stroke="#9cc5b5" stroke-width="1" fill="none" />
    <rect y="88" width="160" height="12" fill="#9ccfb9" />
    <path d="M124 88 L120 70 H140 L136 88 Z" fill="#ff9f43" class="o" />
    <path d="M130 70 Q118 54 122 44 M130 70 Q132 50 140 46 M130 70 Q126 58 130 52" stroke="#3f9e3c" stroke-width="3" fill="none" stroke-linecap="round" />

    <g transform="translate(70 88)">
      <g class="d-person">
        <path d="M-4 -18 V-1 M4 -18 V-1" stroke="#334155" stroke-width="4.4" stroke-linecap="round" />
        <rect x="-8" y="-38" width="16" height="22" rx="5" fill="#a78bfa" class="o" />
        <g transform="translate(-7 -35)">
          <g class="d-arm-l" transform="rotate(35)">
            <path d="M0 0 V13" stroke="#a78bfa" stroke-width="4" stroke-linecap="round" />
            <circle cy="14.5" r="2.2" fill="#ffd2a8" class="o" />
          </g>
        </g>
        <g transform="translate(7 -35)">
          <g class="d-arm-r" transform="rotate(-15)">
            <path d="M0 0 V13" stroke="#a78bfa" stroke-width="4" stroke-linecap="round" />
            <circle cy="14.5" r="2.2" fill="#ffd2a8" class="o" />
          </g>
        </g>
        <g transform="translate(0 -38)">
          <g transform="translate(0 -14)">
            <g class="d-hair">
              <path d="M-8 0 L-7 -5 L-4 -2 L-2 -7 L0 -2 L3 -6 L5 -1 L8 -4 L8 0 Z" fill="#facc15" />
            </g>
          </g>
          <circle cy="-8" r="8" fill="#ffd2a8" class="o" />
          <g transform="translate(-3 -9)"><g class="d-eyes"><circle r="1.6" fill="#ffffff" /><circle r="0.9" fill="#1f2937" /></g></g>
          <g transform="translate(3.2 -9)"><g class="d-eyes"><circle r="1.6" fill="#ffffff" /><circle r="0.9" fill="#1f2937" /></g></g>
          <path class="d-smile" d="M-2.6 -4 Q0 -2 2.6 -4" stroke="#7f1d1d" stroke-width="1" fill="none" stroke-linecap="round" />
          <g transform="translate(0 -3.6)"><ellipse class="d-mouth" rx="2.4" ry="2.4" fill="#7f1d1d" transform="scale(0)" /></g>
        </g>
      </g>
    </g>
    <g transform="translate(56 66)">
      <g class="d-mug">
        <path d="M-3 -5 H3 V2 Q3 4 0 4 Q-3 4 -3 2 Z" fill="#ffffff" class="o" />
        <path d="M3 -3 Q6 -3 6 0 Q6 2 3 2" stroke="#2a1f45" stroke-width="1" fill="none" />
        <path d="M-1 -8 Q0 -10 -1 -12 M1.5 -8 Q2.5 -10 1.5 -12" stroke="#94a3b8" stroke-width="0.8" fill="none" />
      </g>
    </g>

    <g transform="translate(88 30)">
      <g class="d-spider" transform="translate(0 -44)">
        <path d="M0 -80 V-3" stroke="#475569" stroke-width="0.6" />
        <g class="d-legs">
          <path d="M-3 -1 L-9 -6 L-11 -2 M-3 1 L-10 -1 L-12 3 M-3 2 L-9 4 L-10 8 M-2 3 L-6 7 L-6 11 M3 -1 L9 -6 L11 -2 M3 1 L10 -1 L12 3 M3 2 L9 4 L10 8 M2 3 L6 7 L6 11" stroke="#1f2937" stroke-width="1.1" fill="none" stroke-linejoin="round" />
        </g>
        <circle r="4.2" fill="#1f2937" />
        <circle cy="4" r="2.6" fill="#1f2937" />
        <circle cx="-1" cy="4.4" r="0.7" fill="#ffffff" /><circle cx="1" cy="4.4" r="0.7" fill="#ffffff" />
      </g>
    </g>
  </svg>
{/if}

<style>
  svg { display: block; width: 100%; height: 100%; }
  .o { stroke: #2a1f45; stroke-width: 1.2; stroke-linejoin: round; }

  /* ── Ghost jump-scare (4 s) ── */
  .h-pupil { animation: h-pupil 4s ease-in-out infinite; }
  @keyframes h-pupil {
    0%, 24% { transform: translateX(-0.7px); }
    12%, 36% { transform: translateX(0.7px); }
    40%, 100% { transform: translateX(0); }
  }
  .h-eyes { animation: h-eyes 4s ease-out infinite; }
  @keyframes h-eyes {
    0%, 40% { transform: scale(1); } 42%, 80% { transform: scale(1.7); } 88%, 100% { transform: scale(1); }
  }
  .h-mouth { animation: h-mouth 4s ease-out infinite; }
  @keyframes h-mouth {
    0%, 40% { transform: scale(1, 0.25); } 42%, 80% { transform: scale(1.3, 1.4); } 88%, 100% { transform: scale(1, 0.25); }
  }
  .h-hair { animation: h-hair 4s ease-out infinite; }
  @keyframes h-hair {
    0%, 40% { transform: scale(1, 1); } 42%, 80% { transform: scale(1.1, 2.1); } 88%, 100% { transform: scale(1, 1); }
  }
  .h-person { animation: h-person 4s linear infinite; }
  @keyframes h-person {
    0%, 40% { transform: translate(0, 0); }
    42% { transform: translate(0, -7px); }
    46% { transform: translate(0, -3px); }
    48%, 52%, 56%, 60%, 64%, 68%, 72%, 76% { transform: translate(-1px, -2px); }
    50%, 54%, 58%, 62%, 66%, 70%, 74%, 78% { transform: translate(1px, -2px); }
    84%, 100% { transform: translate(0, 0); }
  }
  .h-book { animation: h-book 4s linear infinite; }
  @keyframes h-book {
    0% { transform: translate(0, 0) rotate(0deg); opacity: 0; }
    4%, 40% { transform: translate(0, 0) rotate(0deg); opacity: 1; animation-timing-function: ease-out; }
    46% { transform: translate(-26px, -24px) rotate(-150deg); opacity: 1; animation-timing-function: ease-in; }
    56% { transform: translate(-56px, 28px) rotate(-280deg); opacity: 1; }
    92% { transform: translate(-56px, 28px) rotate(-280deg); opacity: 1; }
    100% { transform: translate(-56px, 28px) rotate(-280deg); opacity: 0; }
  }
  .h-ghost { animation: h-ghost 4s ease-out infinite; }
  @keyframes h-ghost {
    0%, 39% { opacity: 0; transform: translate(0, 0) scale(0.2) rotate(0deg); }
    42% { opacity: 1; transform: translate(0, -22px) scale(1.25) rotate(0deg); }
    46% { opacity: 1; transform: translate(0, -18px) scale(1) rotate(0deg); }
    52%, 60%, 68%, 76% { opacity: 1; transform: translate(-2px, -18px) scale(1) rotate(-6deg); }
    56%, 64%, 72% { opacity: 1; transform: translate(2px, -19px) scale(1) rotate(6deg); }
    80% { opacity: 1; transform: translate(0, -19px) scale(1) rotate(0deg); }
    88%, 100% { opacity: 0; transform: translate(0, -30px) scale(0.9) rotate(0deg); }
  }

  /* ── Toe stub (4 s) ── */
  .t-walk { animation: t-walk 4s linear infinite; }
  @keyframes t-walk {
    0% { transform: translateX(-72px); opacity: 0; }
    4% { opacity: 1; }
    30% { transform: translateX(0); opacity: 1; }
    92% { transform: translateX(0); opacity: 1; }
    100% { transform: translateX(0); opacity: 0; }
  }
  .t-hop { animation: t-hop 4s linear infinite; }
  @keyframes t-hop {
    0%, 7.5%, 15%, 22.5%, 30% { transform: translateY(0); }
    3.75%, 11.25%, 18.75%, 26.25% { transform: translateY(-1.2px); }
    34%, 46%, 58%, 70%, 82% { transform: translateY(0); animation-timing-function: ease-out; }
    40%, 52%, 64%, 76% { transform: translateY(-8px); animation-timing-function: ease-in; }
    100% { transform: translateY(0); }
  }
  .t-leg-l { animation: t-leg-l 4s ease-in-out infinite; }
  @keyframes t-leg-l {
    0%, 7.5%, 15%, 22.5% { transform: rotate(18deg); }
    3.75%, 11.25%, 18.75%, 26.25% { transform: rotate(-18deg); }
    31%, 86% { transform: rotate(0deg); }
    100% { transform: rotate(0deg); }
  }
  .t-leg-r { animation: t-leg-r 4s ease-in-out infinite; }
  @keyframes t-leg-r {
    0%, 7.5%, 15%, 22.5% { transform: rotate(-18deg); }
    3.75%, 11.25%, 18.75%, 26.25% { transform: rotate(18deg); }
    30%, 32% { transform: rotate(-28deg); }
    36%, 84% { transform: rotate(-80deg); }
    92%, 100% { transform: rotate(0deg); }
  }
  .t-arm-l { animation: t-arm-l 4s ease-in-out infinite; }
  @keyframes t-arm-l {
    0%, 7.5%, 15%, 22.5% { transform: rotate(-22deg); }
    3.75%, 11.25%, 18.75%, 26.25% { transform: rotate(22deg); }
    36%, 48%, 60%, 72% { transform: rotate(150deg); }
    42%, 54%, 66%, 78% { transform: rotate(125deg); }
    88%, 100% { transform: rotate(0deg); }
  }
  .t-arm-r { animation: t-arm-r 4s ease-in-out infinite; }
  @keyframes t-arm-r {
    0%, 7.5%, 15%, 22.5% { transform: rotate(22deg); }
    3.75%, 11.25%, 18.75%, 26.25% { transform: rotate(-22deg); }
    36%, 84% { transform: rotate(-55deg); }
    92%, 100% { transform: rotate(0deg); }
  }
  .t-star { animation: t-star 4s ease-out infinite; }
  @keyframes t-star {
    0%, 31% { opacity: 0; transform: scale(0.2) rotate(0deg); }
    33% { opacity: 1; transform: scale(1.4) rotate(20deg); }
    40% { opacity: 1; transform: scale(1) rotate(30deg); }
    46%, 100% { opacity: 0; transform: scale(0.8) rotate(40deg); }
  }
  .t-red { animation: t-red 4s ease-in-out infinite; }
  @keyframes t-red {
    0%, 33% { opacity: 0; } 42%, 82% { opacity: 0.5; } 92%, 100% { opacity: 0; }
  }
  .t-eyes-open { animation: t-eyes-open 4s steps(1, end) infinite; }
  @keyframes t-eyes-open { 0% { opacity: 1; } 33% { opacity: 0; } 86% { opacity: 1; } }
  .t-eyes-shut { animation: t-eyes-shut 4s steps(1, end) infinite; }
  @keyframes t-eyes-shut { 0% { opacity: 0; } 33% { opacity: 1; } 86% { opacity: 0; } }
  .t-mouth { animation: t-mouth 4s ease-out infinite; }
  @keyframes t-mouth {
    0%, 32% { transform: scale(1, 0.2); }
    35%, 47%, 59%, 71% { transform: scale(1.4, 1.5); }
    41%, 53%, 65%, 77% { transform: scale(1.2, 1.1); }
    86%, 100% { transform: scale(1, 0.2); }
  }
  .t-zing { animation: t-zing 4s linear infinite; }
  @keyframes t-zing {
    0%, 33% { opacity: 0; transform: scale(0.8); }
    36%, 48%, 60%, 72% { opacity: 1; transform: scale(1.1); }
    42%, 54%, 66%, 78% { opacity: 0.5; transform: scale(0.95); }
    84%, 100% { opacity: 0; transform: scale(0.8); }
  }

  /* ── Spider drop (4 s) ── */
  .d-spider { animation: d-spider 4s infinite; }
  @keyframes d-spider {
    0%, 20% { transform: translateY(-44px); animation-timing-function: cubic-bezier(0.3, 0.6, 0.4, 1.3); }
    32% { transform: translateY(0); animation-timing-function: ease-in-out; }
    40%, 56%, 72% { transform: translateY(2px); }
    48%, 64%, 80% { transform: translateY(-1.5px); }
    84% { transform: translateY(0); animation-timing-function: ease-in; }
    94%, 100% { transform: translateY(-44px); }
  }
  .d-legs { animation: d-legs 0.25s ease-in-out infinite alternate; }
  @keyframes d-legs { from { transform: scale(1, 1); } to { transform: scale(1.12, 0.9); } }
  .d-person { animation: d-person 4s linear infinite; }
  @keyframes d-person {
    0%, 35% { transform: translateY(0) rotate(0deg); animation-timing-function: ease-out; }
    40% { transform: translateY(-13px) rotate(-4deg); animation-timing-function: ease-in; }
    46% { transform: translateY(0) rotate(-6deg); }
    50%, 58%, 66%, 74% { transform: translate(-1px, 0) rotate(-8deg); }
    54%, 62%, 70%, 78% { transform: translate(1px, 0) rotate(-6deg); }
    88%, 100% { transform: translateY(0) rotate(0deg); }
  }
  .d-arm-l { animation: d-arm-l 4s ease-in-out infinite; }
  @keyframes d-arm-l {
    0%, 35% { transform: rotate(35deg); }
    39%, 50%, 62%, 74% { transform: rotate(150deg); }
    44%, 56%, 68%, 80% { transform: rotate(128deg); }
    88%, 100% { transform: rotate(35deg); }
  }
  .d-arm-r { animation: d-arm-r 4s ease-in-out infinite; }
  @keyframes d-arm-r {
    0%, 35% { transform: rotate(-15deg); }
    39%, 50%, 62%, 74% { transform: rotate(-150deg); }
    44%, 56%, 68%, 80% { transform: rotate(-128deg); }
    88%, 100% { transform: rotate(-15deg); }
  }
  .d-hair { animation: d-hair 4s ease-out infinite; }
  @keyframes d-hair {
    0%, 35% { transform: scale(1, 1); } 38%, 82% { transform: scale(1.1, 2.2); } 90%, 100% { transform: scale(1, 1); }
  }
  .d-eyes { animation: d-eyes 4s ease-out infinite; }
  @keyframes d-eyes {
    0%, 33% { transform: scale(1); } 36%, 82% { transform: scale(1.8); } 90%, 100% { transform: scale(1); }
  }
  .d-smile { animation: d-smile 4s steps(1, end) infinite; }
  @keyframes d-smile { 0% { opacity: 1; } 35% { opacity: 0; } 88% { opacity: 1; } }
  .d-mouth { animation: d-mouth 4s ease-out infinite; }
  @keyframes d-mouth {
    0%, 35% { transform: scale(0); }
    38%, 50%, 62%, 74% { transform: scale(1.3, 1.5); }
    44%, 56%, 68%, 80% { transform: scale(1.1, 1.1); }
    88%, 100% { transform: scale(0); }
  }
  .d-mug { animation: d-mug 4s linear infinite; }
  @keyframes d-mug {
    0% { transform: translate(0, 0) rotate(0deg); opacity: 0; }
    4%, 35% { transform: translate(0, 0) rotate(0deg); opacity: 1; animation-timing-function: ease-out; }
    42% { transform: translate(-16px, -24px) rotate(-110deg); opacity: 1; animation-timing-function: ease-in; }
    52% { transform: translate(-28px, 19px) rotate(-180deg); opacity: 1; }
    92% { transform: translate(-28px, 19px) rotate(-180deg); opacity: 1; }
    100% { transform: translate(-28px, 19px) rotate(-180deg); opacity: 0; }
  }
</style>
