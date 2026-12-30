<script lang="ts">
  /**
   * Viewer LobbyScreen — display-only lobby for TV/projector.
   *
   * 2026 refresh:
   *   - UI-03: a join hero with the room code, the URL to open and a QR code
   *     that deep-links phones straight into the join form (`?join=CODE`);
   *   - UI-04: sized in viewport units and laid out as rows that never exceed
   *     the screen, so 1280×720 TV browsers show everything (the player list
   *     scrolls inside its panel instead of pushing the code off-screen).
   *
   * All controls (setup wizard, game selection, start) are on the host
   * player's phone; this component never sends messages.
   */
  import type { RoomState } from "../../../../shared/types";
  import { GAME_REGISTRY } from "../../../../shared/types";
  import { afterUpdate } from "svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import { activityChip, colorBlindChip, locationChip } from "../../lib/roomSetupChips";
  import JoinQrCode from "../../components/JoinQrCode.svelte";
  import { buildJoinUrl, displayUrl, getPublicAppUrl } from "../../lib/joinUrl";
  import { getGameCardTheme } from "../../lib/gameCardThemes";

  export let state: RoomState;

  $: setupStep = state.setupStep ?? 0;
  $: setupDone = setupStep >= 5;
  $: selectedGameMeta = GAME_REGISTRY.find((g) => g.id === state.selectedGame);
  $: selectedTheme = selectedGameMeta ? getGameCardTheme(selectedGameMeta.id) : null;
  $: players = [...state.players.values()];
  $: connectedPlayers = players.filter((p) => p.isConnected);
  $: allPlayersReady = connectedPlayers.every((p) => p.isReady || p.id === state.hostSessionId);
  $: readyCount = connectedPlayers.filter((p) => p.isReady || p.id === state.hostSessionId).length;
  $: micReadyCount = connectedPlayers.filter((p) => p.micPermission === "granted").length;
  $: motionReadyCount = connectedPlayers.filter((p) => p.motionPermission === "granted").length;
  $: densePlayerList = players.length >= 9;

  // A TV can't scroll: show the rows that fit and end with "+N more" (with
  // 16 players the list used to hide the last few in a scroll box).
  let listEl: HTMLUListElement | undefined;
  let listH = 0;
  let rowH = 0;
  let viewportH = 0;
  afterUpdate(() => {
    const h = (listEl?.firstElementChild as HTMLElement | null)?.offsetHeight ?? 0;
    if (h > 0 && h !== rowH) rowH = h;
  });
  $: rowGap = viewportH * 0.009; // .player-list gap: 0.9vh
  $: playerCols = densePlayerList ? 2 : 1;
  $: rowsFit = listH > 0 && rowH > 0 ? Math.max(1, Math.floor((listH + rowGap) / (rowH + rowGap))) : Infinity;
  $: playerCapacity = rowsFit === Infinity ? players.length : rowsFit * playerCols;
  $: shownPlayers = players.length > playerCapacity ? players.slice(0, Math.max(1, playerCapacity - 1)) : players;
  $: hiddenPlayers = players.length - shownPlayers.length;

  $: joinUrl = buildJoinUrl(state.roomCode);
  $: appUrl = getPublicAppUrl();

  const SETUP_LABELS: Record<number, string> = {
    1: "Choosing where everyone is playing…",
    2: "Choosing how active the games are…",
    3: "Choosing the display setup…",
    4: "Choosing color-blind filter…",
  };
</script>

