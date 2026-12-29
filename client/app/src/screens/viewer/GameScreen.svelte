<script lang="ts">
  /**
   * Viewer Game screen — lazy-loads the selected game's TV component from
   * games/viewer/registry.ts (CLI-09).
   *
   * Every game ships its own TV component; a game without one gets a neutral
   * "follow along" card here rather than another game's HUD.
   */
  import { onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import { getViewerGameLoader, type ViewerGameComponent } from "../../games/viewer/registry";
  import { tryReloadForChunkError } from "../../lib/chunkReload";
  import BracketTV from "../../games/viewer/BracketTV.svelte";

  export let room: Room;
  export let state: RoomState;

  // ── Game routing (CLI-09: TV game screens are lazy-loaded chunks) ──
  // CLI-27: key off the primitive id so a state patch doesn't re-run the loader.
  $: selectedGameId = state.selectedGame ?? "";
  $: hasTvComponent = getViewerGameLoader(selectedGameId) !== null;

  let ActiveTV: ViewerGameComponent | null = null;
  let loadedGameId = "";
  let loadFailed = false;
  let loadGeneration = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  $: void loadTvComponent(selectedGameId);

  async function loadTvComponent(gameId: string) {
    const gen = ++loadGeneration;
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    const loader = getViewerGameLoader(gameId);
    if (!loader) {
      ActiveTV = null;
      loadedGameId = "";
      loadFailed = false;
      return;
    }
    if (gameId === loadedGameId && ActiveTV) return;
    loadFailed = false;
    try {
      const component = await loader();
      if (gen === loadGeneration && gameId === selectedGameId) {
        ActiveTV = component;
        loadedGameId = gameId;
      }
    } catch (err) {
      console.error("[ViewerGameScreen] failed to load game chunk", gameId, err);
      if (gen !== loadGeneration || gameId !== selectedGameId) return;
      const reloaded = await tryReloadForChunkError({ mode: "auto" });
      if (reloaded) return;
      if (gen !== loadGeneration || gameId !== selectedGameId) return;
      // A TV has no one at the controls: retry on its own.
      ActiveTV = null;
      loadFailed = true;
      retryTimer = setTimeout(() => { void loadTvComponent(selectedGameId); }, 3000);
    }
  }

  // Bracket-capable games render the shared fixed-tree BracketTV alongside
  // their game-specific live-action TV (§3.6). The bracket panel is driven
  // entirely by `state.bracket` (Schema-driven, no room.send).
  const BRACKET_CAPABLE = new Set([
    // registry-03-tap-speed draws its own left/right tree (TapSpeedBracketTree).
    "registry-19-shave-the-yak",
    "registry-17-fire-match-blow-shake",
    "registry-14-dont-get-caught",
  ]);
  $: showBracketPanel = BRACKET_CAPABLE.has(selectedGameId) && !!state.bracket && state.bracket.totalWaves > 0;

  onDestroy(() => {
    if (retryTimer) clearTimeout(retryTimer);
  });
</script>

<div class="relative flex-1 flex min-h-0">
{#if hasTvComponent}
  {#if ActiveTV && loadedGameId === selectedGameId}
    <svelte:component this={ActiveTV} {room} {state} on:musictrackchange />
  {:else}
    <div class="flex-1 flex flex-col items-center justify-center gap-4" data-testid="tv-game-loading" aria-live="polite">
      <span class="spinner" aria-hidden="true"></span>
      <p class="text-app-muted" style="font-size: clamp(1rem, 2.4vh, 1.5rem)">
        {loadFailed ? "Having trouble loading the game — retrying…" : "Loading game…"}
      </p>
    </div>
  {/if}
{:else}
  <!-- A game with no TV component of its own: a neutral card, not a HUD. -->
  <div class="flex-1 flex flex-col items-center justify-center gap-3 text-center" data-testid="tv-game-no-component">
    <p class="display-title" style="font-size: clamp(2rem, 7vh, 4rem)">Game on!</p>
    <p class="text-app-muted" style="font-size: clamp(1rem, 2.4vh, 1.5rem)">Follow along on your phones.</p>
    <p class="text-app-dim" style="font-size: clamp(0.85rem, 1.8vh, 1.1rem)">{getRoundProgressLabel(state)}</p>
  </div>
{/if}

<!-- Shared fixed-tree bracket panel for bracket-capable games (§3.6); it
     reads `state.bracket` directly (Schema-driven). It is a sidebar in the
     row, not an overlay: floating over the game it covered the timer bar and
     a player's tap box in Tap Speed, and Don't Get Caught's HUD. -->
{#if showBracketPanel}
  <!-- mt-16 keeps its header (and the wave count) clear of the TV's
       floating theme/close buttons, which reappear on every interaction. -->
  <div
    class="mx-2 mb-2 mt-16 w-[min(20rem,26vw)] max-h-[calc(100%-4.5rem)] flex-none self-start overflow-hidden rounded-xl bg-app-overlay backdrop-blur shadow-2xl border border-app"
    data-testid="bracket-tv-panel"
  >
    <BracketTV {state} />
  </div>
{/if}
</div>
