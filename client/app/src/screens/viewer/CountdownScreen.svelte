<script lang="ts">
  import { onMount } from "svelte";
  import type { RoomState } from "../../../../shared/types";
  import { GAME_REGISTRY } from "../../../../shared/types";
  import { countdownElapsedMs, countdownValue } from "../../lib/countdown";

  export let state: RoomState;

  const DURATION_MS = 3000;
  const mountedAt = Date.now();
  let count = countdownValue(countdownElapsedMs(mountedAt, state.phaseStartedAt, mountedAt, DURATION_MS));

  $: gameLabel = GAME_REGISTRY.find((g) => g.id === state.selectedGame)?.label ?? "";

  onMount(() => {
    // CLI-17: skew-tolerant clock (TV clocks drift too).
    const tick = () => {
      count = countdownValue(countdownElapsedMs(Date.now(), state.phaseStartedAt, mountedAt, DURATION_MS));
    };
    tick();
    const interval = setInterval(tick, 100);
    return () => clearInterval(interval);
  });
</script>

<div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-[2vh]" data-testid="countdown-screen">
  <p class="eyebrow !text-[clamp(0.9rem,2.2vh,1.4rem)]">
    {gameLabel}{gameLabel ? " · " : ""}{state.isPracticeRound ? "Practice round" : `Round ${state.currentRound} of ${state.gameConfig.roundCount}`}
  </p>
  {#key count}
    <p class="countdown-num wordmark">{count}</p>
  {/key}
</div>

<style>
  .countdown-num {
    font-size: clamp(8rem, 38vh, 22rem);
    line-height: 1;
    background-image: var(--brand-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    filter: drop-shadow(0 16px 80px var(--accent-glow-strong));
    animation: count-pop 900ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  @keyframes count-pop {
    0% { transform: scale(1.4); opacity: 0; }
    25% { transform: scale(1); opacity: 1; }
    100% { transform: scale(0.94); opacity: 0.9; }
  }
</style>
