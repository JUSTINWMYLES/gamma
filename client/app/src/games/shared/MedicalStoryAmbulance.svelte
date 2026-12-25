<script lang="ts">
  /**
   * MedicalStoryAmbulance — the ambulance for Medical Story's arrival
   * (review M6 / V3), drawn as game art in the icon set's sticker style.
   * With `drive` it races in from the left, bounces on its springs and its
   * wheels spin; the light bar flashes red/blue. Transform/opacity only;
   * under reduced motion it simply stands there.
   */
  export let drive = true;
  export let width = "12rem";
</script>

<div class="amb" class:drive style="--w:{width}" aria-hidden="true">
  <svg viewBox="0 0 128 80" class="body">
    <!-- light glow -->
    <circle class="glow red" cx="51" cy="12" r="11" />
    <circle class="glow blue" cx="63" cy="12" r="11" />
    <!-- light bar -->
    <rect x="45" y="9" width="12" height="8" rx="2.5" class="lamp-red" />
    <rect x="57" y="9" width="12" height="8" rx="2.5" class="lamp-blue" />
    <!-- box and cab -->
    <rect x="6" y="17" width="82" height="42" rx="7" class="paint" />
    <path d="M88 31h15.5a4 4 0 0 1 3 1.4l12.6 14.4a4 4 0 0 1 1 2.6V59H88z" class="paint" />
    <path d="M93 35h10.6l9.6 11H93z" class="window" />
    <!-- stripe -->
    <path d="M6 45h114v6H6z" class="stripe" />
    <!-- red cross -->
    <path d="M38 23h8v7h7v8h-7v7h-8v-7h-7v-8h7z" class="cross" />
    <!-- headlight and bumper -->
    <circle cx="117" cy="53" r="2.6" class="headlight" />
    <!-- wheels -->
    <g class="wheel" style="transform-origin: 30px 61px">
      <circle cx="30" cy="61" r="10" class="tyre" />
      <circle cx="30" cy="61" r="4.2" class="hub" />
      <path d="M30 53v4M30 65v4M22 61h4M34 61h4" class="spoke" />
    </g>
    <g class="wheel" style="transform-origin: 99px 61px">
      <circle cx="99" cy="61" r="10" class="tyre" />
      <circle cx="99" cy="61" r="4.2" class="hub" />
      <path d="M99 53v4M99 65v4M91 61h4M103 61h4" class="spoke" />
    </g>
  </svg>
  <span class="road"></span>
</div>

<style>
  .amb {
    position: relative;
    width: var(--w);
    aspect-ratio: 128 / 84;
  }
  .body { display: block; width: 100%; height: auto; overflow: visible; }
  .paint { fill: #fffaf5; stroke: #2a1f45; stroke-width: 3; stroke-linejoin: round; }
  .window { fill: #5ad1ff; stroke: #2a1f45; stroke-width: 2.2; stroke-linejoin: round; }
  .stripe { fill: #ff6b6b; }
  .cross { fill: #ff4d6d; stroke: #2a1f45; stroke-width: 2; stroke-linejoin: round; }
  .lamp-red { fill: #ff4d6d; stroke: #2a1f45; stroke-width: 2; }
  .lamp-blue { fill: #5b8cff; stroke: #2a1f45; stroke-width: 2; }
  .headlight { fill: #ffd84d; stroke: #2a1f45; stroke-width: 1.5; }
  .tyre { fill: #2a1f45; }
  .hub { fill: #cfcadf; }
  .spoke { stroke: #cfcadf; stroke-width: 2; stroke-linecap: round; }
  .glow { opacity: 0.18; }
  .glow.red { fill: #ff4d6d; animation: amb-flash 0.8s steps(1, end) infinite; }
  .glow.blue { fill: #5b8cff; animation: amb-flash 0.8s steps(1, end) 0.4s infinite; }
  .road {
    position: absolute;
    left: 4%;
    right: 4%;
    bottom: 0;
    height: 4%;
    border-radius: 9999px;
    background: color-mix(in srgb, var(--text-primary) 14%, transparent);
  }

  .drive .body { animation: amb-arrive 1300ms both; }
  .drive .wheel { animation: amb-spin 300ms linear 3; }
  .drive .road { animation: amb-fade 600ms ease 300ms both; }

  @keyframes amb-flash {
    0% { opacity: 0.95; }
    50% { opacity: 0.12; }
  }
  /* Race in from off-screen, then settle on the springs. */
  @keyframes amb-arrive {
    0% { transform: translateX(-120vw); animation-timing-function: cubic-bezier(0.15, 0.85, 0.25, 1); }
    68% { transform: translateX(0); animation-timing-function: ease-out; }
    82% { transform: translateY(-5%) rotate(-1.5deg); }
    92% { transform: translateY(1.5%); }
    100% { transform: none; }
  }
  @keyframes amb-spin {
    to { transform: rotate(360deg); }
  }
  @keyframes amb-fade {
    from { opacity: 0; }
    to { opacity: 1; }
  }
  @media (prefers-reduced-motion: reduce) {
    .drive .body, .drive .wheel { animation: none; }
    .glow.red, .glow.blue { animation: none; opacity: 0.5; }
  }
</style>
