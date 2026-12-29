<script lang="ts">
  /**
   * Phone in-game screen — routes to the correct game component
   * based on state.selectedGame via the player game registry (M2).
   *
   * Every game ships its own phone component; a game without one gets a
   * neutral "watch the TV" card here rather than another game's controls.
   */
  import type { Room } from "colyseus.js";
  import type { RoomState, PlayerState } from "../../../../shared/types";
  import { getPlayerGameLoader, hasPlayerGameComponent, type GameComponent } from "../../games/player/registry";
  import { tryReloadForChunkError } from "../../lib/chunkReload";
  import PlayerIcon from "../../components/PlayerIcon.svelte";

  export let room: Room;
  export let state: RoomState;
  export let me: PlayerState | undefined;
  export let myId: string;

  // The no-component card still shows who you are.
  $: player = me ?? state.players.get(myId);

  // ── Game routing via registry (2.12: lazy-loaded) ─────────────────
  // CLI-27: key everything off the primitive game id so a server patch (which
  // reassigns `state`) doesn't re-run the loader.
  $: selectedGameId = state.selectedGame ?? "";
  $: hasComponent = hasPlayerGameComponent(selectedGameId);

  let ActiveComponent: GameComponent | null = null;
  let loadedGameId = "";
  let loadFailed = false;
  let loadGeneration = 0;
  $: void loadGameComponent(selectedGameId);

  /** Dynamically load the active game's component; guard against the game
   * changing while an older import is still in flight. */
  async function loadGameComponent(gameId: string, manualRetry = false) {
    const gen = ++loadGeneration;
    const loader = getPlayerGameLoader(gameId);
    if (!loader) {
      ActiveComponent = null;
      loadedGameId = "";
      loadFailed = false;
      return;
    }
    if (!manualRetry && gameId === loadedGameId && ActiveComponent) return;
    loadFailed = false;
    const startedAt = Date.now();
    try {
      const component = await loader();
      if (gen === loadGeneration && gameId === selectedGameId) {
        ActiveComponent = component;
        loadedGameId = gameId;
      }
    } catch (err) {
      console.error("[GameScreen] failed to load game chunk", gameId, err);
      if (gen !== loadGeneration || gameId !== selectedGameId) return;
      // Stale deploy (404 on old chunk hash) or Safari/WebKit cached failed
      // module-map entry: retrying the same import() cannot recover, so reload
      // once when the server is reachable. App.svelte's sessionStorage state
      // automatically rejoins the room and live round.
      const reloaded = await tryReloadForChunkError({ mode: manualRetry ? "manual" : "auto" });
      if (reloaded) return;
      // On a manual retry while still offline, keep the spinner visible briefly
      // so the tap gives clear feedback instead of looking unresponsive.
      if (manualRetry) {
        const remaining = 250 - (Date.now() - startedAt);
        if (remaining > 0) await new Promise((r) => setTimeout(r, remaining));
      }
      if (gen === loadGeneration && gameId === selectedGameId) {
        ActiveComponent = null;
        loadFailed = true;
      }
    }
  }

  function retryLoad() {
    loadedGameId = "";
    void loadGameComponent(selectedGameId, true);
  }
</script>

{#if player?.sittingOut}
  <!-- RES-02: back after a drop. The server ignores this phone's game input
       until the next round, so show that instead of controls that do nothing. -->
  <div class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center" data-testid="game-sitting-out" aria-live="polite">
    <PlayerIcon {player} size={56} />
    <p class="text-lg font-bold text-app-primary">You're back!</p>
    <p class="text-sm text-app-muted max-w-xs">
      Your score is safe. You'll jump in when the next round starts — watch the TV until then.
    </p>
    <p class="text-xs text-app-faint max-w-xs">Games with fixed teams or a knockout bracket bring you back for the next game.</p>
  </div>
{:else if hasComponent}
  {#if ActiveComponent && loadedGameId === selectedGameId}
    <svelte:component this={ActiveComponent} {room} {state} {me} />
  {:else if loadFailed}
    <div class="flex-1 flex flex-col items-center justify-center gap-4 p-6 text-center" data-testid="game-load-error">
      <p class="text-lg font-bold text-app-primary">Couldn't load this game</p>
      <p class="text-sm text-app-muted max-w-xs">Check your connection, then try again.</p>
      <button type="button" class="btn btn-primary" on:click={retryLoad}>Try again</button>
    </div>
  {:else}
    <div class="flex-1 flex flex-col items-center justify-center gap-3" data-testid="game-loading" aria-live="polite">
      <span class="spinner" aria-hidden="true"></span>
      <p class="text-sm text-app-muted">Loading game…</p>
    </div>
  {/if}
{:else}
  <!-- A game with no phone component of its own: a neutral card. -->
  <div class="flex-1 flex flex-col items-center justify-center gap-3 p-6 text-center" data-testid="game-no-component">
    {#if player}<PlayerIcon {player} size={56} />{/if}
    <p class="text-lg font-bold text-app-primary">You're in!</p>
    <p class="text-sm text-app-muted max-w-xs">Watch the TV.</p>
  </div>
{/if}
