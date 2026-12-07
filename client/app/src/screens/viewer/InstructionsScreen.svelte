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
</script>

<div data-testid="instructions-screen" class="contents">
<InstructionSlideshow
  {slides}
  mode="viewer"
  {readyCount}
  {totalCount}
  scale="large"
/>
</div>
