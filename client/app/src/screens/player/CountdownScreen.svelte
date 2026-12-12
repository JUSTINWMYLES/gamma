<script lang="ts">
  import { onMount } from "svelte";
  import type { RoomState } from "../../../../shared/types";
  import { countdownElapsedMs, countdownValue } from "../../lib/countdown";
  import { impactHaptic } from "../../lib/haptics";
  import { isNativeApp } from "../../lib/native";
  export let state: RoomState;

  const DURATION_MS = 3000;
  const mountedAt = Date.now();
  let count = countdownValue(countdownElapsedMs(mountedAt, state.phaseStartedAt, mountedAt, DURATION_MS));

  // A haptic tick on every number (native app only; no-op on the web).
  let lastCount: number | null = null;
  $: if (count !== lastCount) {
    lastCount = count;
    if (isNativeApp) impactHaptic(count <= 1 ? "heavy" : "medium");
  }

  onMount(() => {
    // CLI-17: tick immediately, skew-tolerant clock.
    const tick = () => {
      count = countdownValue(countdownElapsedMs(Date.now(), state.phaseStartedAt, mountedAt, DURATION_MS));
    };
    tick();
    const interval = setInterval(tick, 100);
    return () => clearInterval(interval);
  });
</script>

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-4" data-testid="phone-countdown">
  <p class="eyebrow">{state.isPracticeRound ? "Practice round" : `Round ${state.currentRound}`}</p>
  <div class="count-stage">
    {#key count}
      <span class="count-ring" aria-hidden="true"></span>
      <p class="countdown-num wordmark" aria-live="assertive">{count}</p>
    {/key}
  </div>
  <p class="text-sm font-semibold text-app-muted">Get ready…</p>
</div>

<style>
  .countdown-num {
    font-size: 9rem;
    line-height: 1;
    background-image: var(--pop-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    filter: drop-shadow(0 10px 40px var(--accent-glow-strong));
    animation: count-pop 900ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .count-stage {
    position: relative;
    display: grid;
    place-items: center;
    width: 14rem;
    height: 14rem;
  }
  .count-stage > :global(*) { grid-area: 1 / 1; }
  .count-ring {
    width: 11rem;
    height: 11rem;
    border-radius: 9999px;
    border: 3px solid var(--accent);
    box-shadow: 0 0 40px var(--accent-glow-strong), inset 0 0 30px var(--accent-glow);
    animation: ring-burst 900ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  @keyframes ring-burst {
    0% { transform: scale(0.6); opacity: 0; }
    30% { opacity: 0.9; }
    100% { transform: scale(1.35); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    .count-ring { display: none; }
  }
  @keyframes count-pop {
    0% { transform: scale(1.35); opacity: 0; }
    25% { transform: scale(1); opacity: 1; }
    100% { transform: scale(0.92); opacity: 0.9; }
  }
</style>
