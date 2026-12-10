<script lang="ts">
  /**
   * TV Instructions screen — shown before the first countdown.
   * Displays themed slide-based instructions and waits for all
   * players to confirm "Got it" on their phones.
   */
  import type { RoomState } from "../../../../shared/types";
  import { getInstructionSlides } from "../../../../shared/instructionSlides";
  import InstructionSlideshow from "../../components/InstructionSlideshow.svelte";

  export let state: RoomState;

  // M14: prefer the server-resolved mode (Escape Maze team→individual fallback)
  // so instructions match the mode that actually runs.
  $: slides = getInstructionSlides(state.selectedGame ?? "", state.resolvedGameMode || state.gameConfig.gameMode || "default");
  // Players who dropped (in reconnect grace) aren't waited for — don't count them.
  $: connected = [...state.players.values()].filter((p) => p.isConnected);
  $: readyCount = connected.filter((p) => p.isReady).length;
  $: totalCount = connected.length;
  // Escape Maze P8: the host picked teams but the room can't play them.
  $: mazeSoloFallback =
    state.selectedGame === "registry-04-escape-maze" &&
    state.gameConfig.gameMode === "team" &&
    state.resolvedGameMode === "individual";
</script>

<div data-testid="instructions-screen" class="relative flex-1 min-h-0 flex flex-col">
{#if mazeSoloFallback}
  <div class="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center px-6 pt-[3vh]">
    <p class="rounded-full bg-black/55 px-6 py-2 text-center font-semibold text-white backdrop-blur-sm" style="font-size: clamp(1rem, 2.6vh, 1.5rem)" data-testid="maze-team-fallback">
      Playing solo: teams need 4, 8, 12 or 16 players, all with motion on.
    </p>
  </div>
{/if}
<InstructionSlideshow
  {slides}
  mode="viewer"
  {readyCount}
  {totalCount}
  scale="large"
/>
</div>
