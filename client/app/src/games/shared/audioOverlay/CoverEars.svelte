<script lang="ts">
  /**
   * "Cover your ears!" — a face with both hands clamped over its ears while
   * sound waves bounce off. Decorative (the card says it in words). Hands
   * press in and the waves pulse; under reduced motion it holds still.
   */
  export let size = "10rem";
</script>

<svg viewBox="0 0 120 120" style="width:{size};height:{size}" aria-hidden="true" class="cover-ears">
  <g class="waves l">
    <path d="M14 48 q-6 12 0 24 M6 42 q-9 18 0 36" />
  </g>
  <g class="waves r">
    <path d="M106 48 q6 12 0 24 M114 42 q9 18 0 36" />
  </g>
  <circle cx="60" cy="62" r="34" class="face" />
  <path d="M30 52 Q32 26 60 26 Q88 26 90 52 Q80 38 60 38 Q40 38 30 52 Z" class="hair" />
  <path d="M44 60 l8 3 l-8 3 M76 60 l-8 3 l8 3" class="ink" />
  <ellipse cx="60" cy="80" rx="6" ry="4.5" class="mouth" />
  <circle cx="42" cy="74" r="4" class="cheek" /><circle cx="78" cy="74" r="4" class="cheek" />
  <g transform="translate(26 62)">
    <g class="hand l">
      <rect x="-12" y="-14" width="20" height="28" rx="10" class="palm" />
      <path d="M-8 -10 v-6 M-3 -11 v-7 M2 -10 v-6" class="finger" />
    </g>
  </g>
  <g transform="translate(94 62)">
    <g class="hand r">
      <rect x="-8" y="-14" width="20" height="28" rx="10" class="palm" />
      <path d="M8 -10 v-6 M3 -11 v-7 M-2 -10 v-6" class="finger" />
    </g>
  </g>
</svg>

<style>
  .cover-ears { display: block; overflow: visible; }
  .face { fill: #ffd2a8; stroke: #2a1f45; stroke-width: 2.5; }
  .hair { fill: #7c3f12; }
  .ink { fill: none; stroke: #2a1f45; stroke-width: 2.6; stroke-linecap: round; stroke-linejoin: round; }
  .mouth { fill: #7f1d1d; }
  .cheek { fill: #ff7ad9; opacity: 0.45; }
  .palm { fill: #ffbd8a; stroke: #2a1f45; stroke-width: 2.5; }
  .finger { fill: none; stroke: #2a1f45; stroke-width: 2; stroke-linecap: round; }
  .waves path { fill: none; stroke: currentColor; stroke-width: 3; stroke-linecap: round; }

  .hand.l { animation: press-l 1.6s ease-in-out infinite; }
  .hand.r { animation: press-r 1.6s ease-in-out infinite; }
  @keyframes press-l { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(2.5px); } }
  @keyframes press-r { 0%, 100% { transform: translateX(0); } 50% { transform: translateX(-2.5px); } }
  .waves { animation: waves 1.6s ease-out infinite; }
  .waves.l { transform-origin: 20px 60px; }
  .waves.r { transform-origin: 100px 60px; }
  @keyframes waves {
    0% { opacity: 0; transform: scale(0.8); }
    30% { opacity: 0.9; }
    100% { opacity: 0; transform: scale(1.15); }
  }
  @media (prefers-reduced-motion: reduce) {
    .hand.l, .hand.r, .waves { animation: none; }
    .waves { opacity: 0.6; }
  }
</style>
