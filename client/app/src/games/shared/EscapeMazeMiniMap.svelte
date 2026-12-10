<script lang="ts">
  /**
   * EscapeMazeMiniMap.svelte — the phone's close-up map for Escape Maze.
   *
   * Three views:
   * - Classic (P2): a window of the maze (about 11 tiles across) centred on
   *   your own runner, kept inside the maze's edges. Walls, the exit (or a
   *   gold pointer at the edge when it's off-screen), your disc in your TV
   *   colour, and everyone else as small dim dots.
   * - Fog round (`seen` set): the same window, but only the tiles you have
   *   explored are drawn; the rest is fog with a soft edge, and a lantern
   *   glow around you dims what you saw earlier. Other runners only show on
   *   ground you've explored. The exit still glows through the fog.
   * - Map piece (`section` set, team fog round): your quarter of the real
   *   map, fitted to the box. Your team's runner shows when it's on your
   *   piece; otherwise an arrow on the edge points to where it is.
   *
   * Display-only. Redraws on demand (a move, a resize, a new maze, new
   * explored tiles) and only animates while your runner glides to a tile.
   */
  import { onDestroy } from "svelte";
  import {
    MAZE_ART,
    composeFog,
    drawCanvasIcon,
    easeOutCubic,
    paintExit,
    paintFogTexture,
    paintMazeLayer,
    paintRunnerDisc,
    prefersReducedMotion,
    writeFogMask,
    type MazeLayout,
    type MazeSection,
    type RunnerColor,
  } from "./escapeMaze";

  export let maze: MazeLayout | null = null;
  /** Your runner's tile (or your team's), or null before the first position arrives. */
  export let me: { x: number; y: number } | null = null;
  export let meColor: RunnerColor;
  export let others: Array<{ x: number; y: number; color: RunnerColor }> = [];
  /** Roughly how many tiles fit across the map. */
  export let tilesAcross = 11;
  /** Fog round: the tiles you've explored (1 = seen). Null = no fog. */
  export let seen: Uint8Array | null = null;
  /** Bump when `seen` changes (it's mutated in place). */
  export let seenVersion = 0;
  /** Team fog round: show this fixed quarter of the maze instead of following you. */
  export let section: MazeSection | null = null;
  export let testId = "maze-minimap";

  const TWEEN_MS = 130;
  const FLASH_MS = 280;
  const reduced = prefersReducedMotion();
  const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;

  let canvas: HTMLCanvasElement;
  let cssW = 0;
  let cssH = 0;

  let layer: HTMLCanvasElement | null = null;
  let layerMaze: MazeLayout | null = null;
  let layerTs = 0;

  // Fog (fog round, own view): texture + 1-px-per-tile mask → composed layer.
  let fogTexture: HTMLCanvasElement | null = null;
  let fogMask: HTMLCanvasElement | null = null;
  let fogLayer: HTMLCanvasElement | null = null;
  let fogKey = "";

  $: fogOn = !!(maze && maze.variant === "fog" && seen && !section);
  $: ts = cssW > 0 && cssH > 0
    ? section
      ? Math.max(6, Math.floor(Math.min(cssW / section.w, cssH / section.h)))
      : Math.max(16, Math.min(38, Math.floor(cssW / tilesAcross)))
    : 0;
  $: if (maze && ts > 0) ensureLayer(maze, ts);
  // seenVersion bumps when new tiles are seen: listing it re-runs this statement.
  $: if (fogOn && maze && seen && ts > 0 && seenVersion >= 0) ensureFog(maze, seen, ts);

  function ensureLayer(m: MazeLayout, size: number) {
    if (layer && layerMaze === m && layerTs === size) return;
    if (layerMaze !== m) hasPos = false;
    const c = document.createElement("canvas");
    c.width = Math.ceil(m.width * size * dpr);
    c.height = Math.ceil(m.height * size * dpr);
    const lctx = c.getContext("2d");
    if (!lctx) return;
    lctx.scale(dpr, dpr);
    paintMazeLayer(lctx, m, size);
    layer = c;
    layerMaze = m;
    layerTs = size;
    request();
  }

  function ensureFog(m: MazeLayout, mask: Uint8Array, size: number) {
    const w = m.width * size;
    const h = m.height * size;
    const key = `${m.width}x${m.height}@${size}`;
    if (!fogTexture || !fogLayer || fogKey !== key) {
      fogTexture = document.createElement("canvas");
      fogTexture.width = w;
      fogTexture.height = h;
      const tctx = fogTexture.getContext("2d");
      if (!tctx) return;
      paintFogTexture(tctx, w, h, size);
      fogLayer = document.createElement("canvas");
      fogLayer.width = w;
      fogLayer.height = h;
      fogMask = document.createElement("canvas");
      fogKey = key;
    }
    if (!fogMask) return;
    writeFogMask(fogMask, m.width, m.height, (i) => (mask[i] ? 0 : 1));
    const fctx = fogLayer.getContext("2d");
    if (fctx) composeFog(fctx, fogTexture, fogMask, w, h);
    request();
  }

  // ── Your runner's glide ─────────────────────────────────────────────────
  let hasPos = false;
  let fromX = 0;
  let fromY = 0;
  let toX = 0;
  let toY = 0;
  let t0 = 0;
  let flashAt = -Infinity;

  $: onMe(me);
  function onMe(p: { x: number; y: number } | null) {
    if (!p) return;
    const now = performance.now();
    if (!hasPos) {
      fromX = toX = p.x;
      fromY = toY = p.y;
      t0 = now - TWEEN_MS;
      hasPos = true;
    } else if (p.x !== toX || p.y !== toY) {
      const cur = current(now);
      fromX = cur.x;
      fromY = cur.y;
      toX = p.x;
      toY = p.y;
      t0 = now;
      flashAt = now;
    }
    request();
  }

  function current(now: number) {
    const t = reduced ? 1 : easeOutCubic((now - t0) / TWEEN_MS);
    return { x: fromX + (toX - fromX) * t, y: fromY + (toY - fromY) * t };
  }

  // Redraw whenever any of these change.
  $: {
    void [others, meColor, cssW, cssH, section, seenVersion];
    request();
  }

  // ── Drawing ─────────────────────────────────────────────────────────────
  let raf = 0;
  function request() {
    if (raf || typeof requestAnimationFrame === "undefined") return;
    raf = requestAnimationFrame(draw);
  }

  function inSection(x: number, y: number, s: MazeSection): boolean {
    return x >= s.x && x < s.x + s.w && y >= s.y && y < s.y + s.h;
  }

  function draw(now: number) {
    raf = 0;
    if (!canvas || !maze || !layer || ts <= 0 || cssW <= 0 || cssH <= 0) return;
    const W = Math.round(cssW * dpr);
    const H = Math.round(cssH * dpr);
    if (canvas.width !== W || canvas.height !== H) {
      canvas.width = W;
      canvas.height = H;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = MAZE_ART.floor;
    ctx.fillRect(0, 0, cssW, cssH);

    const pos = hasPos ? current(now) : { x: maze.startX, y: maze.startY };
    const mazeW = maze.width * ts;
    const mazeH = maze.height * ts;
    let camX: number;
    let camY: number;
    if (section) {
      // Fixed camera: the piece, centred in the box, clipped to the piece.
      camX = section.x * ts - (cssW - section.w * ts) / 2;
      camY = section.y * ts - (cssH - section.h * ts) / 2;
      ctx.save();
      ctx.beginPath();
      ctx.rect(section.x * ts - camX, section.y * ts - camY, section.w * ts, section.h * ts);
      ctx.clip();
    } else {
      camX = mazeW <= cssW ? (mazeW - cssW) / 2 : clamp((pos.x + 0.5) * ts - cssW / 2, 0, mazeW - cssW);
      camY = mazeH <= cssH ? (mazeH - cssH) / 2 : clamp((pos.y + 0.5) * ts - cssH / 2, 0, mazeH - cssH);
    }
    ctx.drawImage(layer, -camX, -camY, mazeW, mazeH);

    const mx = (pos.x + 0.5) * ts - camX;
    const my = (pos.y + 0.5) * ts - camY;

    if (fogOn && fogLayer && maze) {
      ctx.drawImage(fogLayer, -camX, -camY, mazeW, mazeH);
      // Lantern: what you see right now is bright; what you saw earlier dims.
      if (hasPos) {
        const inner = Math.max(ts, (maze.vision - 0.5) * ts);
        const g = ctx.createRadialGradient(mx, my, inner, mx, my, inner + ts * 2.5);
        g.addColorStop(0, "rgba(4,7,14,0)");
        g.addColorStop(1, "rgba(4,7,14,0.5)");
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, cssW, cssH);
      }
    }

    // Exit (glows through the fog), or a pointer to it at the edge.
    const ex = (maze.exitX + 0.5) * ts - camX;
    const ey = (maze.exitY + 0.5) * ts - camY;
    const inset = 18;
    if (section) {
      if (inSection(maze.exitX, maze.exitY, section)) paintExit(ctx, ex, ey, ts, 0.5);
    } else if (ex >= -ts / 2 && ex <= cssW + ts / 2 && ey >= -ts / 2 && ey <= cssH + ts / 2) {
      paintExit(ctx, ex, ey, ts, 0.5);
    } else {
      drawExitPointer(ctx, ex, ey, inset);
    }

    // Everyone else: small, dim — and in the fog only on ground you've seen.
    ctx.globalAlpha = 0.55;
    for (const o of others) {
      if (fogOn && seen && !seen[o.y * maze.width + o.x]) continue;
      if (section && !inSection(o.x, o.y, section)) continue;
      ctx.beginPath();
      ctx.arc((o.x + 0.5) * ts - camX, (o.y + 0.5) * ts - camY, ts * 0.17, 0, Math.PI * 2);
      ctx.fillStyle = o.color.fill;
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    let animating = false;
    const onPiece = !section || inSection(Math.round(pos.x), Math.round(pos.y), section);
    if (hasPos && onPiece) {
      const r = ts * 0.4;
      const f = (now - flashAt) / FLASH_MS;
      if (!reduced && f >= 0 && f < 1) {
        ctx.beginPath();
        ctx.arc(mx, my, r * (1 + 0.9 * easeOutCubic(f)), 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(255,255,255,${0.85 * (1 - f)})`;
        ctx.lineWidth = 3;
        ctx.stroke();
        animating = true;
      }
      paintRunnerDisc(ctx, mx, my, r, meColor, "", Math.max(2, ts * 0.1));
      if (!reduced && now - t0 < TWEEN_MS) animating = true;
    }

    if (section) {
      ctx.restore();
      // The piece's outline, and where the runner is when it's off the piece.
      ctx.strokeStyle = "rgba(255,255,255,0.35)";
      ctx.lineWidth = 2;
      ctx.strokeRect(section.x * ts - camX + 1, section.y * ts - camY + 1, section.w * ts - 2, section.h * ts - 2);
      if (hasPos && !onPiece) drawRunnerPointer(ctx, mx, my, inset);
    }

    if (animating) request();
  }

  /** An arrow on the box edge pointing from the centre towards (tx, ty). */
  function edgePoint(tx: number, ty: number, inset: number) {
    const cx = cssW / 2;
    const cy = cssH / 2;
    const dx = tx - cx;
    const dy = ty - cy;
    const scale = Math.min(
      dx === 0 ? Infinity : (cssW / 2 - inset) / Math.abs(dx),
      dy === 0 ? Infinity : (cssH / 2 - inset) / Math.abs(dy),
    );
    return { px: cx + dx * scale, py: cy + dy * scale, angle: Math.atan2(dy, dx) };
  }

  function drawArrowHead(ctx: CanvasRenderingContext2D, px: number, py: number, angle: number, fill: string) {
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.moveTo(15, 0);
    ctx.lineTo(4, -8);
    ctx.lineTo(4, 8);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    ctx.restore();
  }

  function drawExitPointer(ctx: CanvasRenderingContext2D, ex: number, ey: number, inset: number) {
    const { px, py, angle } = edgePoint(ex, ey, inset);
    drawArrowHead(ctx, px, py, angle, MAZE_ART.exitPad);
    ctx.beginPath();
    ctx.arc(px, py, 12, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(20,16,31,0.9)";
    ctx.fill();
    ctx.strokeStyle = MAZE_ART.exitPad;
    ctx.lineWidth = 2;
    ctx.stroke();
    drawCanvasIcon(ctx, "flag", px + 1, py, 17);
  }

  function drawRunnerPointer(ctx: CanvasRenderingContext2D, rx: number, ry: number, inset: number) {
    const { px, py, angle } = edgePoint(rx, ry, inset);
    drawArrowHead(ctx, px, py, angle, meColor.fill);
    paintRunnerDisc(ctx, px, py, 9, meColor, "", 2);
  }

  function clamp(v: number, lo: number, hi: number) {
    return Math.min(hi, Math.max(lo, v));
  }

  onDestroy(() => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    layer = null;
    fogLayer = null;
    fogTexture = null;
    fogMask = null;
  });
</script>

<div class="minimap" class:fog={fogOn} bind:clientWidth={cssW} bind:clientHeight={cssH} data-testid={testId}>
  <canvas bind:this={canvas} style="width:{cssW}px;height:{cssH}px" aria-hidden="true"></canvas>
</div>

<style>
  .minimap {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    border-radius: 1rem;
    background: #0b1322;
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.08), 0 8px 24px rgba(0, 0, 0, 0.25);
  }
  .minimap.fog {
    background: #1a2233;
  }
  canvas {
    position: absolute;
    inset: 0;
    display: block;
  }
</style>
