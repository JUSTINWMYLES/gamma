<script lang="ts">
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { GAME_REGISTRY } from "../../../../shared/types";
  import { getInstructionSlides } from "../../../../shared/instructionSlides";
  import InstructionSlideshow from "../../components/InstructionSlideshow.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import { isIconName } from "../../lib/icons";
  import { gameUsesMic } from "../../lib/permissions";
  import { ensureMicStream } from "../../lib/mediaResume";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;

  // M14: prefer the server-resolved mode (Escape Maze team→individual fallback)
  // so instructions match the mode that actually runs.
  $: slides = getInstructionSlides(state.selectedGame ?? "", state.resolvedGameMode || state.gameConfig.gameMode || "default");
  $: gameMeta = GAME_REGISTRY.find((g) => g.id === state.selectedGame);
  $: amReady = me?.isReady ?? false;
  $: tvConnected = !!state.viewScreenConnected;

  // When a TV is connected, default phones to a clean "Eyes on the TV" + Got it!
  // screen so rules live on the big screen; players can still tap to read on phone.
  let showRulesOnPhone = false;
  let lastGameId = "";
  $: if ((state.selectedGame ?? "") !== lastGameId) {
    lastGameId = state.selectedGame ?? "";
    showRulesOnPhone = false;
  }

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

  $: firstSlide = slides[0];
</script>

<div data-testid="phone-instructions" class="relative flex-1 min-h-0 flex flex-col">
{#if mazeSoloFallback}
  <div class="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center px-4 pt-[calc(env(safe-area-inset-top)+0.75rem)]">
    <p class="rounded-full bg-black/55 px-4 py-2 text-center text-sm font-semibold text-white backdrop-blur-sm" data-testid="maze-team-fallback">
      Playing solo: teams need 4, 8, 12 or 16 players, all with motion on.
    </p>
  </div>
{/if}

{#if tvConnected && !showRulesOnPhone}
  <div class="relative flex-1 min-h-0 flex flex-col items-center justify-between overflow-hidden px-6 py-8 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] text-center">
    <div class="absolute inset-0 {firstSlide?.bgClass ?? 'bg-gradient-to-br from-indigo-900 via-purple-900 to-violet-900'}"></div>

    <div class="relative z-10 flex flex-1 flex-col items-center justify-center gap-4 max-w-sm">
      {#if firstSlide?.icon}
        <div class="text-6xl drop-shadow-lg">
          {#if isIconName(firstSlide.icon)}
            <IconTile name={firstSlide.icon} size="5.25rem" />
          {:else}
            {firstSlide.icon}
          {/if}
        </div>
      {/if}

      <h1 class="text-3xl font-black leading-tight drop-shadow-md {firstSlide?.headingColor ?? 'text-white'}">
        {gameMeta?.label ?? firstSlide?.heading ?? "Get Ready"}
      </h1>

      <div class="inline-flex items-center gap-2 rounded-full bg-black/35 px-4 py-1.5 text-sm font-bold text-white/95 backdrop-blur-sm">
        <Icon name="tv" size={16} />
        <span>Eyes on the TV</span>
      </div>

      <p class="text-sm text-white/80 max-w-xs">
        How to play is on the big screen. Tap below when you're ready.
      </p>
    </div>

    <div class="relative z-10 w-full max-w-xs flex flex-col items-center gap-2.5">
      {#if amReady}
        <div
          class="w-full py-4 rounded-2xl text-lg font-bold bg-green-700/85 text-white text-center backdrop-blur-sm"
          role="status"
        >
          Ready! Waiting for others…
        </div>
      {:else}
        <button
          type="button"
          class="btn btn-lg btn-block !bg-white !text-[#16141f] shadow-xl"
          on:click={confirm}
          data-testid="got-it-btn"
        >
          Got it!
        </button>
      {/if}

      <button
        type="button"
        class="btn btn-ghost btn-sm !text-white/80 hover:!text-white"
        on:click={() => (showRulesOnPhone = true)}
        data-testid="show-phone-rules-btn"
      >
        Read rules on phone
      </button>
    </div>
  </div>
{:else}
  {#if tvConnected}
    <div class="absolute right-3 top-3 z-30">
      <button
        type="button"
        class="rounded-full bg-black/45 px-3 py-1.5 text-xs font-bold text-white/90 backdrop-blur-sm hover:bg-black/65"
        on:click={() => (showRulesOnPhone = false)}
      >
        Hide rules
      </button>
    </div>
  {/if}
  <InstructionSlideshow
    {slides}
    mode="player"
    isReady={amReady}
    on:confirm={confirm}
  />
{/if}
</div>
