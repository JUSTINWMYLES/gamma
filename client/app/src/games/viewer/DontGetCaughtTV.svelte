<script lang="ts">
  /**
   * Don't Get Caught — TV (registry-14). Display only: never sends.
   *
   * A night heist seen from above, drawn on one canvas sized to the TV:
   *   • guards are dark torch-bearers whose beams light the floor (bright
   *     middle wedge = the 4× "direct gaze" zone); alert → orange beam + "!"
   *     bubble, chase → red pulsing beam + "!!" (V2)
   *   • every entity eases between the server's 20 Hz snapshots (V1)
   *   • players are discs in their stable map colour with a name tag; a round
   *     opens with a "who am I" pulse on every spawn (V3)
   *   • detection is an arc around the player; a catch bursts, says CAUGHT!,
   *     and the player pops back in at their respawn (V4)
   *   • coins glint where the beams sweep; a pickup sparkles "+10" (P7)
   * The sidebar has the draining round timer, and per player: lives, a
   * detection bar and coins (V5). The map stays dark in both themes.
   */
  import { onDestroy, onMount } from "svelte";
  import type { Room } from "colyseus.js";
  import type { PlayerState, RoomState } from "../../../../shared/types";
  import { getRoundProgressLabel } from "../../../../shared/types";
  import PlayerIcon from "../../components/PlayerIcon.svelte";
  import Icon from "../../components/Icon.svelte";
  import { countdownElapsedMs } from "../../lib/countdown";
  import {
    BEAM_RGB,
    CATCH_LIMIT,
    COIN_DARK,
    COIN_GOLD,
    DIRECT_HALF_ANGLE,
    GUARD_BODY,
    GUARD_HEAD,
    GUARD_RANGE,
    GUARD_RIM,
    beamPolygon,
    dgcPlayer,
    isWallAt,
    makeTrack,
    meterArcColor,
    parseCoinsMsg,
    parseRoundOverMsg,
    parseTiles,
    playerColor,
    popScale,
    pushTrack,
    sampleTrack,
    type DgcCoin,
    type DgcRoundOverMsg,
    type Track,
  } from "../shared/dontGetCaught";
  import { playAlert, playCatch, playChase, playCoin } from "../shared/dontGetCaughtFx";

  export let room: Room;
  export let state: RoomState;

  const BODY_FONT = '"Plus Jakarta Sans Variable", system-ui, sans-serif';
  const DISPLAY_FONT = '"Bebas Neue", "Plus Jakarta Sans Variable", system-ui, sans-serif';
  const INTRO_MS = 2000;
  const INTRO_STATIC_MS = 3000;

  const reduceMotion =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)").matches
      : false;

  // ── Messages (listen only) ────────────────────────────────────────
  type LiveCoin = DgcCoin & { bornAt: number };
  let coins: LiveCoin[] = [];
  let gotCoins = false;
  let introAt = 0;
  let roundOver: DgcRoundOverMsg | null = null;

  type Fx = { kind: "catch" | "out" | "coin"; x: number; y: number; t0: number; color: string };
  let fx: Fx[] = [];

  function onCoins(raw: unknown) {
    const msg = parseCoinsMsg(raw);
    if (!msg) return;
    const now = performance.now();
    if (msg.start) {
      introAt = now;
      roundOver = null;
    }
    const known = new Map(coins.map((c) => [c.id, c]));
    // The first snapshot a mid-round TV gets shows coins as already there;
    // a new or respawned coin pops in.
    const popNew = gotCoins || msg.start;
    coins = msg.coins.map((c) => ({ ...c, bornAt: known.get(c.id)?.bornAt ?? (popNew ? now : now - 1000) }));
    gotCoins = true;
    if (msg.grab) {
      const who = dgcPlayer(state.dgcPlayers, msg.grab.playerId);
      fx = [...fx, { kind: "coin", x: msg.grab.x, y: msg.grab.y, t0: now, color: playerColor(who?.colorIndex).hex }];
      playCoin();
    }
  }

  function onRoundOver(raw: unknown) {
    const msg = parseRoundOverMsg(raw);
    if (msg) roundOver = msg;
  }

  // ── Clock (P15: skew-safe) ────────────────────────────────────────
  const mountedAt = Date.now();
  const mountedPerf = typeof performance !== "undefined" ? performance.now() : 0;
  let nowMs = Date.now();
  let clock: ReturnType<typeof setInterval> | null = null;

  $: durationMs = Math.max(1, (state.roundDurationSecs || 60) * 1000);
  $: elapsedMs = countdownElapsedMs(nowMs, state.phaseStartedAt, mountedAt, durationMs);
  $: msLeft = roundOver ? 0 : Math.max(0, durationMs - elapsedMs);
  $: secsLeft = Math.ceil(msLeft / 1000);
  $: timeFrac = Math.max(0, Math.min(1, msLeft / durationMs));
  $: finalSeconds = secsLeft <= 10 && !roundOver;

  // ── Sidebar (V5) ──────────────────────────────────────────────────
  let innerHeight = 720;
  $: iconPx = Math.round(Math.max(18, Math.min(34, innerHeight * 0.032)));

  type Row = {
    p: PlayerState;
    color: string;
    caught: number;
    meter: number;
    coins: number;
    benched: boolean;
    clean: boolean;
  };
  $: cleanIds = new Set((roundOver?.lines ?? []).filter((l) => l.clean).map((l) => l.playerId));
  $: rows = [...state.players.values()]
    .map((p): Row & { order: number } => {
      const d = dgcPlayer(state.dgcPlayers, p.id);
      return {
        p,
        color: playerColor(d?.colorIndex).hex,
        caught: Math.min(CATCH_LIMIT, d?.timesCaught ?? 0),
        meter: d?.detectionMeter ?? 0,
        coins: d?.coins ?? 0,
        benched: !!d && d.x < 0,
        clean: cleanIds.has(p.id),
        order: d?.colorIndex ?? 99,
      };
    })
    .sort((a, b) => b.p.score - a.p.score || a.order - b.order);

  // A TV can't scroll: show the rows that fit, then "+N more".
  let listH = 0;
  let rowH = 0;
  const ROW_GAP = 4;
  $: capacity = listH > 0 && rowH > 0 ? Math.max(1, Math.floor((listH + ROW_GAP) / (rowH + ROW_GAP))) : rows.length;
  $: shown = rows.length > capacity ? rows.slice(0, capacity - 1) : rows;
  $: hidden = rows.length - shown.length;
  $: cleanCount = roundOver ? roundOver.lines.filter((l) => l.clean).length : 0;
  $: allOut = !!roundOver && roundOver.lines.length > 0 && roundOver.lines.every((l) => l.out);

  // ── Canvas ────────────────────────────────────────────────────────
  let mapWrap: HTMLDivElement;
  let canvas: HTMLCanvasElement;
  let ctx: CanvasRenderingContext2D | null = null;
  let raf = 0;
  let resizeObs: ResizeObserver | null = null;
  let wrapW = 0;
  let wrapH = 0;
  let T = 24; // CSS px per tile
  let dpr = 1;
  let canvasCss = "";

  let tilesRaw = "";
  let tiles: number[] = [];
  let layer: HTMLCanvasElement | null = null;
  let layerKey = "";
  $: if ((state.mapTiles ?? "") !== tilesRaw) {
    tilesRaw = state.mapTiles ?? "";
    tiles = parseTiles(tilesRaw);
  }
  $: mapW = state.mapWidth || 36;
  $: mapH = state.mapHeight || 24;

  const playerTracks = new Map<string, Track>();
  const guardTracks = new Map<string, Track>();
  const prevCaught = new Map<string, number>();
  const popAt = new Map<string, number>();
  const guardMood = new Map<string, { mode: string; prev: string; changedAt: number }>();
  let lastAlertSound = 0;

  function fitCanvas() {
    if (!canvas) return;
    dpr = Math.min(2, window.devicePixelRatio || 1);
    T = Math.max(8, Math.floor(Math.min(wrapW / mapW, wrapH / mapH)));
    const cssW = T * mapW;
    const cssH = T * mapH;
    const cssKey = `${cssW}x${cssH}`;
    if (cssKey !== canvasCss) {
      canvasCss = cssKey;
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
    }
    const bw = Math.round(cssW * dpr);
    const bh = Math.round(cssH * dpr);
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
  }

  // Night floor + raised walls, pre-rendered once per size / map.
  function rebuildLayer() {
    const key = `${T}:${dpr}:${mapW}:${mapH}:${tilesRaw.length}:${tiles.length}`;
    if (layer && key === layerKey) return;
    layerKey = key;
    const l = document.createElement("canvas");
    l.width = Math.round(T * mapW * dpr);
    l.height = Math.round(T * mapH * dpr);
    const lc = l.getContext("2d");
    if (!lc) return;
    lc.setTransform(dpr, 0, 0, dpr, 0, 0);
    const bevel = Math.max(1.5, T * 0.09);
    for (let r = 0; r < mapH; r++) {
      for (let c = 0; c < mapW; c++) {
        const x = c * T;
        const y = r * T;
        if (isWallAt(tiles, mapW, mapH, c + 0.5, r + 0.5)) {
          lc.fillStyle = "#3a3f5c";
          lc.fillRect(x, y, T, T);
          lc.fillStyle = "#5a6187";
          lc.fillRect(x, y, T, bevel);
          lc.fillRect(x, y, bevel, T);
          lc.fillStyle = "#1a1d30";
          lc.fillRect(x, y + T - bevel, T, bevel);
          lc.fillRect(x + T - bevel, y, bevel, T);
        } else {
          lc.fillStyle = (c + r) % 2 === 0 ? "#141627" : "#17192c";
          lc.fillRect(x, y, T, T);
        }
      }
    }
    // Soft vignette: the edges of the yard sink into the night.
    const g = lc.createRadialGradient((mapW * T) / 2, (mapH * T) / 2, T * 6, (mapW * T) / 2, (mapH * T) / 2, Math.max(mapW, mapH) * T * 0.62);
    g.addColorStop(0, "rgba(0,0,0,0)");
    g.addColorStop(1, "rgba(0,0,8,0.38)");
    lc.fillStyle = g;
    lc.fillRect(0, 0, mapW * T, mapH * T);
    layer = l;
  }

  function rgba(rgb: [number, number, number], a: number): string {
    return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
  }
  function mixRgb(a: [number, number, number], b: [number, number, number], t: number): [number, number, number] {
    const k = Math.max(0, Math.min(1, t));
    return [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
  }
  function pill(c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
    const rr = Math.min(r, h / 2, w / 2);
    c.beginPath();
    c.moveTo(x + rr, y);
    c.lineTo(x + w - rr, y);
    c.arcTo(x + w, y, x + w, y + rr, rr);
    c.lineTo(x + w, y + h - rr);
    c.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    c.lineTo(x + rr, y + h);
    c.arcTo(x, y + h, x, y + h - rr, rr);
    c.lineTo(x, y + rr);
    c.arcTo(x, y, x + rr, y, rr);
    c.closePath();
  }

  function beamColor(id: string, now: number): { rgb: [number, number, number]; mode: string; since: number } {
    const m = guardMood.get(id);
    const mode = m?.mode ?? "patrol";
    const from = BEAM_RGB[m?.prev ?? mode] ?? BEAM_RGB.patrol;
    const to = BEAM_RGB[mode] ?? BEAM_RGB.patrol;
    const t = m ? (now - m.changedAt) / 260 : 1;
    return { rgb: mixRgb(from, to, t), mode, since: m?.changedAt ?? 0 };
  }

  function drawBeam(c: CanvasRenderingContext2D, x: number, y: number, a: number, rgb: [number, number, number], mode: string, now: number) {
    let alpha = mode === "chase" ? 0.36 : mode === "alert" ? 0.32 : 0.26;
    if (mode === "chase" && !reduceMotion) alpha += 0.09 * Math.sin(now / 150);
    const cx = x * T;
    const cy = y * T;
    const fill = (poly: Array<{ x: number; y: number }>, peak: number) => {
      const g = c.createRadialGradient(cx, cy, T * 0.25, cx, cy, GUARD_RANGE * T);
      g.addColorStop(0, rgba(rgb, peak));
      g.addColorStop(0.65, rgba(rgb, peak * 0.5));
      g.addColorStop(1, rgba(rgb, 0));
      c.beginPath();
      c.moveTo(cx, cy);
      for (const p of poly) c.lineTo(p.x * T, p.y * T);
      c.closePath();
      c.fillStyle = g;
      c.fill();
    };
    fill(beamPolygon(tiles, mapW, mapH, x, y, a), alpha);
    // The bright middle: where detection runs 4× — teaches itself.
    fill(beamPolygon(tiles, mapW, mapH, x, y, a, DIRECT_HALF_ANGLE, GUARD_RANGE, 10), alpha * 0.6);
  }

  function drawGuard(c: CanvasRenderingContext2D, x: number, y: number, a: number, mode: string, since: number, now: number) {
    const cx = x * T;
    const cy = y * T;
    const r = T * 0.4;
    c.save();
    c.translate(cx, cy);
    c.beginPath();
    c.arc(0, T * 0.07, r * 1.05, 0, Math.PI * 2);
    c.fillStyle = "rgba(0,0,0,0.4)";
    c.fill();
    c.rotate(a);
    // Torch in hand, pointing along the beam.
    c.fillStyle = "#8b93ad";
    pill(c, T * 0.12, -T * 0.075, T * 0.5, T * 0.15, T * 0.05);
    c.fill();
    c.beginPath();
    c.arc(T * 0.64, 0, T * 0.12, 0, Math.PI * 2);
    c.fillStyle = "#ffe58a";
    c.shadowColor = "rgba(255,216,77,0.9)";
    c.shadowBlur = T * 0.5;
    c.fill();
    c.shadowBlur = 0;
    // Body with a rim in the guard's mood colour.
    c.beginPath();
    c.arc(0, 0, r, 0, Math.PI * 2);
    c.fillStyle = GUARD_BODY;
    c.fill();
    c.lineWidth = Math.max(2, T * 0.09);
    c.strokeStyle = GUARD_RIM[mode] ?? GUARD_RIM.patrol;
    c.stroke();
    // Cap seen from above, peak forward.
    c.beginPath();
    c.arc(-T * 0.02, 0, r * 0.56, 0, Math.PI * 2);
    c.fillStyle = GUARD_HEAD;
    c.fill();
    c.beginPath();
    c.arc(T * 0.08, 0, r * 0.56, -0.95, 0.95);
    c.lineWidth = Math.max(1.5, T * 0.07);
    c.strokeStyle = "#0b0d1c";
    c.stroke();
    c.restore();

    if (mode === "alert" || mode === "chase") {
      const t = (now - since) / 220;
      let s = 1;
      let alpha = 1;
      if (reduceMotion) alpha = Math.min(1, Math.max(0, t));
      else s = t < 0.7 ? (1.15 * Math.max(0, t)) / 0.7 : t < 1 ? 1.15 - (0.15 * (t - 0.7)) / 0.3 : 1;
      drawBubble(c, cx, cy - T * 1.02, mode === "chase" ? "!!" : "!", mode === "chase" ? "#ff3b3b" : "#ff8a3d", s, alpha);
    }
  }

  function drawBubble(c: CanvasRenderingContext2D, x: number, y: number, text: string, color: string, s: number, alpha: number) {
    if (s <= 0.01 || alpha <= 0) return;
    const fontPx = Math.max(13, T * 0.55);
    c.save();
    c.globalAlpha = alpha;
    c.translate(x, y);
    c.scale(s, s);
    c.font = `800 ${fontPx}px ${BODY_FONT}`;
    const w = Math.max(fontPx * 1.15, c.measureText(text).width + fontPx * 0.6);
    const h = fontPx * 1.25;
    pill(c, -w / 2, -h / 2, w, h, h * 0.35);
    c.fillStyle = color;
    c.fill();
    c.beginPath();
    c.moveTo(-fontPx * 0.18, h / 2 - 1);
    c.lineTo(0, h / 2 + fontPx * 0.32);
    c.lineTo(fontPx * 0.18, h / 2 - 1);
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = "#1a1030";
    c.stroke();
    c.fillStyle = "#1a1030";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(text, 0, fontPx * 0.04);
    c.restore();
  }

  function drawCoin(c: CanvasRenderingContext2D, coin: LiveCoin, now: number) {
    const t = (now - coin.bornAt) / 320;
    const s = reduceMotion ? 1 : popScale(t);
    const alpha = reduceMotion ? Math.min(1, Math.max(0, t)) : 1;
    if (s <= 0 || alpha <= 0) return;
    const bob = reduceMotion ? 0 : Math.sin(now / 320 + coin.id) * T * 0.05;
    const cx = coin.x * T;
    const cy = coin.y * T + bob;
    const r = T * 0.22 * s;
    c.save();
    c.globalAlpha = alpha;
    c.shadowColor = "rgba(255,201,74,0.75)";
    c.shadowBlur = T * 0.45;
    c.beginPath();
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.fillStyle = COIN_GOLD;
    c.fill();
    c.shadowBlur = 0;
    c.lineWidth = Math.max(1.5, T * 0.05);
    c.strokeStyle = COIN_DARK;
    c.stroke();
    c.beginPath();
    c.arc(cx, cy, r * 0.62, 0, Math.PI * 2);
    c.stroke();
    // Glint
    c.beginPath();
    c.arc(cx - r * 0.35, cy - r * 0.35, r * 0.18, 0, Math.PI * 2);
    c.fillStyle = "rgba(255,255,255,0.85)";
    c.fill();
    c.restore();
  }

  function drawPlayer(
    c: CanvasRenderingContext2D,
    p: PlayerState,
    x: number,
    y: number,
    color: string,
    meter: number,
    detected: boolean,
    now: number,
  ) {
    const cx = x * T;
    const cy = y * T;
    const r = T * 0.42;
    const pop = popAt.get(p.id);
    let s = 1;
    let alpha = p.isConnected ? 1 : 0.35;
    if (pop !== undefined) {
      const t = (now - pop) / 320;
      if (t >= 1) popAt.delete(p.id);
      else if (reduceMotion) alpha *= Math.max(0, t);
      else s = popScale(t);
    }
    if (s <= 0) return;
    c.save();
    c.globalAlpha = alpha;
    // Detection arc: sweep = meter. Half strength while it drains.
    if (meter > 0) {
      const ringR = r + T * 0.15;
      c.lineWidth = Math.max(2, T * 0.11);
      c.beginPath();
      c.arc(cx, cy, ringR, 0, Math.PI * 2);
      c.strokeStyle = "rgba(255,255,255,0.12)";
      c.stroke();
      c.beginPath();
      c.arc(cx, cy, ringR, -Math.PI / 2, -Math.PI / 2 + (Math.PI * 2 * Math.min(100, meter)) / 100);
      c.lineCap = "round";
      c.strokeStyle = meterArcColor(meter, detected ? 1 : 0.5);
      c.stroke();
      c.lineCap = "butt";
    }
    c.beginPath();
    c.arc(cx, cy, r * s, 0, Math.PI * 2);
    c.fillStyle = color;
    c.fill();
    c.lineWidth = Math.max(1.5, T * 0.07);
    c.strokeStyle = color === "#f1f5f9" ? "#0c0b14" : "#ffffff";
    if (!p.isConnected) c.setLineDash([T * 0.12, T * 0.1]);
    c.stroke();
    c.setLineDash([]);
    const initial = Array.from(p.name.trim())[0]?.toUpperCase() ?? "?";
    c.font = `800 ${Math.max(10, T * 0.46 * s)}px ${BODY_FONT}`;
    c.fillStyle = "#0c0b14";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(initial, cx, cy + T * 0.02);
    // About to be chased: a red "!" bobs over them.
    if (meter >= 70 && detected) {
      const bob = reduceMotion ? 0 : Math.sin(now / 110) * 2;
      c.font = `900 ${Math.max(14, T * 0.6)}px ${BODY_FONT}`;
      c.fillStyle = "#ff4d4d";
      c.strokeStyle = "#0c0b14";
      c.lineWidth = 3;
      c.strokeText("!", cx + r + T * 0.12, cy - r + bob);
      c.fillText("!", cx + r + T * 0.12, cy - r + bob);
    }
    c.restore();
  }

  function drawTag(c: CanvasRenderingContext2D, name: string, color: string, x: number, y: number, fontPx: number, alpha: number) {
    if (alpha <= 0) return;
    const label = name.length > 12 ? `${name.slice(0, 11)}…` : name;
    c.save();
    c.globalAlpha = alpha;
    c.font = `800 ${fontPx}px ${BODY_FONT}`;
    const w = c.measureText(label).width + fontPx * 0.8;
    const h = fontPx * 1.35;
    const left = Math.max(2, Math.min(mapW * T - w - 2, x - w / 2));
    const top = Math.max(2, y - h);
    pill(c, left, top, w, h, h / 2);
    c.fillStyle = color;
    c.fill();
    c.lineWidth = 2;
    c.strokeStyle = "rgba(12,11,20,0.85)";
    c.stroke();
    c.fillStyle = "#0c0b14";
    c.textAlign = "center";
    c.textBaseline = "middle";
    c.fillText(label, left + w / 2, top + h / 2 + 1);
    c.restore();
  }

  function drawFx(c: CanvasRenderingContext2D, f: Fx, now: number): boolean {
    const cx = f.x * T;
    const cy = f.y * T;
    const age = now - f.t0;
    c.save();
    if (f.kind === "catch" || f.kind === "out") {
      const t = age / 420;
      if (t < 1) {
        const s = reduceMotion ? 1.2 : 0.5 + 1.5 * t;
        c.globalAlpha = 1 - t;
        c.lineWidth = Math.max(3, T * 0.14);
        c.strokeStyle = f.kind === "out" ? "#cbd5e1" : "#ff3b3b";
        c.beginPath();
        c.arc(cx, cy, T * 0.45 * s, 0, Math.PI * 2);
        c.stroke();
      }
      if (f.kind === "out" && age < 800) {
        const t2 = age / 800;
        c.globalAlpha = 0.5 * (1 - t2);
        c.fillStyle = "#cbd5e1";
        for (let i = 0; i < 5; i++) {
          const ang = (i / 5) * Math.PI * 2;
          const d = reduceMotion ? T * 0.4 : T * (0.2 + 0.6 * t2);
          c.beginPath();
          c.arc(cx + Math.cos(ang) * d, cy + Math.sin(ang) * d - (reduceMotion ? 0 : T * 0.3 * t2), T * 0.22, 0, Math.PI * 2);
          c.fill();
        }
      }
      const t3 = age / 1000;
      if (t3 < 1) {
        const rise = reduceMotion ? 0.5 : 0.5 + 0.5 * t3;
        c.globalAlpha = 1 - t3 * t3;
        c.font = `${Math.max(20, T * 0.85)}px ${DISPLAY_FONT}`;
        c.textAlign = "center";
        c.textBaseline = "bottom";
        c.lineWidth = 4;
        c.strokeStyle = "#0c0b14";
        const word = f.kind === "out" ? "OUT!" : "CAUGHT!";
        c.strokeText(word, cx, cy - T * rise);
        c.fillStyle = f.kind === "out" ? "#e2e8f0" : "#ff4d4d";
        c.fillText(word, cx, cy - T * rise);
      }
      c.restore();
      return age < 1000;
    }
    // coin
    const t = age / 360;
    if (t < 1) {
      c.globalAlpha = 1 - t;
      c.lineWidth = Math.max(2, T * 0.08);
      c.strokeStyle = COIN_GOLD;
      c.beginPath();
      c.arc(cx, cy, T * (0.25 + (reduceMotion ? 0.3 : 0.6 * t)), 0, Math.PI * 2);
      c.stroke();
    }
    const t2 = age / 900;
    if (t2 < 1) {
      c.globalAlpha = 1 - t2 * t2;
      c.font = `800 ${Math.max(16, T * 0.62)}px ${BODY_FONT}`;
      c.textAlign = "center";
      c.textBaseline = "bottom";
      c.lineWidth = 3;
      c.strokeStyle = "#0c0b14";
      const y = cy - T * (reduceMotion ? 0.45 : 0.45 + 0.55 * t2);
      c.strokeText("+10", cx, y);
      c.fillStyle = COIN_GOLD;
      c.fillText("+10", cx, y);
    }
    c.restore();
    return age < 900;
  }

  function frame(now: number) {
    raf = requestAnimationFrame(frame);
    const c = ctx;
    if (!c || !canvas) return;
    fitCanvas();
    rebuildLayer();
    c.setTransform(1, 0, 0, 1, 0, 0);
    c.clearRect(0, 0, canvas.width, canvas.height);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (layer) c.drawImage(layer, 0, 0, mapW * T, mapH * T);

    // Until the round has placed everyone, last round's positions are stale.
    const ready = introAt > 0 || now - mountedPerf > 1200;
    if (!ready) return;

    // ── Feed the tracks, spot catches and guard mood changes ──
    const players = [...state.players.values()];
    const live: Array<{ p: PlayerState; x: number; y: number; color: string; meter: number; detected: boolean }> = [];
    for (const p of players) {
      const d = dgcPlayer(state.dgcPlayers, p.id);
      if (!d) continue;
      const color = playerColor(d.colorIndex).hex;
      const tr = playerTracks.get(p.id);
      const prev = prevCaught.get(p.id);
      if (prev !== undefined && d.timesCaught > prev && tr) {
        const at = sampleTrack(tr, now);
        fx = [...fx, { kind: p.isEliminated ? "out" : "catch", x: at.x, y: at.y, t0: now, color }];
        if (!p.isEliminated) popAt.set(p.id, now);
        playCatch();
      }
      prevCaught.set(p.id, d.timesCaught);
      if (p.isEliminated || d.x < 0 || isWallAt(tiles, mapW, mapH, d.x, d.y)) continue;
      if (!tr) playerTracks.set(p.id, makeTrack(d.x, d.y, 0, now));
      else pushTrack(tr, d.x, d.y, 0, now);
      const at = sampleTrack(playerTracks.get(p.id)!, now);
      live.push({ p, x: at.x, y: at.y, color, meter: d.detectionMeter, detected: d.isDetected });
    }

    const guards: Array<{ id: string; x: number; y: number; a: number }> = [];
    for (const g of state.guards?.values() ?? []) {
      let tr = guardTracks.get(g.id);
      if (!tr) {
        tr = makeTrack(g.x, g.y, g.facingAngle, now);
        guardTracks.set(g.id, tr);
      } else {
        pushTrack(tr, g.x, g.y, g.facingAngle, now, 2.5);
      }
      const mood = guardMood.get(g.id);
      if (!mood) {
        guardMood.set(g.id, { mode: g.guardMode, prev: g.guardMode, changedAt: now - 1000 });
      } else if (mood.mode !== g.guardMode) {
        mood.prev = mood.mode;
        mood.mode = g.guardMode;
        mood.changedAt = now;
        if (g.guardMode === "chase") playChase();
        else if (g.guardMode === "alert" && now - lastAlertSound > 1500) {
          lastAlertSound = now;
          playAlert();
        }
      }
      const at = sampleTrack(tr, now);
      guards.push({ id: g.id, x: at.x, y: at.y, a: at.a });
    }

    // ── Light, loot, people ──
    for (const g of guards) {
      const { rgb, mode } = beamColor(g.id, now);
      drawBeam(c, g.x, g.y, g.a, rgb, mode, now);
    }
    for (const coin of coins) drawCoin(c, coin, now);
    for (const l of live) drawPlayer(c, l.p, l.x, l.y, l.color, l.meter, l.detected, now);
    for (const g of guards) {
      const { mode, since } = beamColor(g.id, now);
      drawGuard(c, g.x, g.y, g.a, mode, since, now);
    }

    // ── Name tags on top; bigger with a pulse during the spawn intro (V3) ──
    const introAge = introAt > 0 ? now - introAt : Infinity;
    const introLen = reduceMotion ? INTRO_STATIC_MS : INTRO_MS;
    const inIntro = introAge < introLen;
    for (const l of live) {
      const r = T * 0.42;
      if (inIntro && !reduceMotion) {
        for (let k = 0; k < 2; k++) {
          const ph = (introAge - k * 1000) / 1000;
          if (ph < 0 || ph >= 1) continue;
          c.save();
          c.globalAlpha = 0.45 * (1 - ph);
          c.lineWidth = Math.max(2, T * 0.09);
          c.strokeStyle = l.color;
          c.beginPath();
          c.arc(l.x * T, l.y * T, r * (1 + 1.4 * ph), 0, Math.PI * 2);
          c.stroke();
          c.restore();
        }
      }
      const fontPx = inIntro ? Math.max(18, T * 0.6) : Math.max(14, T * 0.42);
      drawTag(c, l.p.name, l.color, l.x * T, l.y * T - r - T * 0.22, fontPx, 1);
    }

    fx = fx.filter((f) => drawFx(c, f, now));

    if (roundOver) {
      c.fillStyle = "rgba(4,5,14,0.45)";
      c.fillRect(0, 0, mapW * T, mapH * T);
    }
  }

  onMount(() => {
    ctx = canvas.getContext("2d");
    const offs = [room.onMessage("dgc_coins", onCoins), room.onMessage("dgc_round_over", onRoundOver)];
    clock = setInterval(() => { nowMs = Date.now(); }, 250);
    if (typeof ResizeObserver !== "undefined") {
      resizeObs = new ResizeObserver((entries) => {
        const box = entries[0]?.contentRect;
        if (!box) return;
        wrapW = box.width;
        wrapH = box.height;
      });
      resizeObs.observe(mapWrap);
    } else {
      wrapW = mapWrap.clientWidth;
      wrapH = mapWrap.clientHeight;
    }
    raf = requestAnimationFrame(frame);
    return () => {
      for (const off of offs) off();
    };
  });

  onDestroy(() => {
    cancelAnimationFrame(raf);
    if (clock) clearInterval(clock);
    resizeObs?.disconnect();
  });
</script>

<svelte:window bind:innerHeight />

<div
  class="dgc-tv theme-dark flex-1 flex min-h-0 min-w-0 bg-app-base text-app-primary"
  style="--game-accent:#a5b4fc; --game-accent-strong:#818cf8;"
  data-testid="game-screen"
>
  <!-- Map -->
  <div class="relative flex-1 min-w-0 min-h-0 p-[2vh]">
    <div class="relative h-full w-full flex items-center justify-center" bind:this={mapWrap}>
      <canvas bind:this={canvas} class="map rounded-xl" aria-label="The heist map: guards, their torch beams, coins and every player" data-testid="dgc-tv-map"></canvas>
      {#if roundOver}
        <div class="round-over" data-testid="dgc-tv-round-over" role="status">
          <p class="round-over-title">{allOut ? "Everyone's caught!" : "Time!"}</p>
          <p class="round-over-sub">
            {#if roundOver.practice}
              Practice round — no points
            {:else if cleanCount > 0}
              {cleanCount} clean escape{cleanCount === 1 ? "" : "s"} · +50 each
            {:else}
              No clean escapes this round
            {/if}
          </p>
        </div>
      {/if}
    </div>
  </div>

  <!-- Sidebar -->
  <aside class="sidebar bg-app-surface border-l border-app flex flex-col min-h-0 flex-none">
    <div class="timer-block">
      <div class="flex items-center justify-center gap-[1vh]">
        <Icon name="timer" size="clamp(1.4rem, 3.6vh, 2.4rem)" />
        {#key secsLeft}
          <span class="timer-num" class:final={finalSeconds} class:tick={finalSeconds && !reduceMotion} data-testid="timer">{secsLeft}</span>
        {/key}
      </div>
      <div class="timer-bar" aria-hidden="true">
        <div class="timer-fill" class:final={finalSeconds} style="transform:scaleX({timeFrac})"></div>
      </div>
      <p class="round-label">{getRoundProgressLabel(state)}</p>
    </div>

    <ul class="rows" bind:clientHeight={listH}>
      {#each shown as row (row.p.id)}
        <li class="row" class:out={row.p.isEliminated} bind:clientHeight={rowH} data-testid="dgc-tv-row">
          <span class="dot" style="background:{row.color}"></span>
          <PlayerIcon player={row.p} size={iconPx} />
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-1 min-w-0">
              <span class="name truncate">{row.p.name}</span>
              {#if row.clean}<span class="clean animate-pop-in" data-testid="dgc-clean-badge">Clean</span>{/if}
            </div>
            <div class="meter"><div class="meter-fill" style="transform:scaleX({row.meter / 100});background:{meterArcColor(row.meter)}"></div></div>
          </div>
          {#if row.coins > 0}<span class="coins"><Icon name="coin" size="1em" />{row.coins}</span>{/if}
          {#if row.benched}
            <span class="status">Waiting</span>
          {:else if !row.p.isConnected}
            <span class="status">Offline</span>
          {:else}
            <span class="pips" aria-label="{row.caught} of {CATCH_LIMIT} catches">
              {#each [0, 1, 2] as k}
                <span class="pip" class:used={k < row.caught}><Icon name="strike" size="1em" /></span>
              {/each}
            </span>
          {/if}
        </li>
      {/each}
      {#if hidden > 0}
        <li class="more">+{hidden} more</li>
      {/if}
    </ul>

    <div class="legend">
      <span><Icon name="torch" size="1.3em" /> Stay out of the light</span>
      <span><Icon name="coin" size="1.3em" /> Coin +10</span>
    </div>
  </aside>
</div>

<style>
  .dgc-tv {
    font-size: clamp(0.8rem, 1.9vh, 1.3rem);
  }
  .map {
    display: block;
    box-shadow: 0 2vh 5vh -2vh rgba(0, 0, 0, 0.7), 0 0 0 1px rgba(255, 255, 255, 0.06);
  }
  .round-over {
    position: absolute;
    inset: 0;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 1vh;
    pointer-events: none;
    animation: pop-in 460ms cubic-bezier(0.2, 0.9, 0.3, 1.2) both;
  }
  .round-over-title {
    font-family: var(--font-display);
    font-size: clamp(3rem, 14vh, 9rem);
    line-height: 0.9;
    letter-spacing: 0.04em;
    color: var(--pop-yellow);
    text-shadow: 0 0.6vh 0 #0c0b14, 0 0 4vh rgba(255, 216, 77, 0.45);
  }
  .round-over-sub {
    font-weight: 800;
    font-size: clamp(1rem, 3vh, 1.8rem);
    color: var(--text-primary);
    background: rgba(12, 11, 20, 0.72);
    padding: 0.6vh 1.6vh;
    border-radius: 999px;
  }

  .sidebar {
    width: clamp(13rem, 21vw, 19rem);
    padding: 2vh 1.6vh;
    gap: 1.6vh;
  }
  .timer-block {
    text-align: center;
  }
  .timer-num {
    display: inline-block;
    font-family: var(--font-display);
    font-size: clamp(2.6rem, 9vh, 5.5rem);
    line-height: 0.95;
    font-variant-numeric: tabular-nums;
    color: var(--text-primary);
  }
  .timer-num.final {
    color: #ff6b6b;
  }
  .timer-num.tick {
    animation: dgc-tick 420ms ease-out both;
  }
  @keyframes dgc-tick {
    0% { transform: scale(1.08); }
    100% { transform: scale(1); }
  }
  .timer-bar {
    margin-top: 0.8vh;
    height: 0.7vh;
    min-height: 4px;
    border-radius: 999px;
    background: var(--bg-surface-dim);
    overflow: hidden;
  }
  .timer-fill {
    height: 100%;
    width: 100%;
    transform-origin: left center;
    background: var(--game-accent);
    transition: transform 250ms linear;
  }
  .timer-fill.final {
    background: #ff6b6b;
  }
  .round-label {
    margin-top: 0.8vh;
    font-size: 0.8em;
    font-weight: 700;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: var(--text-muted);
  }

  .rows {
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .row {
    display: flex;
    align-items: center;
    gap: 0.9vh;
    min-height: clamp(30px, 5vh, 52px);
    padding: 0.3vh 0.8vh;
    border-radius: 0.9vh;
    background: var(--bg-surface-alt);
  }
  .row.out {
    opacity: 0.5;
  }
  .row.out .name {
    text-decoration: line-through;
  }
  .dot {
    width: 0.8em;
    height: 0.8em;
    border-radius: 999px;
    flex: none;
    box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.85);
  }
  .name {
    font-weight: 700;
    color: var(--text-primary);
  }
  .clean {
    flex: none;
    font-size: 0.7em;
    font-weight: 800;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    padding: 0.1em 0.5em;
    border-radius: 999px;
    color: #0c0b14;
    background: var(--pop-lime);
  }
  .meter {
    margin-top: 0.4vh;
    height: 3px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.08);
    overflow: hidden;
  }
  .meter-fill {
    height: 100%;
    width: 100%;
    transform-origin: left center;
    transition: transform 120ms linear;
  }
  .coins {
    display: inline-flex;
    align-items: center;
    gap: 0.2em;
    font-weight: 800;
    font-variant-numeric: tabular-nums;
    color: var(--pop-yellow);
  }
  .pips {
    display: inline-flex;
    gap: 0.15em;
    font-size: 0.95em;
  }
  .pip {
    display: inline-flex;
    opacity: 0.22;
    filter: grayscale(1);
  }
  .pip.used {
    opacity: 1;
    filter: none;
  }
  .status {
    font-size: 0.75em;
    font-weight: 700;
    color: var(--text-muted);
  }
  .more {
    font-size: 0.85em;
    color: var(--text-muted);
    padding: 0 0.8vh;
  }
  .legend {
    display: flex;
    flex-direction: column;
    gap: 0.6vh;
    font-size: 0.82em;
    font-weight: 600;
    color: var(--text-secondary);
  }
  .legend span {
    display: inline-flex;
    align-items: center;
    gap: 0.5em;
  }
  @media (prefers-reduced-motion: reduce) {
    .round-over {
      animation: none;
    }
    .timer-fill,
    .meter-fill {
      transition: none;
    }
  }
</style>
