<script lang="ts">
  /**
   * EscapeMazeMiniMap.svelte — the phone's close-up map for Escape Maze
   * (P2): a window of the maze (about 11 tiles across) centred on your own
   * runner, kept inside the maze's edges. Walls, the exit (or a gold pointer
   * at the edge when it's off-screen), your disc in your TV colour, and
   * everyone else as small dim dots. The TV still shows the whole maze.
   *
   * Display-only. Redraws on demand (a move, a resize, a new maze) and only
   * animates while your runner glides to its new tile.
   */
  import { onDestroy } from "svelte";
  import {
    MAZE_ART,
    drawCanvasIcon,
    easeOutCubic,
    paintExit,
    paintMazeLayer,
    paintRunnerDisc,
    prefersReducedMotion,
    type MazeLayout,
    type RunnerColor,
  } from "./escapeMaze";

  export let maze: MazeLayout | null = null;
  /** Your runner's tile, or null before the first position arrives. */
  export let me: { x: number; y: number } | null = null;
  export let meColor: RunnerColor;
  export let others: Array<{ x: number; y: number; color: RunnerColor }> = [];
  /** Roughly how many tiles fit across the map. */
  export let tilesAcross = 11;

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

  $: ts = cssW > 0 ? Math.max(16, Math.min(38, Math.floor(cssW / tilesAcross))) : 0;
  $: if (maze && ts > 0) ensureLayer(maze, ts);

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
    void [others, meColor, cssW, cssH];
    request();
  }

  // ── Drawing ─────────────────────────────────────────────────────────────
  let raf = 0;
  function request() {
    if (raf || typeof requestAnimationFrame === "undefined") return;
    raf = requestAnimationFrame(draw);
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
    const camX = mazeW <= cssW ? (mazeW - cssW) / 2 : clamp((pos.x + 0.5) * ts - cssW / 2, 0, mazeW - cssW);
    const camY = mazeH <= cssH ? (mazeH - cssH) / 2 : clamp((pos.y + 0.5) * ts - cssH / 2, 0, mazeH - cssH);
    ctx.drawImage(layer, -camX, -camY, mazeW, mazeH);

    // Exit, or a pointer to it at the edge.
    const ex = (maze.exitX + 0.5) * ts - camX;
    const ey = (maze.exitY + 0.5) * ts - camY;
    const inset = 18;
    if (ex >= -ts / 2 && ex <= cssW + ts / 2 && ey >= -ts / 2 && ey <= cssH + ts / 2) {
      paintExit(ctx, ex, ey, ts, 0.5);
    } else {
      drawExitPointer(ctx, ex, ey, inset);
    }

    // Everyone else: small, dim.
    ctx.globalAlpha = 0.55;
    for (const o of others) {
      ctx.beginPath();
      ctx.arc((o.x + 0.5) * ts - camX, (o.y + 0.5) * ts - camY, ts * 0.17, 0, Math.PI * 2);
      ctx.fillStyle = o.color.fill;
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    let animating = false;
    if (hasPos) {
      const mx = (pos.x + 0.5) * ts - camX;
      const my = (pos.y + 0.5) * ts - camY;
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

    if (animating) request();
  }

  function drawExitPointer(ctx: CanvasRenderingContext2D, ex: number, ey: number, inset: number) {
    const cx = cssW / 2;
    const cy = cssH / 2;
    const dx = ex - cx;
    const dy = ey - cy;
    const scale = Math.min(
      dx === 0 ? Infinity : (cssW / 2 - inset) / Math.abs(dx),
      dy === 0 ? Infinity : (cssH / 2 - inset) / Math.abs(dy),
    );
    const px = cx + dx * scale;
    const py = cy + dy * scale;
    const angle = Math.atan2(dy, dx);
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.moveTo(15, 0);
    ctx.lineTo(4, -8);
    ctx.lineTo(4, 8);
    ctx.closePath();
    ctx.fillStyle = MAZE_ART.exitPad;
    ctx.fill();
    ctx.restore();
    ctx.beginPath();
    ctx.arc(px, py, 12, 0, Math.PI * 2);
    ctx.fillStyle = "rgba(20,16,31,0.9)";
    ctx.fill();
    ctx.strokeStyle = MAZE_ART.exitPad;
    ctx.lineWidth = 2;
    ctx.stroke();
    drawCanvasIcon(ctx, "flag", px + 1, py, 17);
  }

  function clamp(v: number, lo: number, hi: number) {
    return Math.min(hi, Math.max(lo, v));
  }

  onDestroy(() => {
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    layer = null;
  });
</script>

<div class="minimap" bind:clientWidth={cssW} bind:clientHeight={cssH} data-testid="maze-minimap">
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
  canvas {
    position: absolute;
    inset: 0;
    display: block;
  }
</style>
