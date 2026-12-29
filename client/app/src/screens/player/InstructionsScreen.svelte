<script lang="ts">
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getInstructionSlides } from "../../../../shared/instructionSlides";
  import InstructionSlideshow from "../../components/InstructionSlideshow.svelte";
  import { gameUsesMic } from "../../lib/permissions";
  import { ensureMicStream } from "../../lib/mediaResume";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  // M14: prefer the server-resolved mode (Escape Maze team→individual fallback)
  // so instructions match the mode that actually runs.
  $: slides = getInstructionSlides(state.selectedGame ?? "", state.resolvedGameMode || state.gameConfig.gameMode || "default");
  $: amReady = me?.isReady ?? false;
  // Escape Maze P8: the host picked teams but the room can't play them.
  $: mazeSoloFallback =
    state.selectedGame === "registry-04-escape-maze" &&
    state.gameConfig.gameMode === "team" &&
    state.resolvedGameMode === "individual";

  function confirm() {
    // Acquire and cache the mic stream inside this real user gesture so games
    // that need the mic never have to prompt or fail mid-stage.
    if (gameUsesMic(state.selectedGame) && me?.micPermission === "granted") {
      void ensureMicStream({ cache: true, fromGesture: true });
    }
    room.send("player_ready", {});
  }
</script>

<div data-testid="phone-instructions" class="relative flex-1 min-h-0 flex flex-col">
{#if mazeSoloFallback}
  <div class="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center px-4 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
    <p class="rounded-full bg-black/55 px-4 py-2 text-center text-sm font-semibold text-white backdrop-blur-sm" data-testid="maze-team-fallback">
      Playing solo: teams need 4, 8, 12 or 16 players, all with motion on.
    </p>
  </div>
{/if}
<InstructionSlideshow
  {slides}
  mode="player"
  isReady={amReady}
  on:confirm={confirm}
/>
</div>
