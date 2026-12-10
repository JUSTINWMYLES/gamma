/**
 * escapeMaze.ts — Escape Maze (registry-04) client helpers shared by the
 * phone (close-up map) and the TV (whole maze): wire types, the runner
 * palette (indexed by the server's colour slot, so a player's colour is the
 * same on both screens and survives a refresh), and the canvas painters.
 *
 * The maze art is intentionally dark in both themes: a near-black floor with
 * raised emerald-stone walls (top face ≥ 4:1 against the floor).
 */
import { getIcon, type IconName } from "../../lib/icons";

// ── Wire types ────────────────────────────────────────────────────────────────

export const TILE_WALL = 0;
export const TILE_PATH = 1;
export const TILE_EXIT = 2;
export const TILE_START = 3;

export type MazeDirection = "up" | "down" | "left" | "right";

export const DIRECTIONS: readonly MazeDirection[] = ["up", "right", "down", "left"];

export function isMazeDirection(value: unknown): value is MazeDirection {
  return value === "up" || value === "down" || value === "left" || value === "right";
}

/** Degrees to rotate an up-pointing arrow to face `dir`. */
export function directionAngle(dir: string): number {
  return dir === "right" ? 90 : dir === "down" ? 180 : dir === "left" ? 270 : 0;
}

export function directionLabel(dir: string): string {
  return dir ? dir.charAt(0).toUpperCase() + dir.slice(1) : "";
}

export interface MazeLayout {
  width: number;
  height: number;
  startX: number;
  startY: number;
  exitX: number;
  exitY: number;
  tiles: number[];
}

/** `maze_generated`, validated. Null when the payload is unusable. */
export function parseMazeLayout(msg: unknown): MazeLayout | null {
  if (!msg || typeof msg !== "object") return null;
  const m = msg as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : -1);
  const width = num(m.width);
  const height = num(m.height);
  if (width <= 0 || height <= 0 || width > 200 || height > 200) return null;
  const tiles = Array.isArray(m.tiles) && m.tiles.length === width * height ? m.tiles.map((t) => Number(t) || 0) : null;
  if (!tiles) return null;
  return {
    width,
    height,
    startX: num(m.startX),
    startY: num(m.startY),
    exitX: num(m.exitX),
    exitY: num(m.exitY),
    tiles,
  };
}

export interface MazeRunnerPosition {
  id: string;
  name: string;
  x: number;
  y: number;
  escaped: boolean;
  /** Server colour slot (stable for the whole game). */
  color: number;
}

export interface MazeTeamPosition {
  teamId: number;
  x: number;
  y: number;
  escaped: boolean;
}

export interface MazeTeamMember {
  id: string;
  name: string;
  direction: string;
}

export interface MazeRecapRunner {
  id: string;
  name: string;
  color: number;
  team: boolean;
  escaped: boolean;
  order: number;
  timeMs: number;
  tilesFromExit: number;
  /** Flat tile indices of every tile the runner stepped on, in order. */
  trail: number[];
}

/** `maze_round_over` as the TV gets it. */
export interface MazeDisplayRecap {
  mode: "individual" | "team";
  practice: boolean;
  reason: "escaped" | "time";
  startTiles: number;
  runners: MazeRecapRunner[];
  fastest: { name: string; color: number; team: boolean; timeMs: number } | null;
  closest: { name: string; color: number; team: boolean; tilesFromExit: number } | null;
}

/** `maze_round_over` as a phone gets it. */
export interface MazePhoneRecap {
  mode: "individual" | "team";
  practice: boolean;
  reason: "escaped" | "time";
  spectator: boolean;
  escaped: boolean;
  order: number;
  timeMs: number;
  tilesFromExit: number;
  startTiles: number;
  points: number;
  fastest: { name: string; timeMs: number } | null;
}

