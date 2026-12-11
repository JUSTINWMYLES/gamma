<script lang="ts">
  /**
   * TV game component for "Escape A Maze" (registry-04).
   *
   * Two stacked canvases: a cached maze layer (floor, raised walls, start
   * marker — repainted only for a new maze or a resize) and a live layer
   * (exit glow, runners, escape bursts, recap trails). Runners are sticker
   * discs in each player's server-assigned colour with their initial, glide
   * between tiles, fan out when they share a tile and carry ≥ 14 px name
   * pills. The sidebar has the clock, the escape banner and the scores.
   *
   * Intentionally dark in both themes (`theme-dark`): the maze is one art
   * piece with its sidebar.
   *
   * Fog round ("lights out", the final round): a third canvas between the
   * maze and the live layer covers every tile nobody has explored yet. As
   * `maze_reveal` arrives (everyone's exploration, stitched together) the
   * fog fades off those tiles; at the recap it lifts from the whole maze.
   * The exit glow and the runners stay above the fog.
   *
   * Sounds (escapeMazeFx.ts): the escape chime for live escapes, a low swell
   * when the lights go out and an airy sweep when the fog lifts.
   *
   * Server messages listened:
   *   maze_mode, maze_generated, maze_teams, maze_positions,
   *   maze_team_positions, maze_player_escaped, maze_team_escaped, maze_timer,
   *   maze_round_over, maze_reveal
   *
   * Display-only: never sends. After a mid-round (re)join the server pushes
   * the round snapshot to this screen (GX-02).
   */
  import { onMount, onDestroy } from "svelte";
  import type { Room } from "colyseus.js";
  import type { RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import IconTile from "../../components/IconTile.svelte";
  import MazeArrow from "../shared/MazeArrow.svelte";
  import {
    TILE_WALL,
    applyTileDelta,
    composeFog,
    paintFogTexture,
    writeFogMask,
    easeOutCubic,
    fanOffsets,
    fanRadius,
    formatSeconds,
    initialOf,
    medalIcon,
    paintExit,
    paintMazeLayer,
    paintRunnerDisc,
    parseMazeLayout,
    prefersReducedMotion,
    roundRectPath,
    runnerColor,
    teamColor,
    type MazeDisplayRecap,
    type MazeLayout,
    type MazeTeamMember,
    type RunnerColor,
  } from "../shared/escapeMaze";
  import { playEscape, playFogLift, playLightsOut } from "../shared/escapeMazeFx";

  export let room: Room;
  export let state: RoomState;

  interface Unsubscribe { (): void; }
  let unsubs: Unsubscribe[] = [];

  const reduced = prefersReducedMotion();
  const dpr = typeof window !== "undefined" ? Math.min(2, window.devicePixelRatio || 1) : 1;

  // ── Mode ────────────────────────────────────────────────────────

  // G04-1: the mode comes from the replicated `resolvedGameMode` (the
  // one-shot `maze_mode` broadcast fired before this component mounted);
  // `maze_mode` from the server snapshot is only a fallback.
  let syncedMode: "individual" | "team" = "individual";
  $: gameMode = (state.resolvedGameMode === "team" || state.resolvedGameMode === "individual"
    ? state.resolvedGameMode
    : syncedMode) as "individual" | "team";

  // ── Maze ────────────────────────────────────────────────────────

  let maze: MazeLayout | null = null;

  // ── Fog round ───────────────────────────────────────────────────

  const FOG_REVEAL_MS = 420;
  const FOG_LIFT_MS = 1100;
  /** Tiles somebody has uncovered (1), null outside the fog round. */
  let revealedMask: Uint8Array | null = null;
  /** Tile → when it started fading out of the fog. */
  const fogFading = new Map<number, number>();
  let fogLiftAt = 0;
  let fogDirty = false;
  let fogCanvas: HTMLCanvasElement;
  let fogTexture: HTMLCanvasElement | null = null;
  let fogTextureKey = "";
  let fogMask: HTMLCanvasElement | null = null;
  /** Walkable tiles uncovered so far, and in the whole maze (sidebar %). */
  let revealedCount = 0;
  let walkableCount = 0;
  $: fogRound = maze?.variant === "fog";
  $: revealedShare = walkableCount > 0 ? Math.min(100, Math.round((100 * revealedCount) / walkableCount)) : 0;

  /** "Lights out" banner over the maze at the start of the fog round. */
  let lightsOutVisible = false;
  let lightsOutTimer: ReturnType<typeof setTimeout> | null = null;

  // ── Runners (sprites) ───────────────────────────────────────────

  interface Sprite {
    id: string;
    name: string;
    color: RunnerColor;
    order: number;
    fromX: number;
    fromY: number;
    toX: number;
    toY: number;
    t0: number;
    offX: number;
    offY: number;
    escaped: boolean;
    escapedAt: number;
    pulseAt: number;
  }

  const TWEEN_MS = 150;
  const PULSE_MS = 260;
  const ESCAPE_FADE_MS = 360;
  const BURST_MS = 520;
  const TRAIL_REVEAL_MS = 1500;
  const sprites = new Map<string, Sprite>();
  let bursts: Array<{ color: string; t0: number }> = [];

  /** Player id → colour slot (sidebar dots), from the server's payloads. */
  let slotById = new Map<string, number>();

  function syncSprites(list: Array<{ id: string; name: string; x: number; y: number; escaped: boolean; color: RunnerColor; order: number }>) {
    const now = performance.now();
    const seen = new Set<string>();
    for (const p of list) {
      if (typeof p.x !== "number" || typeof p.y !== "number") continue;
      seen.add(p.id);
      const s = sprites.get(p.id);
      if (!s) {
        sprites.set(p.id, {
          ...p,
          fromX: p.x,
          fromY: p.y,
          toX: p.x,
          toY: p.y,
          t0: now - TWEEN_MS,
          offX: 0,
          offY: 0,
          escapedAt: p.escaped ? -Infinity : 0,
          pulseAt: -Infinity,
        });
        continue;
      }
      s.name = p.name;
      s.color = p.color;
      s.order = p.order;
      if (p.x !== s.toX || p.y !== s.toY) {
        const cur = spriteTile(s, now);
        s.fromX = cur.x;
        s.fromY = cur.y;
        s.toX = p.x;
        s.toY = p.y;
        s.t0 = now;
        s.pulseAt = now;
      }
      if (p.escaped && !s.escaped) {
        s.escaped = true;
        s.escapedAt = now;
      }
    }
    for (const id of [...sprites.keys()]) if (!seen.has(id)) sprites.delete(id);
  }

  function spriteTile(s: Sprite, now: number) {
    const t = reduced ? 1 : easeOutCubic((now - s.t0) / TWEEN_MS);
    return { x: s.fromX + (s.toX - s.fromX) * t, y: s.fromY + (s.toY - s.fromY) * t };
  }

  // ── Teams / escapes / timer / recap ─────────────────────────────

  let teams: Array<{ teamId: number; members: MazeTeamMember[] }> = [];

  interface EscapeEvent {
    key: string;
    name: string;
    order: number;
    timeMs: number;
    color: RunnerColor;
    isTeam: boolean;
  }
  let escapeEvents: EscapeEvent[] = [];
  $: latestEscape = escapeEvents.length > 0 ? escapeEvents[escapeEvents.length - 1] : null;
  $: earlierEscapes = escapeEvents.slice(0, -1).slice(-ESCAPES_SHOWN).reverse();
  $: hiddenEscapes = Math.max(0, escapeEvents.length - 1 - ESCAPES_SHOWN);

  let timeRemaining = (state.roundDurationSecs || 60) * 1000;
  $: timeLeftSecs = Math.ceil(timeRemaining / 1000);
  $: timeShare = Math.min(1, Math.max(0, timeRemaining / ((state.roundDurationSecs || 60) * 1000)));

  let recap: MazeDisplayRecap | null = null;
  let recapAt = 0;

  $: runnerTotal = gameMode === "team" ? teams.length : slotById.size;

  // A TV can't scroll, so the sidebar shows as many score rows as fit in the
  // space left and ends with "+N more". The escape log shows the newest
  // escape as a banner plus the few before it.
  const ESCAPES_SHOWN = 3;
  const SCORE_ROW_H = 32; // 28 px row + 4 px gap
  let scoresBoxH = 0;
  $: sortedScores = [...state.players.values()].sort((a, b) => b.score - a.score);
  $: scoreCapacity = scoresBoxH > 0 ? Math.max(1, Math.floor((scoresBoxH + 4) / SCORE_ROW_H)) : sortedScores.length;
  $: scoresShown = sortedScores.length > scoreCapacity ? sortedScores.slice(0, scoreCapacity - 1) : sortedScores;
  $: scoresHidden = sortedScores.length - scoresShown.length;

  // ── Canvas sizing (P5: rebuilt for every maze and every resize) ──

  let areaW = 0;
  let areaH = 0;
  let layerCanvas: HTMLCanvasElement;
  let fxCanvas: HTMLCanvasElement;

  $: ts = maze && areaW > 0 && areaH > 0
    ? Math.max(6, Math.floor(Math.min((areaW - 24) / maze.width, (areaH - 24) / maze.height, 56)))
    : 0;
  $: stageW = maze ? maze.width * ts : 0;
  $: stageH = maze ? maze.height * ts : 0;
  $: if (maze && ts > 0 && layerCanvas) paintLayer(maze, ts);
  // A resize repaints the fog at the new size too.
  $: if (ts > 0 || stageW > 0) fogDirty = true;

  function paintLayer(m: MazeLayout, size: number) {
    layerCanvas.width = Math.ceil(m.width * size * dpr);
    layerCanvas.height = Math.ceil(m.height * size * dpr);
    const lctx = layerCanvas.getContext("2d");
    if (!lctx) return;
    lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    paintMazeLayer(lctx, m, size);
  }

  // ── Message handlers ────────────────────────────────────────────

  onMount(() => {
    raf = requestAnimationFrame(draw);

    unsubs.push(room.onMessage("maze_mode", (msg) => {
      syncedMode = msg?.mode === "team" ? "team" : "individual";
    }));

    unsubs.push(room.onMessage("maze_generated", (msg) => {
      const parsed = parseMazeLayout(msg);
      if (!parsed) return;
      maze = parsed;
      sprites.clear();
      bursts = [];
      escapeEvents = [];
      recap = null;
      fogFading.clear();
      fogLiftAt = 0;
      revealedCount = 0;
      walkableCount = parsed.tiles.reduce((n, t) => n + (t !== TILE_WALL ? 1 : 0), 0);
      revealedMask = parsed.variant === "fog" ? new Uint8Array(parsed.width * parsed.height) : null;
      fogDirty = true;
      if (lightsOutTimer) clearTimeout(lightsOutTimer);
      lightsOutVisible = parsed.variant === "fog";
      if (lightsOutVisible) {
        playLightsOut();
        lightsOutTimer = setTimeout(() => (lightsOutVisible = false), 3200);
      }
    }));

    unsubs.push(room.onMessage("maze_reveal", (msg) => {
      if (!revealedMask || !maze) return;
      const tiles = maze.tiles;
      const mask = revealedMask;
      const reset = msg?.reset === true;
      if (reset) fogFading.clear();
      const fresh = applyTileDelta(mask, msg);
      const now = performance.now();
      // A resync snapshot shows at once; live reveals fade out of the fog.
      if (!reset) for (const t of fresh) fogFading.set(t, now);
      const walkable = (list: ArrayLike<number>) => {
        let n = 0;
        for (let i = 0; i < list.length; i++) if (tiles[list[i]] !== TILE_WALL) n++;
        return n;
      };
      revealedCount = reset
        ? walkable(Array.from(mask.keys()).filter((i) => mask[i]))
        : revealedCount + walkable(fresh);
      fogDirty = true;
    }));

    unsubs.push(room.onMessage("maze_teams", (msg) => {
      teams = Array.isArray(msg?.teams) ? msg.teams : [];
    }));

    unsubs.push(room.onMessage("maze_positions", (msg) => {
      if (!Array.isArray(msg?.positions)) return;
      let slotsChanged = false;
      const list = msg.positions.map((p: { id: string; name: string; x: number; y: number; escaped: boolean; color: number }, i: number) => {
        const slot = typeof p.color === "number" ? p.color : i;
        if (slotById.get(p.id) !== slot) slotsChanged = true;
        return { id: p.id, name: String(p.name ?? ""), x: p.x, y: p.y, escaped: !!p.escaped, color: runnerColor(slot), order: slot };
      });
      // Only touch the sidebar when a colour actually changed (10 Hz feed).
      if (slotsChanged) {
        const next = new Map(slotById);
        for (const p of list) next.set(p.id, p.order);
        slotById = next;
      }
      syncSprites(list);
    }));

    unsubs.push(room.onMessage("maze_team_positions", (msg) => {
      if (!Array.isArray(msg?.teams)) return;
      syncSprites(msg.teams.map((t: { teamId: number; x: number; y: number; escaped: boolean }) => ({
        id: `team-${t.teamId}`,
        name: `Team ${t.teamId + 1}`,
        x: t.x,
        y: t.y,
        escaped: !!t.escaped,
        color: teamColor(t.teamId),
        order: t.teamId,
      })));
    }));

    unsubs.push(room.onMessage("maze_player_escaped", (msg) => {
      const color = runnerColor(msg?.color);
      if (typeof msg?.playerId === "string" && typeof msg?.color === "number") {
        slotById = new Map(slotById).set(msg.playerId, msg.color);
      }
      addEscape({ key: `p-${msg?.playerId}`, name: String(msg?.playerName ?? ""), order: Number(msg?.order) || 0, timeMs: Number(msg?.timeMs) || 0, color, isTeam: false });
    }));

    unsubs.push(room.onMessage("maze_team_escaped", (msg) => {
      addEscape({ key: `t-${msg?.teamId}`, name: `Team ${(Number(msg?.teamId) || 0) + 1}`, order: Number(msg?.order) || 0, timeMs: Number(msg?.timeMs) || 0, color: teamColor(msg?.teamId), isTeam: true });
    }));

    unsubs.push(room.onMessage("maze_timer", (msg) => {
      if (typeof msg?.timeRemaining === "number") timeRemaining = msg.timeRemaining;
    }));

    unsubs.push(room.onMessage("maze_round_over", (msg) => {
      if (!msg || !Array.isArray(msg.runners)) return;
      const first = !recap;
      recap = msg as MazeDisplayRecap;
      recapAt = performance.now();
      timeRemaining = 0;
      // The fog lifts so everyone sees the maze they were lost in.
      if (revealedMask && !fogLiftAt) {
        fogLiftAt = recapAt;
        fogDirty = true;
        if (first) playFogLift();
      }
    }));

    return () => {
      cancelAnimationFrame(raf);
    };
  });

  onDestroy(() => {
    cancelAnimationFrame(raf);
    if (lightsOutTimer) clearTimeout(lightsOutTimer);
    for (const unsub of unsubs) unsub();
    unsubs = [];
  });

  function addEscape(evt: EscapeEvent) {
    // Replays after a resync are idempotent (maze_generated cleared the log).
    if (escapeEvents.some((e) => e.key === evt.key)) return;
    escapeEvents = [...escapeEvents, evt].sort((a, b) => a.order - b.order);
    bursts = [...bursts, { color: evt.color.fill, t0: performance.now() }];
    // Chime for live escapes only, not for the log a resync replays.
    const elapsed = (state.roundDurationSecs || 60) * 1000 - timeRemaining;
    if (elapsed - evt.timeMs < 2500) playEscape(evt.order);
  }

  // ── Fog layer (fog round) ───────────────────────────────────────

  /** Repaint the fog canvas when something changed or tiles are fading. */
  function updateFog(now: number) {
    if (!fogCanvas || !maze || ts <= 0) return;
    const m = maze;
    const mask = revealedMask;
    if (!mask) {
      if (fogDirty) {
        fogCanvas.width = 1;
        fogCanvas.height = 1;
        fogDirty = false;
      }
      return;
    }
    const lifting = fogLiftAt > 0;
    if (!fogDirty && fogFading.size === 0 && !(lifting && now - fogLiftAt < FOG_LIFT_MS + 50)) return;
    fogDirty = false;

    // The fog is soft, so it renders at CSS pixels (no device-pixel scaling).
    const w = Math.max(1, Math.round(stageW));
    const h = Math.max(1, Math.round(stageH));
    if (fogCanvas.width !== w || fogCanvas.height !== h) {
      fogCanvas.width = w;
      fogCanvas.height = h;
    }
    const key = `${w}x${h}@${ts}`;
    if (!fogTexture || fogTextureKey !== key) {
      fogTexture = document.createElement("canvas");
      fogTexture.width = w;
      fogTexture.height = h;
      const tctx = fogTexture.getContext("2d");
      if (tctx) paintFogTexture(tctx, w, h, ts);
      fogTextureKey = key;
    }
    if (!fogMask) fogMask = document.createElement("canvas");

    const lift = lifting ? 1 - easeOutCubic((now - fogLiftAt) / FOG_LIFT_MS) : 1;
    for (const [t, t0] of fogFading) {
      if (now - t0 >= FOG_REVEAL_MS) fogFading.delete(t);
    }
    writeFogMask(fogMask, m.width, m.height, (i) => {
      if (!mask[i]) return lift;
      const t0 = fogFading.get(i);
      return t0 === undefined ? 0 : lift * (1 - easeOutCubic((now - t0) / FOG_REVEAL_MS));
    });
    const fctx = fogCanvas.getContext("2d");
    if (fctx) composeFog(fctx, fogTexture, fogMask, w, h);
  }

  // ── Draw loop (live layer) ──────────────────────────────────────

  let raf = 0;
  let lastDrawAt = 0;
  const FRAME_MS = 33;

  function draw(now: number) {
    raf = requestAnimationFrame(draw);
    if (now - lastDrawAt < FRAME_MS) return;
    lastDrawAt = now;
    if (!fxCanvas || !maze || ts <= 0) return;
    updateFog(now);

    const W = Math.ceil(stageW * dpr);
    const H = Math.ceil(stageH * dpr);
    if (fxCanvas.width !== W || fxCanvas.height !== H) {
      fxCanvas.width = W;
      fxCanvas.height = H;
    }
    const ctx = fxCanvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, stageW, stageH);

    if (recap) drawTrails(ctx, recap, now);

    const exitCx = (maze.exitX + 0.5) * ts;
    const exitCy = (maze.exitY + 0.5) * ts;
    paintExit(ctx, exitCx, exitCy, ts, reduced ? 0.5 : 0.5 + 0.5 * Math.sin(now / 320));
    drawBursts(ctx, exitCx, exitCy, now);
    drawRunners(ctx, now);
  }

  function drawBursts(ctx: CanvasRenderingContext2D, cx: number, cy: number, now: number) {
    if (bursts.length === 0) return;
    const live: typeof bursts = [];
    for (const b of bursts) {
      const t = (now - b.t0) / BURST_MS;
      if (t >= 1.25) continue;
      live.push(b);
      if (reduced) {
        ctx.globalAlpha = Math.max(0, 0.5 * (1 - t));
        ctx.fillStyle = b.color;
        ctx.beginPath();
        ctx.arc(cx, cy, ts * 0.9, 0, Math.PI * 2);
        ctx.fill();
        ctx.globalAlpha = 1;
        continue;
      }
      // V4: two rings burst out of the exit in the runner's colour.
      for (const [delay, width] of [[0, 0.14], [0.22, 0.08]] as const) {
        const k = t - delay;
        if (k <= 0 || k >= 1) continue;
        ctx.beginPath();
        ctx.arc(cx, cy, ts * (0.5 + 1.5 * easeOutCubic(k)), 0, Math.PI * 2);
        ctx.strokeStyle = b.color;
        ctx.globalAlpha = 1 - k;
        ctx.lineWidth = Math.max(2, ts * width * (1 - k * 0.5));
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }
    if (live.length !== bursts.length) bursts = live;
  }

  function drawRunners(ctx: CanvasRenderingContext2D, now: number) {
    // Group runners by the tile they're heading to; fan out shared tiles.
    const groups = new Map<string, Sprite[]>();
    const fading: Sprite[] = [];
    for (const s of sprites.values()) {
      if (s.escaped) {
        if (!reduced && now - s.escapedAt < ESCAPE_FADE_MS) fading.push(s);
        continue;
      }
      const key = `${s.toX},${s.toY}`;
      const g = groups.get(key);
      if (g) g.push(s);
      else groups.set(key, [s]);
    }

    const pills: Array<{ text: string; color: RunnerColor; cx: number; top: number; bottom: number }> = [];

    for (const s of fading) {
      const t = (now - s.escapedAt) / ESCAPE_FADE_MS;
      const pos = spriteTile(s, now);
      ctx.globalAlpha = 1 - t;
      paintRunnerDisc(ctx, (pos.x + 0.5) * ts, (pos.y + 0.5) * ts, ts * 0.42 * (1 - 0.5 * t), s.color, "", 2);
      ctx.globalAlpha = 1;
    }

    for (const group of groups.values()) {
      group.sort((a, b) => a.order - b.order);
      const n = group.length;
      const offsets = fanOffsets(n);
      const r = Math.max(4, ts * fanRadius(n));
      const ring = Math.max(1.5, r * 0.18);
      let gx = 0;
      let gy = 0;
      group.forEach((s, i) => {
        // Ease each disc towards its slot in the fan (no jump when a group forms).
        const k = reduced ? 1 : 0.35;
        s.offX += (offsets[i].dx - s.offX) * k;
        s.offY += (offsets[i].dy - s.offY) * k;
        const pos = spriteTile(s, now);
        const cx = (pos.x + 0.5 + s.offX) * ts;
        const cy = (pos.y + 0.5 + s.offY) * ts;
        gx += cx / n;
        gy += cy / n;

        const p = (now - s.pulseAt) / PULSE_MS;
        if (!reduced && p >= 0 && p < 1) {
          ctx.beginPath();
          ctx.arc(cx, cy, r * (1 + 0.8 * easeOutCubic(p)), 0, Math.PI * 2);
          ctx.strokeStyle = `rgba(255,255,255,${0.55 * (1 - p)})`;
          ctx.lineWidth = 2;
          ctx.stroke();
        }
        paintRunnerDisc(ctx, cx, cy, r, s.color, gameMode === "team" ? String(s.order + 1) : initialOf(s.name), ring);
        if (n <= 3) pills.push({ text: shortName(s.name), color: s.color, cx, top: cy - r, bottom: cy + r });
      });
      if (n > 3) {
        const spread = ts * 0.28 + r;
        pills.push({ text: `${n} runners`, color: { name: "", fill: "#f4f1ff", ink: "#14101f" }, cx: gx, top: gy - spread, bottom: gy + spread });
      }
    }

    // Name pills last, so they sit above every disc.
    const font = Math.max(14, Math.round(ts * 0.4));
    ctx.font = `800 ${font}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    for (const pill of pills) {
      const w = ctx.measureText(pill.text).width + font * 0.9;
      const h = font + 8;
      let top = pill.top - 4 - h;
      if (top < 2) top = pill.bottom + 4;
      const left = Math.min(stageW - w - 2, Math.max(2, pill.cx - w / 2));
      ctx.beginPath();
      roundRectPath(ctx, left, top, w, h, h / 2);
      ctx.fillStyle = pill.color.fill;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = "rgba(10,8,20,0.7)";
      ctx.stroke();
      ctx.fillStyle = pill.color.ink;
      ctx.fillText(pill.text, left + w / 2, top + h / 2 + 1);
    }
  }

  /** V6: every runner's path, drawn out over 1.5 s, the fastest on top. */
  function drawTrails(ctx: CanvasRenderingContext2D, rc: MazeDisplayRecap, now: number) {
    if (!maze) return;
    const width = maze.width;
    const p = reduced ? 1 : easeOutCubic((now - recapAt) / TRAIL_REVEAL_MS);
    const ordered = [...rc.runners].sort((a, b) => {
      if (a.escaped !== b.escaped) return a.escaped ? 1 : -1;
      return b.order - a.order;
    });
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ordered.forEach((runner, k) => {
      const trail = Array.isArray(runner.trail) ? runner.trail : [];
      if (trail.length < 2) return;
      const color = runner.team ? teamColor(runner.color) : runnerColor(runner.color);
      const shift = ((k % 5) - 2) * ts * 0.07;
      const count = Math.max(2, Math.ceil(trail.length * p));
      const best = rc.fastest !== null && runner.escaped && runner.order === 1;
      ctx.beginPath();
      for (let i = 0; i < count && i < trail.length; i++) {
        const idx = trail[i];
        const x = ((idx % width) + 0.5) * ts + shift;
        const y = (Math.floor(idx / width) + 0.5) * ts + shift;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = color.fill;
      ctx.globalAlpha = best ? 0.95 : 0.55;
      ctx.lineWidth = Math.max(2, ts * (best ? 0.22 : 0.14));
      ctx.stroke();
      ctx.globalAlpha = 1;
    });
  }

  function shortName(name: string): string {
    const chars = Array.from(name.trim());
    return chars.length > 9 ? `${chars.slice(0, 8).join("")}…` : chars.join("") || "?";
  }

  $: recapFastestColor = recap?.fastest
    ? (recap.fastest.team ? teamColor(recap.fastest.color) : runnerColor(recap.fastest.color))
    : null;
  $: recapClosestColor = recap?.closest
    ? (recap.closest.team ? teamColor(recap.closest.color) : runnerColor(recap.closest.color))
    : null;
</script>

<div class="maze-tv theme-dark flex-1 flex min-h-0" data-testid="maze-tv" style="--game-accent: #10b981; --game-accent-strong: #059669; --game-accent-contrast: #052e1f;">
  <!-- Maze stage -->
  <div class="stage-area" bind:clientWidth={areaW} bind:clientHeight={areaH}>
    {#if !maze}
      <div class="flex flex-col items-center gap-3" data-testid="maze-tv-waiting">
        <span class="spinner" aria-hidden="true"></span>
        <p class="text-app-muted" style="font-size: clamp(1rem, 2.6vh, 1.5rem)">Building the maze…</p>
      </div>
    {/if}
    <div class="stage" style="width:{stageW}px;height:{stageH}px" data-testid="maze-tv-stage">
      <canvas bind:this={layerCanvas} class="layer" style="width:{stageW}px;height:{stageH}px" aria-hidden="true"></canvas>
      <canvas bind:this={fogCanvas} class="fog" style="width:{stageW}px;height:{stageH}px" data-testid="maze-tv-fog" aria-hidden="true"></canvas>
      <canvas bind:this={fxCanvas} class="fx" style="width:{stageW}px;height:{stageH}px" data-testid="maze-tv-canvas" aria-label="The maze"></canvas>

      {#if lightsOutVisible && !recap}
        <div class="lights-out-wrap">
          <div class="lights-out animate-pop-in" role="status" data-testid="maze-tv-lights-out">
            <span class="eyebrow">Final round</span>
            <span class="lights-out-title"><Icon name="torch" size="1em" /> Lights out</span>
            <span class="lights-out-sub">Runners only see a few steps ahead. The maze lights up as you explore it. The flag still glows.</span>
          </div>
        </div>
      {/if}

      {#if recap}
        <div class="recap-wrap">
          <div class="recap-banner animate-pop-in" data-testid="maze-tv-recap">
            {#if recap.fastest && recapFastestColor}
              <IconTile name="medal-1" size="clamp(2.4rem, 6.5vh, 3.4rem)" />
              <div class="flex flex-col">
                <span class="eyebrow">{recap.practice ? "Practice · fastest" : "Fastest escape"}</span>
                <span class="recap-name">
                  <span class="dot" style="background:{recapFastestColor.fill}"></span>{recap.fastest.name}
                  <span class="recap-time">{formatSeconds(recap.fastest.timeMs)}</span>
                </span>
              </div>
            {:else}
              <IconTile name="timer" size="clamp(2.4rem, 6.5vh, 3.4rem)" />
              <div class="flex flex-col">
                <span class="eyebrow">Time's up — nobody escaped</span>
                {#if recap.closest && recapClosestColor}
                  <span class="recap-name">
                    <span class="dot" style="background:{recapClosestColor.fill}"></span>{recap.closest.name}
                    <span class="recap-time">{recap.closest.tilesFromExit} {recap.closest.tilesFromExit === 1 ? "tile" : "tiles"} away</span>
                  </span>
                {:else}
                  <span class="recap-name">The maze wins this one</span>
                {/if}
              </div>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  </div>

  <!-- Sidebar -->
  <aside class="sidebar bg-app-surface-alt">
    <!-- Clock -->
    <div class="text-center">
      <p class="eyebrow">Time</p>
      <p class="clock font-mono" class:low={timeLeftSecs < 10} data-testid="maze-tv-timer">{timeLeftSecs}</p>
      <div class="timebar" aria-hidden="true"><span style="transform: scaleX({timeShare})" class:low={timeLeftSecs < 10}></span></div>
      <p class="text-app-muted mt-1" style="font-size: clamp(0.75rem, 1.8vh, 0.95rem)">{getRoundProgressLabel(state)}</p>
    </div>

    <div class="flex flex-wrap justify-center gap-1.5">
      <span class="chip" data-testid="maze-tv-mode">
        <Icon name={gameMode === "team" ? "team" : "walk"} class="chip-icon" />
        {gameMode === "team" ? "Team mode" : "Solo race"}
      </span>
      {#if fogRound}
        <span class="chip fog-chip" data-testid="maze-tv-fog-chip">
          <Icon name="torch" class="chip-icon" />
          Lights out · {revealedShare}%
        </span>
      {/if}
    </div>

    <!-- Escapes (V4) -->
    <section>
      <div class="flex items-baseline justify-between mb-1">
        <p class="eyebrow">Escaped</p>
        <p class="text-app-muted text-sm font-mono">{escapeEvents.length}{runnerTotal ? ` / ${runnerTotal}` : ""}</p>
      </div>
      {#if latestEscape}
        {#key latestEscape.key}
          <div class="escape-banner animate-pop-in" style="--runner:{latestEscape.color.fill}" data-testid="maze-tv-escape-banner">
            {#if medalIcon(latestEscape.order)}
              <IconTile name={medalIcon(latestEscape.order) ?? "flag"} size="2.4rem" />
            {:else}
              <span class="place">#{latestEscape.order}</span>
            {/if}
            <span class="flex-1 min-w-0">
              <span class="block truncate font-extrabold text-app-primary">{latestEscape.name}</span>
              <span class="block text-xs text-app-muted">escaped · {formatSeconds(latestEscape.timeMs)}</span>
            </span>
          </div>
        {/key}
        <ul class="mt-1 space-y-1">
          {#each earlierEscapes as evt (evt.key)}
            <li class="flex items-center gap-2 text-sm h-6">
              {#if medalIcon(evt.order)}
                <Icon name={medalIcon(evt.order) ?? "flag"} size="1.15rem" />
              {:else}
                <span class="w-[1.15rem] text-center font-mono text-xs text-app-muted">#{evt.order}</span>
              {/if}
              <span class="dot" style="background:{evt.color.fill}"></span>
              <span class="flex-1 truncate text-app-primary">{evt.name}</span>
              <span class="text-xs text-app-muted font-mono">{formatSeconds(evt.timeMs)}</span>
            </li>
          {/each}
          {#if hiddenEscapes > 0}
            <li class="text-xs text-app-muted">+{hiddenEscapes} more escaped</li>
          {/if}
        </ul>
      {:else}
        <p class="text-app-muted text-sm italic">No one yet…</p>
      {/if}
    </section>

    {#if gameMode === "team" && teams.length > 0}
      <!-- Teams (V5): who pushes which way -->
      <section class="flex min-h-0 flex-1 flex-col overflow-hidden">
        <p class="eyebrow mb-1">Teams</p>
        <ul class="space-y-2 min-h-0 overflow-hidden">
          {#each teams as team (team.teamId)}
            <li>
              <p class="flex items-center gap-2 text-sm font-bold text-app-primary">
                <span class="dot" style="background:{teamColor(team.teamId).fill}"></span>Team {team.teamId + 1}
              </p>
              <div class="grid grid-cols-2 gap-x-2 gap-y-0.5 pl-4">
                {#each team.members as m (m.id)}
                  <span class="flex items-center gap-1 text-xs text-app-secondary min-w-0">
                    <MazeArrow direction={m.direction} size="0.95rem" fill={teamColor(team.teamId).fill} outline="#14101f" />
                    <span class="truncate">{m.name}</span>
                  </span>
                {/each}
              </div>
            </li>
          {/each}
        </ul>
      </section>
    {:else}
      <!-- Player scores -->
      <section class="flex min-h-[4.5rem] flex-1 flex-col">
        <p class="eyebrow mb-1">Scores</p>
        <ul class="min-h-0 flex-1 space-y-1 overflow-hidden" bind:clientHeight={scoresBoxH}>
          {#each scoresShown as p (p.id)}
            <li class="flex h-7 items-center gap-2 rounded px-1">
              <span class="dot" style="background:{slotById.has(p.id) ? runnerColor(slotById.get(p.id)).fill : 'transparent'}"></span>
              <PlayerIcon player={p} size={22} />
              <span class="flex-1 text-sm truncate text-app-primary">{p.name}</span>
              <span class="text-xs font-mono text-app-secondary">{p.score}</span>
            </li>
          {/each}
          {#if scoresHidden > 0}
            <li class="flex h-7 items-center px-2 text-xs text-app-muted">+{scoresHidden} more</li>
          {/if}
        </ul>
      </section>
    {/if}
  </aside>
</div>

<style>
  .maze-tv {
    background: var(--bg-base);
  }
  .stage-area {
    position: relative;
    flex: 1;
    min-width: 0;
    min-height: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    overflow: hidden;
  }
  .stage {
    position: relative;
    border-radius: 0.9rem;
    overflow: hidden;
    box-shadow: 0 0 0 2px rgba(127, 224, 185, 0.18), 0 24px 60px rgba(0, 0, 0, 0.55);
  }
  .stage canvas {
    position: absolute;
    inset: 0;
    display: block;
  }

  .sidebar {
    width: clamp(13rem, 19vw, 17rem);
    flex: none;
    min-height: 0;
    display: flex;
    flex-direction: column;
    gap: clamp(0.6rem, 2vh, 1rem);
    padding: clamp(0.75rem, 2.2vh, 1.1rem);
    box-shadow: inset 1px 0 0 var(--border-default);
  }
  .clock {
    font-size: clamp(2.4rem, 7vh, 3.6rem);
    font-weight: 900;
    line-height: 1;
    color: var(--text-primary);
  }
  .clock.low {
    color: #ff6b6b;
  }
  .timebar {
    position: relative;
    height: 0.4rem;
    margin-top: 0.4rem;
    border-radius: 9999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .timebar span {
    position: absolute;
    inset: 0;
    transform-origin: left center;
    background: var(--game-accent);
    /* The server sends the clock once a second; ease across the whole second. */
    transition: transform 1s linear;
  }
  .timebar span.low {
    background: #ff6b6b;
  }
  .dot {
    display: inline-block;
    width: 0.7rem;
    height: 0.7rem;
    border-radius: 9999px;
    flex: none;
    box-shadow: 0 0 0 1.5px rgba(255, 255, 255, 0.85);
  }

  .escape-banner {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    padding: 0.45rem 0.6rem;
    border-radius: 0.8rem;
    background: color-mix(in srgb, var(--runner) 18%, var(--bg-surface));
    box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--runner) 70%, transparent);
  }
  .place {
    display: grid;
    place-items: center;
    width: 2.4rem;
    height: 2.4rem;
    border-radius: 0.75rem;
    font-weight: 900;
    background: var(--bg-surface-dim);
    color: var(--text-primary);
  }

  .lights-out-wrap {
    position: absolute;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    pointer-events: none;
  }
  .lights-out {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.35rem;
    max-width: 80%;
    padding: 1rem 1.6rem 1.1rem;
    border-radius: 1.2rem;
    text-align: center;
    background: rgba(8, 10, 20, 0.9);
    box-shadow: 0 0 0 2px rgba(255, 216, 77, 0.5), 0 0 60px rgba(255, 216, 77, 0.18), 0 18px 40px rgba(0, 0, 0, 0.5);
  }
  .lights-out-title {
    display: inline-flex;
    align-items: center;
    gap: 0.4em;
    font-family: var(--font-display);
    font-size: clamp(2.2rem, 7vh, 3.6rem);
    line-height: 1;
    color: #ffd84d;
  }
  .lights-out-sub {
    font-size: clamp(0.95rem, 2.4vh, 1.25rem);
    font-weight: 600;
    color: var(--text-secondary);
  }
  .fog-chip {
    box-shadow: inset 0 0 0 1px rgba(255, 216, 77, 0.45);
  }

  .recap-wrap {
    position: absolute;
    left: 0;
    right: 0;
    top: 4%;
    display: flex;
    justify-content: center;
    pointer-events: none;
  }
  .recap-banner {
    display: flex;
    align-items: center;
    gap: 0.9rem;
    padding: 0.7rem 1.2rem 0.7rem 0.8rem;
    border-radius: 1.1rem;
    background: rgba(12, 11, 20, 0.88);
    box-shadow: 0 0 0 2px rgba(255, 216, 77, 0.55), 0 18px 40px rgba(0, 0, 0, 0.5);
    max-width: 92%;
  }
  .recap-name {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    font-weight: 900;
    font-size: clamp(1.2rem, 3.6vh, 2rem);
    color: var(--text-primary);
    white-space: nowrap;
  }
  .recap-time {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-weight: 700;
    font-size: 0.8em;
    color: #ffd84d;
  }

  @media (prefers-reduced-motion: reduce) {
    .timebar span { transition: none; }
  }
</style>
