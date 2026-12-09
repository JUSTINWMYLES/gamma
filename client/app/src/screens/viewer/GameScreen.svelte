<script lang="ts">
  /**
   * Viewer Game screen — lazy-loads the selected game's TV component from
   * games/viewer/registry.ts (CLI-09).
   *
   * Registry-14 (Don't Get Caught) has no TV component: it renders the tile
   * map, players and guards here on an HTML canvas (top-down view).
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { TILE_SIZE_PX, TILE, getRoundProgressLabel } from "../../../../shared/types";
  import { getViewerGameLoader, type ViewerGameComponent } from "../../games/viewer/registry";
  import BracketTV from "../../games/viewer/BracketTV.svelte";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";

  export let room: Room;
  export let state: RoomState;

  // ── Game routing (CLI-09: TV game screens are lazy-loaded chunks) ──
  // CLI-27: key off the primitive id so a state patch doesn't re-run the loader.
  $: selectedGameId = state.selectedGame ?? "";
  $: hasTvComponent = getViewerGameLoader(selectedGameId) !== null;

  let ActiveTV: ViewerGameComponent | null = null;
  let loadedGameId = "";
  let loadFailed = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  $: void loadTvComponent(selectedGameId);

  async function loadTvComponent(gameId: string) {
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
      if (gameId === selectedGameId) {
        ActiveTV = component;
        loadedGameId = gameId;
      }
    } catch {
      if (gameId !== selectedGameId) return;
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
    "registry-03-tap-speed",
    "registry-19-shave-the-yak",
    "registry-17-fire-match-blow-shake",
    "registry-04-escape-maze",
    "registry-14-dont-get-caught",
  ]);
  $: showBracketPanel = BRACKET_CAPABLE.has(selectedGameId) && !!state.bracket && state.bracket.totalWaves > 0;

  const PLAYER_COLORS = [
    "#6366f1", "#ec4899", "#f59e0b", "#10b981",
    "#3b82f6", "#ef4444", "#8b5cf6", "#14b8a6",
  ];
  // One colour per player, by join order — the same order the map draws in.
  // The HUD used its score-sorted index, so a player's dot stopped matching
  // their marker on the map as soon as the scores diverged.
  $: playerColorById = new Map(
    [...state.players.values()].map((p, i) => [p.id, PLAYER_COLORS[i % PLAYER_COLORS.length]]),
  );

  // A TV can't scroll: the HUD shows as many players as fit, then "+N more"
  // (it was a scroll box that silently hid the rest of a 12-player room).
  const HUD_ROW_H = 32; // 28 px row + 4 px gap
  let hudListH = 0;
  $: hudPlayers = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: hudCapacity = hudListH > 0 ? Math.max(1, Math.floor((hudListH + 4) / HUD_ROW_H)) : hudPlayers.length;
  $: hudShown = hudPlayers.length > hudCapacity ? hudPlayers.slice(0, hudCapacity - 1) : hudPlayers;
  $: hudHidden = hudPlayers.length - hudShown.length;

  let canvas: HTMLCanvasElement;
  let ctx: CanvasRenderingContext2D;
  let animFrame: number;

  // ── Tile rendering ─────────────────────────────────────────────────────
  // Walls are rendered as raised beveled blocks (light top/left highlight,
  // dark bottom/right shadow) so blocked tiles are unmistakable against the
  // dark floor — the old code drew both near-black and obstacles were
  // invisible. Floor tiles get a subtle checkerboard so movement is readable.
  const FLOOR_BASE = "#1e1e2e";
  const FLOOR_ALT = "#222230";
  const WALL_BASE = "#4b5563";
  const WALL_HIGHLIGHT = "#8b98ab";
  const WALL_SHADOW = "#1f2937";
  const BEVEL = Math.max(2, Math.round(TILE_SIZE_PX * 0.08));

  function drawTile(lc: CanvasRenderingContext2D, col: number, row: number, tileId: number): void {
    const x = col * TILE_SIZE_PX;
    const y = row * TILE_SIZE_PX;

    if (tileId === TILE.WALL) {
      // Raised block body
      lc.fillStyle = WALL_BASE;
      lc.fillRect(x, y, TILE_SIZE_PX, TILE_SIZE_PX);
      // Top + left highlight (catch the light)
      lc.fillStyle = WALL_HIGHLIGHT;
      lc.fillRect(x, y, TILE_SIZE_PX, BEVEL);
      lc.fillRect(x, y, BEVEL, TILE_SIZE_PX);
      // Bottom + right shadow (drop the shadow)
      lc.fillStyle = WALL_SHADOW;
      lc.fillRect(x, y + TILE_SIZE_PX - BEVEL, TILE_SIZE_PX, BEVEL);
      lc.fillRect(x + TILE_SIZE_PX - BEVEL, y, BEVEL, TILE_SIZE_PX);
    } else {
      lc.fillStyle = FLOOR_BASE;
      lc.fillRect(x, y, TILE_SIZE_PX, TILE_SIZE_PX);
      if ((col + row) % 2 === 0) {
        lc.fillStyle = FLOOR_ALT;
        lc.fillRect(x, y, TILE_SIZE_PX, TILE_SIZE_PX);
      }
    }
  }

  // C28: cache the parsed tile array — re-parse only when state.mapTiles
  // changes, not every animation frame. The previous code JSON.parse'd the
  // 36×24 array on every rAF tick despite the inline "cached" comment.
  let cachedMapTilesRaw: string | undefined;
  let cachedTiles: number[] = [];
  $: if (state.mapTiles !== cachedMapTilesRaw) {
    cachedMapTilesRaw = state.mapTiles;
    try {
      cachedTiles = JSON.parse(state.mapTiles ?? "[]");
    } catch {
      cachedTiles = [];
    }
  }

  // 2.13: throttle the canvas redraw to ~25 Hz (the server state changes at
  // 20 Hz, so a 60 fps full-canvas reset wasted ~3× the frames), and
  // pre-render the STATIC tile layer to an offscreen canvas — rebuilt only
  // when the tile map (or its dimensions) change.
  const TILE_REDRAW_INTERVAL_MS = 40;
  let lastDrawAt = 0;
  let tileLayerCanvas: HTMLCanvasElement | null = null;

  function rebuildTileLayer(tiles: number[], mapWidth: number, mapHeight: number) {
    const W = mapWidth  * TILE_SIZE_PX;
    const H = mapHeight * TILE_SIZE_PX;

    const layer = document.createElement("canvas");
    layer.width = W;
    layer.height = H;
    const lctx = layer.getContext("2d");
    if (!lctx) return;

    for (let row = 0; row < mapHeight; row++) {
      for (let col = 0; col < mapWidth; col++) {
        drawTile(lctx, col, row, tiles[row * mapWidth + col] ?? TILE.WALL);
      }
    }
    tileLayerCanvas = layer;
  }

  // G14-1: the bare `$: rebuildTileLayer();` had no reactive dependencies, so
  // it ran exactly once (before the first map arrived → an all-wall grid) and
  // never again. Rebuild whenever the parsed tiles or map size change — and
  // only for Don't Get Caught (the only game drawing this canvas).
  let layerTiles: number[] | null = null;
  let layerWidth = 0;
  let layerHeight = 0;
  $: if (isDefaultGame) {
    const w = state.mapWidth || 36;
    const h = state.mapHeight || 24;
    if (cachedTiles !== layerTiles || w !== layerWidth || h !== layerHeight) {
      layerTiles = cachedTiles;
      layerWidth = w;
      layerHeight = h;
      rebuildTileLayer(cachedTiles, w, h);
    }
  }

  // Time remaining — only needed for the default (Don't Get Caught) fallback UI.
  // Derived reactively from server-authoritative timestamps; no setInterval drift.
  $: isDefaultGame = !hasTvComponent;
  $: timeLeft = isDefaultGame
    ? Math.max(0, state.roundDurationSecs - (Date.now() - state.phaseStartedAt) / 1000)
    : 0;

  onMount(() => {
    if (isDefaultGame) {
      ctx = canvas.getContext("2d")!;
      animFrame = requestAnimationFrame(draw);
    }

    return () => {
      cancelAnimationFrame(animFrame);
    };
  });

  onDestroy(() => {
    cancelAnimationFrame(animFrame);
    if (retryTimer) clearTimeout(retryTimer);
  });

  function draw(now = performance.now()) {
    animFrame = requestAnimationFrame(draw);
    if (!ctx) return;

    // 2.13: throttle to ~25 Hz — the server state changes at 20 Hz, so the
    // remaining frames were pure waste.
    if (now - lastDrawAt < TILE_REDRAW_INTERVAL_MS) return;
    lastDrawAt = now;

    const mapWidth  = state.mapWidth  || 36;
    const mapHeight = state.mapHeight || 24;
    const W = mapWidth  * TILE_SIZE_PX;
    const H = mapHeight * TILE_SIZE_PX;

    // Only resize the canvas when the map dimensions change (resizing a canvas
    // clears it and is expensive — it used to run every frame).
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width  = W;
      canvas.height = H;
    }

    // ── Draw tiles from the pre-rendered static layer ──────────────
    if (tileLayerCanvas) {
      ctx.drawImage(tileLayerCanvas, 0, 0);
    } else {
      const tiles = cachedTiles;
      for (let row = 0; row < mapHeight; row++) {
        for (let col = 0; col < mapWidth; col++) {
          drawTile(ctx, col, row, tiles[row * mapWidth + col] ?? TILE.WALL);
        }
      }
    }

    // ── Draw all guards ───────────────────────────────────────────
    // C28: use the reactively-cached parsed tiles for wall-clipping.
    const tiles = cachedTiles;

    const guards = [...(state.guards?.values() ?? [])];
    for (const g of guards) {
      // Guard positions already include +0.5 offset (center of tile),
      // so multiply directly — no extra half-tile offset needed.
      const gx = g.x * TILE_SIZE_PX;
      const gy = g.y * TILE_SIZE_PX;
      const range = 6 * TILE_SIZE_PX;
      const fov = Math.PI / 4;

      // Vision cone — clipped against walls via ray-marching
      const coneColor =
        g.guardMode === "chase"
          ? "rgba(239,68,68,0.18)"
          : g.guardMode === "alert"
          ? "rgba(245,158,11,0.14)"
          : "rgba(99,102,241,0.10)";

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(gx, gy);

      // Cast rays across the cone to clip against walls
      const RAY_STEPS = 40;
      const startAngle = g.facingAngle - fov;
      const endAngle = g.facingAngle + fov;
      for (let r = 0; r <= RAY_STEPS; r++) {
        const angle = startAngle + (endAngle - startAngle) * (r / RAY_STEPS);
        const cosA = Math.cos(angle);
        const sinA = Math.sin(angle);

        // March along ray in small steps, stop at wall or max range
        let rayLen = range;
        const stepSize = TILE_SIZE_PX * 0.5;
        for (let d = stepSize; d <= range; d += stepSize) {
          const checkX = gx + cosA * d;
          const checkY = gy + sinA * d;
          const tCol = Math.floor(checkX / TILE_SIZE_PX);
          const tRow = Math.floor(checkY / TILE_SIZE_PX);
          const tileIdx = tRow * mapWidth + tCol;
          const tileId = tiles[tileIdx] ?? TILE.WALL;
          if (tileId === TILE.WALL || tCol < 0 || tRow < 0 || tCol >= mapWidth || tRow >= mapHeight) {
            rayLen = d;
            break;
          }
        }

        ctx.lineTo(gx + cosA * rayLen, gy + sinA * rayLen);
      }
      ctx.closePath();
      ctx.fillStyle = coneColor;
      ctx.fill();
      ctx.restore();

      // Guard body
      ctx.beginPath();
      ctx.arc(gx, gy, TILE_SIZE_PX * 0.38, 0, Math.PI * 2);
      ctx.fillStyle =
        g.guardMode === "chase" ? "#ef4444" : g.guardMode === "alert" ? "#f59e0b" : "#6366f1";
      ctx.fill();

      // Direction indicator
      ctx.beginPath();
      ctx.moveTo(gx, gy);
      ctx.lineTo(
        gx + Math.cos(g.facingAngle) * TILE_SIZE_PX * 0.5,
        gy + Math.sin(g.facingAngle) * TILE_SIZE_PX * 0.5,
      );
      ctx.strokeStyle = "white";
      ctx.lineWidth = 3;
      ctx.stroke();

      // Guard label
      ctx.fillStyle = "white";
      ctx.font = `bold ${Math.max(9, TILE_SIZE_PX * 0.26)}px monospace`;
      ctx.textAlign = "center";
      ctx.fillText(`G${Number(g.id) + 1}`, gx, gy - TILE_SIZE_PX * 0.55);
    }

    // ── Draw players ──────────────────────────────────────────────
    // Positions/detection come from the registry-14 per-player state map
    // (RoomState.dgcPlayers, keyed by sessionId) — split off the global
    // PlayerState (Q9).
    const players = [...state.players.values()];
    players.forEach((p, i) => {
      if (!p.isConnected && p.isEliminated) return;

      const dgc = state.dgcPlayers?.get(p.id);
      // Benched for this bracket wave (not in any of its heats).
      if (dgc && dgc.x < 0) return;

      // Player positions already include +0.5 offset (center of tile),
      // so multiply directly — no extra half-tile offset needed.
      const px = (dgc?.x ?? 0) * TILE_SIZE_PX;
      const py = (dgc?.y ?? 0) * TILE_SIZE_PX;
      const color = PLAYER_COLORS[i % PLAYER_COLORS.length];

      ctx.save();
      if (p.isEliminated) ctx.globalAlpha = 0.3;

      // Detection ring
      if (dgc?.isDetected && !p.isEliminated) {
        ctx.beginPath();
        ctx.arc(px, py, TILE_SIZE_PX * 0.48, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(239,68,68,${dgc.detectionMeter / 100})`;
        ctx.lineWidth = 4;
        ctx.stroke();
      }

      // Player circle
      ctx.beginPath();
      ctx.arc(px, py, TILE_SIZE_PX * 0.32, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = "white";
      ctx.lineWidth = 2;
      ctx.stroke();

      // Name label
      ctx.fillStyle = "white";
      ctx.font = `bold ${Math.max(8, TILE_SIZE_PX * 0.24)}px sans-serif`;
      ctx.textAlign = "center";
      ctx.fillText(p.name.slice(0, 6), px, py - TILE_SIZE_PX * 0.48);

      ctx.restore();
    });
  }
</script>

<div class="relative flex-1 flex min-h-0">
{#if !isDefaultGame}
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
<div class="flex-1 flex" data-testid="game-screen">
  <!-- Canvas -->
  <div class="flex-1 flex items-center justify-center p-4 overflow-hidden">
    <canvas bind:this={canvas} class="rounded-xl shadow-2xl max-w-full max-h-full" />
  </div>

  <!-- HUD sidebar -->
  <div class="w-56 min-h-0 bg-app-surface-alt p-4 flex flex-col gap-4 flex-shrink-0">
    <!-- Timer -->
    <div class="text-center">
      <p class="text-xs text-app-muted uppercase tracking-widest">Time</p>
      <p
        class="text-4xl font-black font-mono {timeLeft < 10 ? 'text-red-400' : 'text-app-primary'}"
        data-testid="timer"
      >{Math.ceil(timeLeft)}</p>
      <p class="text-xs text-app-muted">{getRoundProgressLabel(state)}</p>
    </div>

    <!-- Player scores -->
    <div class="flex min-h-[4.5rem] flex-1 flex-col">
      <p class="text-xs text-app-muted uppercase tracking-widest mb-2">Players</p>
      <ul class="min-h-0 flex-1 space-y-1 overflow-hidden" bind:clientHeight={hudListH}>
        {#each hudShown as p (p.id)}
          <li
            class="flex h-7 items-center gap-2 rounded px-2
              {p.isEliminated ? 'opacity-40' : ''}"
          >
            <span
              class="w-3 h-3 rounded-full flex-shrink-0"
              style="background:{playerColorById.get(p.id) ?? PLAYER_COLORS[0]}"
            ></span>
            <PlayerIcon player={p} size={20} />
            <span class="flex-1 text-sm truncate">{p.name}</span>
            <span class="text-xs font-mono text-app-secondary">{p.score}</span>
            {#if p.isEliminated}
              <Icon name="close" size="0.9rem" label="Out" />
            {/if}
          </li>
        {/each}
        {#if hudHidden > 0}
          <li class="flex h-7 items-center px-2 text-xs text-app-muted">+{hudHidden} more</li>
        {/if}
      </ul>
    </div>

    <!-- Guards status -->
    <div class="flex-none">
      <p class="text-xs text-app-muted uppercase tracking-widest mb-1">Guards</p>
      {#each [...(state.guards?.values() ?? [])] as g}
        <p class="text-sm font-semibold capitalize
          {g.guardMode === 'chase' ? 'text-red-400' :
           g.guardMode === 'alert' ? 'text-yellow-400' : 'text-green-400'}">
          G{Number(g.id) + 1}: {g.guardMode}
        </p>
      {/each}
    </div>
  </div>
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
