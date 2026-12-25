<script lang="ts">
  /**
   * MedicalStoryHeartbeat — the drumroll before a winner is revealed
   * (review M6 / V2): a heart tile that thumps like a heartbeat over a
   * scrolling heart-monitor line. Calls `onBeat` on every beat (the phone
   * uses it for a haptic tick, the TV for a thump). Transform/opacity only;
   * reduced motion: a still heart and a still line, no beats.
   */
  import { onDestroy, onMount } from "svelte";
  import IconTile from "../../components/IconTile.svelte";
  import { prefersReducedMotion } from "./medicalStory";

  export let size = "5rem";
  export let beatMs = 800;
  export let onBeat: (() => void) | null = null;

  let timer: ReturnType<typeof setInterval> | null = null;

  onMount(() => {
    if (prefersReducedMotion() || !onBeat) return;
    onBeat();
    timer = setInterval(() => onBeat?.(), beatMs);
  });
  onDestroy(() => {
    if (timer) clearInterval(timer);
  });

  // One beat of an ECG trace, repeated; the strip scrolls by one period.
  const beat = "h14l4-6 4 12 5-30 5 40 4-16h14";
  const trace = `M0 30${beat.repeat(8)}`;
</script>

<div class="hb" style="--hb:{size};--beat:{beatMs}ms" data-testid="ms-heartbeat">
  <span class="heart"><IconTile name="mark-medical-story" size={size} /></span>
  <div class="monitor" aria-hidden="true">
    <svg viewBox="0 0 400 60" preserveAspectRatio="none" class="trace">
      <path d={trace} />
    </svg>
  </div>
</div>

<style>
  .hb {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: calc(var(--hb) * 0.25);
  }
  .heart {
    display: inline-flex;
    border-radius: calc(var(--hb) * 0.32);
    animation: hb-thump var(--beat) ease-out infinite;
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--pop-pink) 55%, transparent);
  }
  .monitor {
    position: relative;
    width: calc(var(--hb) * 3.6);
    height: calc(var(--hb) * 0.62);
    overflow: hidden;
    border-radius: calc(var(--hb) * 0.14);
    background: color-mix(in srgb, var(--bg-surface) 70%, transparent);
    border: 1px solid var(--border-default);
    -webkit-mask: linear-gradient(90deg, transparent, #000 18%, #000 82%, transparent);
    mask: linear-gradient(90deg, transparent, #000 18%, #000 82%, transparent);
  }
  .trace {
    position: absolute;
    inset: 0 auto 0 0;
    width: 200%;
    height: 100%;
    animation: hb-scroll calc(var(--beat) * 4) linear infinite;
  }
  .trace path {
    fill: none;
    stroke: var(--pop-pink);
    stroke-width: 3;
    stroke-linejoin: round;
    stroke-linecap: round;
    vector-effect: non-scaling-stroke;
  }
  @keyframes hb-thump {
    0% { transform: scale(1); }
    14% { transform: scale(1.12); }
    28% { transform: scale(0.98); }
    42% { transform: scale(1.07); }
    70%, 100% { transform: scale(1); }
  }
  @keyframes hb-scroll {
    from { transform: translateX(0); }
    to { transform: translateX(-50%); }
  }
  @media (prefers-reduced-motion: reduce) {
    .heart, .trace { animation: none; }
  }
</style>
