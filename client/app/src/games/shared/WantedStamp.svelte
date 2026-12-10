<script lang="ts">
  /**
   * WantedStamp.svelte — Wanted Ad's rubber stamp ("FILED", "POSTED",
   * "VOTED", "CAPTURED"). Absolutely centred over its positioned parent and
   * thumped on: it lands big and tilted, then settles. The parchment it
   * lands on stays light in both themes, so the ink colours are fixed.
   * Reduced motion: the global clamp turns the thump into an instant show.
   */
  export let text: string;
  export let tone: "red" | "green" | "blue" = "red";
  /** Font size, any CSS length. */
  export let size = "1.75rem";
  /** Resting tilt in degrees. */
  export let tilt = -8;
  export let testId: string | undefined = undefined;
</script>

<span class="wa-stamp tone-{tone}" style="--stamp-size:{size};--stamp-tilt:{tilt}deg" data-testid={testId}>{text}</span>

<style>
  .wa-stamp {
    position: absolute;
    left: 50%;
    top: 50%;
    z-index: 4;
    pointer-events: none;
    white-space: nowrap;
    font-family: var(--font-display);
    font-size: var(--stamp-size);
    line-height: 1;
    letter-spacing: 0.12em;
    padding: 0.2em 0.5em 0.12em 0.62em;
    border: 0.12em solid currentColor;
    border-radius: 0.16em;
    background: rgba(255, 246, 226, 0.86);
    box-shadow: 0 0.2em 0.6em -0.2em rgba(40, 14, 2, 0.45), inset 0 0 0 0.06em rgba(255, 255, 255, 0.5);
    transform: translate(-50%, -50%) rotate(var(--stamp-tilt));
    animation: stamp-thump 340ms cubic-bezier(0.3, 0, 0.35, 1.35) both;
  }
  .tone-red { color: #b4161b; }
  .tone-green { color: #12693d; }
  .tone-blue { color: #1d3fae; }

  @keyframes stamp-thump {
    0% { opacity: 0; transform: translate(-50%, -50%) scale(1.6) rotate(-14deg); }
    60% { opacity: 1; transform: translate(-50%, -50%) scale(0.94) rotate(calc(var(--stamp-tilt) + 1.5deg)); }
    100% { opacity: 1; transform: translate(-50%, -50%) scale(1) rotate(var(--stamp-tilt)); }
  }
</style>