<div class="tv-lobby" class:is-setup={!setupDone}>
  <!-- ── Join hero ─────────────────────────────────────────────────── -->
  <section class="join-hero panel" aria-label="How to join">
    <div class="join-steps">
      <p class="eyebrow">Join on your phone</p>
      <ol class="mt-[1.2vh] space-y-[0.9vh]">
        <li><span class="step-num">1</span>
          {#if appUrl}Open <strong class="text-app-primary">{displayUrl(appUrl)}</strong>{:else}Open the Gamma app{/if}
        </li>
        <li><span class="step-num">2</span> Tap <strong class="text-app-primary">Join a room</strong></li>
        <li><span class="step-num">3</span> Enter the code</li>
      </ol>
    </div>

    <div class="join-code">
      <p class="eyebrow">Room code</p>
      <p class="code wordmark" data-testid="room-code">{state.roomCode}</p>
    </div>

    {#if joinUrl}
      <div class="join-qr">
        <JoinQrCode value={joinUrl} size={160} label={`Scan to join room ${state.roomCode}`} />
        <p class="mt-[0.8vh] text-center text-[clamp(0.75rem,1.6vh,0.95rem)] font-semibold text-app-muted">Scan to join</p>
      </div>
    {/if}
  </section>

  {#if !setupDone}
    <!-- ── Setup in progress ───────────────────────────────────────── -->
    <section class="panel setup-panel" aria-live="polite">
      <span class="spinner" aria-hidden="true"></span>
      <div>
        <p class="text-[clamp(1.25rem,3.2vh,2rem)] font-extrabold text-app-primary">The host is setting up</p>
        <p class="mt-1 text-[clamp(0.9rem,2vh,1.2rem)] text-app-muted">{SETUP_LABELS[setupStep] ?? "Configuring the session on their phone…"}</p>
      </div>
      <p class="ml-auto text-[clamp(0.9rem,2vh,1.2rem)] font-semibold text-app-secondary">{connectedPlayers.length} {connectedPlayers.length === 1 ? "player" : "players"} here</p>
    </section>
  {:else}
    <!-- ── Lobby: players | game ───────────────────────────────────── -->
    <div class="lobby-grid">
      <section class="panel players-panel" aria-labelledby="tv-players-heading">
        <header class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <h2 id="tv-players-heading" class="panel-title whitespace-nowrap">Players <span class="text-app-muted">({players.length})</span></h2>
          <span class="flex flex-wrap justify-end gap-1.5">
            {#each [locationChip(state.locationMode), activityChip(state.activityLevel)] as chip (chip.icon)}
              <span class="chip"><Icon name={chip.icon} class="chip-icon" />{chip.label}</span>
            {/each}
            {#if state.colorBlindFilter}
              {@const cbChip = colorBlindChip(true)}
              <span class="chip"><Icon name={cbChip.icon} class="chip-icon" />{cbChip.label}</span>
            {/if}
            {#if state.gameConfig.relaxedTimers}
              <span class="chip chip-accent"><Icon name="timer" class="chip-icon" />Relaxed 1.5×</span>
            {/if}
            <span class="chip"><Icon name="mic" class="chip-icon" />Mic {micReadyCount}/{connectedPlayers.length}</span>
            <span class="chip"><Icon name="motion" class="chip-icon" />Motion {motionReadyCount}/{connectedPlayers.length}</span>
          </span>
        </header>
        <ul class="player-list" class:dense={densePlayerList} data-testid="player-list" bind:this={listEl} bind:clientHeight={listH}>
          {#each shownPlayers as player (player.id)}
            <li class="player-row" class:is-away={!player.isConnected}>
              <PlayerIcon {player} size={densePlayerList ? 30 : 38} />
              <span class="flex-1 truncate font-semibold text-app-primary">{player.name}</span>
              {#if player.id === state.hostSessionId}
                <span class="chip chip-accent"><Icon name="crown" class="chip-icon" />Host</span>
              {:else if !player.isConnected}
                <span class="chip">Reconnecting…</span>
              {:else if player.isReady}
                <span class="chip chip-success">Ready</span>
              {:else}
                <span class="text-[clamp(0.75rem,1.6vh,0.95rem)] font-semibold text-app-faint">Waiting…</span>
              {/if}
            </li>
          {/each}
          {#if hiddenPlayers > 0}
            <li class="player-row justify-center font-semibold text-app-muted">+{hiddenPlayers} more</li>
          {/if}
          {#if players.length === 0}
            <li class="py-6 text-center text-app-muted">No players yet — scan the code to jump in!</li>
          {/if}
        </ul>
      </section>

      <section class="panel game-panel" aria-live="polite" style={selectedTheme ? `--game-accent: ${selectedTheme.accent}` : ""}>
        {#if selectedGameMeta && selectedTheme}
          <div class="game-art" style="--art-bg: {selectedTheme.bg}; --art-bg-light: {selectedTheme.bgLight}">
            <span class="eyebrow !text-white/80">Up next</span>
            <p class="game-title">{selectedGameMeta.label}</p>
          </div>
          <div class="flex flex-1 flex-col justify-between gap-[1.5vh] p-[2.2vh]">
            <p class="text-[clamp(0.95rem,2.1vh,1.25rem)] leading-relaxed text-app-secondary">{selectedGameMeta.description}</p>
            <div class="flex items-center gap-3">
              {#if allPlayersReady && connectedPlayers.length >= 1}
                <span class="status-dot is-ready" aria-hidden="true"></span>
                <p class="text-[clamp(1rem,2.4vh,1.4rem)] font-bold text-app-primary">Everyone's ready — waiting for the host to start</p>
              {:else}
                <span class="status-dot is-away" aria-hidden="true"></span>
                <p class="text-[clamp(1rem,2.4vh,1.4rem)] font-bold text-app-primary">{readyCount}/{connectedPlayers.length} ready</p>
              {/if}
            </div>
          </div>
        {:else}
          <div class="flex flex-1 flex-col items-center justify-center gap-[1.5vh] p-[3vh] text-center">
            <IconTile name="dice" size="clamp(4.5rem, 12vh, 7rem)" />
            <p class="text-[clamp(1.25rem,3.2vh,2rem)] font-extrabold text-app-primary">The host is picking a game</p>
            <p class="max-w-md text-[clamp(0.9rem,2vh,1.15rem)] text-app-muted">Ready up on your phone while you wait.</p>
          </div>
        {/if}
      </section>
    </div>
  {/if}
</div>

<svelte:window bind:innerHeight={viewportH} />

<style>
  .tv-lobby {
    position: relative;
    z-index: 10;
    flex: 1;
    min-height: 0;
    display: grid;
    grid-template-rows: auto minmax(0, 1fr);
    gap: 2.4vh;
    width: 100%;
    max-width: 1600px;
    margin: 0 auto;
    padding: max(9vh, 4.5rem) 4vw 3vh;
  }
  .tv-lobby.is-setup { grid-template-rows: auto auto; align-content: center; }

  .join-hero {
    display: grid;
    grid-template-columns: 1fr auto 1fr;
    align-items: center;
    gap: 3vw;
    padding: 2.4vh 2.5vw;
  }
  .join-steps ol { list-style: none; padding: 0; margin: 0; }
  .join-steps li {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    font-size: clamp(0.95rem, 2.2vh, 1.35rem);
    color: var(--text-secondary);
  }
  .step-num {
    flex: none;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: clamp(1.5rem, 3.4vh, 2.1rem);
    height: clamp(1.5rem, 3.4vh, 2.1rem);
    border-radius: 999px;
    background: var(--accent-glow);
    color: var(--accent-text);
    font-weight: 800;
    font-size: 0.85em;
  }

  .join-code { text-align: center; }
  .code {
    font-size: clamp(3.5rem, 14vh, 9.5rem);
    line-height: 0.95;
    letter-spacing: 0.16em;
    margin-right: -0.16em;
    background-image: var(--brand-gradient);
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    filter: drop-shadow(0 6px 24px var(--accent-glow-strong));
  }

  .join-qr { justify-self: end; }
  .join-qr :global(svg) { width: clamp(96px, 19vh, 180px); height: auto; }

  .setup-panel {
    display: flex;
    align-items: center;
    gap: 1.5rem;
    padding: 3vh 2.5vw;
  }

  .lobby-grid {
    display: grid;
    grid-template-columns: 1.15fr 1fr;
    gap: 2vw;
    min-height: 0;
  }

  .players-panel {
    display: flex;
    flex-direction: column;
    gap: 1.6vh;
    min-height: 0;
    padding: 2.2vh 1.6vw;
  }
  .panel-title { font-size: clamp(1.05rem, 2.6vh, 1.5rem); font-weight: 800; color: var(--text-primary); }

  .player-list {
    display: grid;
    gap: 0.9vh;
    align-content: start;
    min-height: 0;
    flex: 1;
    overflow: hidden;
    padding-right: 0.25rem;
    font-size: clamp(0.95rem, 2.2vh, 1.3rem);
  }
  .player-list.dense { grid-template-columns: 1fr 1fr; font-size: clamp(0.85rem, 1.9vh, 1.1rem); }
  .player-row {
    display: flex;
    align-items: center;
    gap: 0.75rem;
    min-width: 0;
    padding: 0.9vh 0.9rem;
    border-radius: var(--radius-md);
    background: var(--bg-surface-alt);
  }
  .player-row.is-away { opacity: 0.6; }

  .game-panel {
    display: flex;
    flex-direction: column;
    min-height: 0;
    overflow: hidden;
    padding: 0;
  }
  .game-art {
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    gap: 0.4vh;
    min-height: 16vh;
    padding: 2.2vh;
    border-bottom: 1px solid var(--border-default);
    /* Fade under the title so it reads on any backdrop. */
    background: linear-gradient(to top, rgba(0, 0, 0, 0.5), transparent 80%), var(--art-bg);
  }
  :global(.light) .game-art {
    background: linear-gradient(to top, rgba(0, 0, 0, 0.42), transparent 80%), var(--art-bg-light);
  }
  :global(.light) .game-title { color: #fff; }
  .game-title {
    font-size: clamp(1.6rem, 5vh, 3.2rem);
    font-weight: 800;
    line-height: 1.05;
    color: var(--game-accent);
    text-shadow: 0 2px 18px rgba(0, 0, 0, 0.45);
  }

  @media (max-aspect-ratio: 4/3) {
    .join-hero { grid-template-columns: 1fr auto; }
    .join-steps { display: none; }
  }
  /* Stack the panels only on a screen taller than it is wide: stacked on a
     4:3 TV or projector, each got half the height and three players
     already overflowed the list. */
  @media (max-aspect-ratio: 1/1) {
    .lobby-grid { grid-template-columns: 1fr; }
  }
</style>