export function formatSeconds(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

/** Medal icon for the first three escapes. */
export function medalIcon(order: number): IconName | null {
  return order === 1 ? "medal-1" : order === 2 ? "medal-2" : order === 3 ? "medal-3" : null;
}

// ── Colours ──────────────────────────────────────────────────────────────────

export interface RunnerColor {
  /** Said on the phone ("You · Coral") so players can find themselves. */
  name: string;
  fill: string;
  /** Text colour on `fill` (the initial and the name pill). */
  ink: string;
}

const DARK_INK = "#14101f";

/**
 * Runner colours by server slot, most distinct first. All are bright enough
 * to read on the dark floor; the white ring separates them from the walls.
 */
export const RUNNER_COLORS: readonly RunnerColor[] = [
  { name: "Coral", fill: "#ff6b6b", ink: DARK_INK },
  { name: "Sky", fill: "#4cc9ff", ink: DARK_INK },
  { name: "Sun", fill: "#ffd84d", ink: DARK_INK },
  { name: "Pink", fill: "#ff5cc8", ink: DARK_INK },
  { name: "Lime", fill: "#b6f24a", ink: DARK_INK },
  { name: "Violet", fill: "#9b7bff", ink: DARK_INK },
  { name: "Orange", fill: "#ff8a3d", ink: DARK_INK },
  { name: "Aqua", fill: "#3cf2dc", ink: DARK_INK },
  { name: "Snow", fill: "#f4f1ff", ink: DARK_INK },
  { name: "Blue", fill: "#4d5ef5", ink: "#ffffff" },
  { name: "Peach", fill: "#ffc09f", ink: DARK_INK },
  { name: "Grape", fill: "#9333ea", ink: "#ffffff" },
  { name: "Mint", fill: "#7dffb0", ink: DARK_INK },
  { name: "Rose", fill: "#e11d48", ink: "#ffffff" },
  { name: "Gold", fill: "#d4a72c", ink: DARK_INK },
  { name: "Magenta", fill: "#c026d3", ink: "#ffffff" },
];

export const TEAM_COLORS: readonly RunnerColor[] = [
  { name: "Coral", fill: "#ff6b6b", ink: DARK_INK },
  { name: "Sky", fill: "#4cc9ff", ink: DARK_INK },
  { name: "Sun", fill: "#ffd84d", ink: DARK_INK },
  { name: "Pink", fill: "#ff5cc8", ink: DARK_INK },
];

const FALLBACK_COLOR: RunnerColor = { name: "Grey", fill: "#a49fbf", ink: DARK_INK };

export function runnerColor(slot: number | undefined): RunnerColor {
  if (typeof slot !== "number" || !Number.isFinite(slot) || slot < 0) return FALLBACK_COLOR;
  return RUNNER_COLORS[Math.floor(slot) % RUNNER_COLORS.length];
}

export function teamColor(teamId: number | undefined): RunnerColor {
  if (typeof teamId !== "number" || !Number.isFinite(teamId) || teamId < 0) return FALLBACK_COLOR;
  return TEAM_COLORS[Math.floor(teamId) % TEAM_COLORS.length];
}

/** The maze's own palette (dark in both themes). */
export const MAZE_ART = {
  floor: "#0b1322",
  floorGrid: "rgba(255,255,255,0.05)",
  wallTop: "#3f9e7b",
  wallFace: "#1d5945",
  wallHighlight: "#7fe0b9",
  wallShadow: "rgba(0,0,0,0.38)",
  startGlow: "rgba(60,242,220,0.22)",
  exitGlow: "255,216,77",
  exitPad: "#ffd84d",
} as const;

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace("#", "");
  const full = h.length === 3 ? h.split("").map((c) => c + c).join("") : h;
  const n = parseInt(full.slice(0, 6), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** WCAG relative luminance of a #rrggbb colour. */
export function luminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two #rrggbb colours. */
export function contrastRatio(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

/** `color-mix(in srgb, a share, b)` for #rrggbb colours. */
export function mixHex(a: string, b: string, share: number): string {
  const ca = hexToRgb(a);
  const cb = hexToRgb(b);
  const out = ca.map((v, i) => Math.round(v * share + cb[i] * (1 - share)));
  return `#${out.map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

// ── Motion ───────────────────────────────────────────────────────────────────

export function prefersReducedMotion(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
}

export function easeOutCubic(t: number): number {
  const c = Math.min(1, Math.max(0, t));
  return 1 - (1 - c) ** 3;
}

// ── Canvas painters ───────────────────────────────────────────────────────────

/** Add a rounded rectangle to `path` (Path2D.roundRect isn't everywhere yet). */
export function roundRectPath(path: Path2D | CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const rr = Math.max(0, Math.min(r, w / 2, h / 2));
  path.moveTo(x + rr, y);
  path.arcTo(x + w, y, x + w, y + h, rr);
  path.arcTo(x + w, y + h, x, y + h, rr);
  path.arcTo(x, y + h, x, y, rr);
  path.arcTo(x, y, x + w, y, rr);
  path.closePath();
}

/**
 * Draw an icon from lib/icons.ts on a canvas, centred on (cx, cy), `size`
 * px square, styled like <Icon>: on a dark surface (the maze) the outline is
 * the light tint the dark theme uses; otherwise the deep outline.
 */
export function drawCanvasIcon(
  ctx: CanvasRenderingContext2D,
  name: IconName,
  cx: number,
  cy: number,
  size: number,
  onDark = true,
): void {
  const def = getIcon(name);
  const c1 = def.colors[0];
  const c2 = def.colors[1] ?? c1;
  const c3 = def.colors[2] ?? c2;
  const c4 = def.colors[3] ?? c1;
  const deep = def.outline ?? mixHex(c1, "#1a1030", 0.28);
  const outline = onDark ? mixHex(c1, "#ffffff", 0.35) : deep;
  const strokeK = onDark ? c1 : mixHex(c1, "#1a1030", 0.78);
  const strokeK2 = onDark ? c2 : mixHex(c2, "#1a1030", 0.78);
  const fills: Record<string, string> = { f: c1, g: c2, h: c3, i: c4, w: "#ffffff", s: deep };

  ctx.save();
  ctx.translate(cx - size / 2, cy - size / 2);
  ctx.scale(size / 24, size / 24);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const part of def.parts) {
    const cls = part.c.split(" ").filter(Boolean);
    if (part.kind === "text") {
      ctx.fillStyle = deep;
      ctx.font = "800 7.5px system-ui, sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "alphabetic";
      ctx.fillText(part.text, part.x, part.y);
      continue;
    }
    let path: Path2D;
    if (part.kind === "path") {
      path = new Path2D(part.d);
    } else if (part.kind === "circle") {
      path = new Path2D();
      path.arc(part.cx, part.cy, part.r, 0, Math.PI * 2);
    } else {
      path = new Path2D();
      roundRectPath(path, part.x, part.y, part.w, part.h, part.rx);
    }
    const fillClass = cls.find((c) => c in fills);
    if (fillClass) {
      ctx.fillStyle = fills[fillClass];
      ctx.fill(path);
    }
    if (cls.includes("s") || cls.includes("s0")) continue;
    ctx.strokeStyle = cls.includes("x")
      ? "#ffffff"
      : cls.includes("dk")
        ? deep
        : cls.includes("k")
          ? strokeK
          : cls.includes("k2")
            ? strokeK2
            : outline;
    ctx.lineWidth = cls.includes("fat") ? 2.6 : cls.includes("thin") ? 1.2 : 2;
    ctx.stroke(path);
  }
  ctx.restore();
}

/**
 * Paint the static maze — floor, faint grid, raised walls (top face, a
 * darker front face and a drop shadow where a wall meets the floor below)
 * and the start marker — at `ts` px per tile, from (0, 0).
 */
export function paintMazeLayer(ctx: CanvasRenderingContext2D, maze: MazeLayout, ts: number): void {
  const { width, height, tiles } = maze;
  const W = width * ts;
  const H = height * ts;
  const isWall = (x: number, y: number) =>
    x < 0 || y < 0 || x >= width || y >= height || (tiles[y * width + x] ?? TILE_WALL) === TILE_WALL;
  const edge = Math.max(2, Math.round(ts * 0.18));
  const lip = Math.max(1, Math.round(ts * 0.06));

  ctx.fillStyle = MAZE_ART.floor;
  ctx.fillRect(0, 0, W, H);

  // Faint floor grid on the corridors.
  ctx.fillStyle = MAZE_ART.floorGrid;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (isWall(x, y)) continue;
      ctx.fillRect(x * ts, y * ts, ts, 1);
      ctx.fillRect(x * ts, y * ts, 1, ts);
    }
  }

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (!isWall(x, y)) continue;
      const px = x * ts;
      const py = y * ts;
      const frontVisible = !isWall(x, y + 1);
      const topH = frontVisible ? ts - edge : ts;

      // Top face.
      ctx.fillStyle = MAZE_ART.wallTop;
      ctx.fillRect(px, py, ts, topH);
      // Lit back edge where the wall faces an open tile above it.
      if (!isWall(x, y - 1)) {
        ctx.fillStyle = MAZE_ART.wallHighlight;
        ctx.fillRect(px, py, ts, lip);
      }
      // Front face, then its shadow on the floor tile below.
      if (frontVisible) {
        ctx.fillStyle = MAZE_ART.wallFace;
        ctx.fillRect(px, py + topH, ts, edge);
        if (y + 1 < height) {
          ctx.fillStyle = MAZE_ART.wallShadow;
          ctx.fillRect(px, py + ts, ts, Math.max(1, Math.round(edge * 0.7)));
        }
      }
    }
  }

  // Start marker: a soft disc with the walk icon.
  if (maze.startX >= 0 && maze.startY >= 0) {
    const cx = maze.startX * ts + ts / 2;
    const cy = maze.startY * ts + ts / 2;
    ctx.fillStyle = MAZE_ART.startGlow;
    ctx.beginPath();
    ctx.arc(cx, cy, ts * 0.46, 0, Math.PI * 2);
    ctx.fill();
    drawCanvasIcon(ctx, "walk", cx, cy, ts * 0.74);
  }
}

/**
 * The exit: a gold glow (its radius breathes with `pulse` 0…1) under a gold
 * pad carrying the flag icon.
 */
export function paintExit(ctx: CanvasRenderingContext2D, cx: number, cy: number, ts: number, pulse: number): void {
  const r = ts * (0.85 + 0.3 * pulse);
  const glow = ctx.createRadialGradient(cx, cy, ts * 0.2, cx, cy, r);
  glow.addColorStop(0, `rgba(${MAZE_ART.exitGlow},${0.55 + 0.2 * pulse})`);
  glow.addColorStop(1, `rgba(${MAZE_ART.exitGlow},0)`);
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = "rgba(20,16,31,0.85)";
  ctx.beginPath();
  ctx.arc(cx, cy, ts * 0.44, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = MAZE_ART.exitPad;
  ctx.lineWidth = Math.max(1.5, ts * 0.07);
  ctx.stroke();
  drawCanvasIcon(ctx, "flag", cx + ts * 0.03, cy, ts * 0.62);
}

/** A runner disc: colour fill, white ring, optional initial. */
export function paintRunnerDisc(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  r: number,
  color: RunnerColor,
  initial: string,
  ringWidth: number,
): void {
  ctx.beginPath();
  ctx.arc(cx, cy + r * 0.12, r, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(0,0,0,0.35)";
  ctx.fill();

  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = color.fill;
  ctx.fill();
  ctx.lineWidth = ringWidth;
  ctx.strokeStyle = "#ffffff";
  ctx.stroke();

  if (initial && r >= 7) {
    ctx.fillStyle = color.ink;
    ctx.font = `800 ${Math.round(r * 1.05)}px system-ui, sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(initial, cx, cy + r * 0.06);
  }
}

/** First letter of a name, upper-cased (grapheme-safe for simple emoji). */
export function initialOf(name: string): string {
  return (Array.from(name.trim())[0] ?? "?").toUpperCase();
}

/** Fan-out offsets (in tile units) for `n` runners sharing one tile. */
export function fanOffsets(n: number): Array<{ dx: number; dy: number }> {
  if (n <= 1) return [{ dx: 0, dy: 0 }];
  const radius = n <= 4 ? 0.2 : 0.28;
  return Array.from({ length: n }, (_, i) => {
    const a = -Math.PI / 2 + (i * Math.PI * 2) / n;
    return { dx: Math.cos(a) * radius, dy: Math.sin(a) * radius };
  });
}

/** Disc radius (in tiles) for a runner in a group of `n` on one tile. */
export function fanRadius(n: number): number {
  return n <= 1 ? 0.42 : n <= 4 ? 0.3 : n <= 8 ? 0.22 : 0.17;
}
