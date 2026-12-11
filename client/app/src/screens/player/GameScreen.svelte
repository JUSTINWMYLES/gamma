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
  $: void loadGameComponent(selectedGameId);

  /** Dynamically load the active game's component; guard against the game
   * changing while an older import is still in flight. */
  async function loadGameComponent(gameId: string) {
    const loader = getPlayerGameLoader(gameId);
    if (!loader) {
      ActiveComponent = null;
      loadedGameId = "";
      loadFailed = false;
      return;
    }
    if (gameId === loadedGameId && ActiveComponent) return;
    loadFailed = false;
    try {
      const component = await loader();
      if (gameId === selectedGameId) {
        ActiveComponent = component;
        loadedGameId = gameId;
      }
    } catch {
      // CLI-08: a failed chunk (flaky network, stale deploy) shows a retry
      // panel instead of silently falling through to the no-component card.
      if (gameId === selectedGameId) {
        ActiveComponent = null;
        loadFailed = true;
      }
    }
  }

  function retryLoad() {
    loadedGameId = "";
    void loadGameComponent(selectedGameId);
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
