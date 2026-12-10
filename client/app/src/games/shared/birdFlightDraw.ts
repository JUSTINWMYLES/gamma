/**
 * birdFlightDraw.ts — Bird Flight's top-down lane, drawn on a canvas by the
 * TV every frame: farmland and a mown meadow scrolling past, hedgerows on
 * the course edges, the obstacles ahead (trees, telegraph poles, hot-air
 * balloons, flocks of geese), the start line and the nest, and the team's
 * bird seen from above with its wings beating at the partners' real
 * amplitudes, banking into turns, its shadow showing how high it flies,
 * feathers and a BONK! after a collision.
 *
 * Coordinates: metres on the course (x sideways, d along the course) map to
 * pixels through `laneCamera` (the bird sits low in the lane, so most of
 * the view is what's coming).
 */
import {
  KIND_BALLOON,
  KIND_FLOCK,
  KIND_POLE,
  V_MAX,
  clamp01,
  headingRad,
  laneCamera,
  type BirdCourse,
  type BirdSnap,
  type TeamColor,
} from "./birdFlight";

export interface Feather {
  x: number;
  d: number;
  vx: number;
  vd: number;
  rot: number;
  vr: number;
  /** performance.now() when it was spawned. */
  born: number;
  life: number;
  light: boolean;
}

export interface LaneScene {
  course: BirdCourse | null;
  bird: BirdSnap | null;
  color: TeamColor;
  /** Wing beat angles (deg) from the TV's WingBeat integrators. */
  wingL: number;
  wingR: number;
  feathers: Feather[];
  /** performance.now() of the team's last bonk (0 = none). */
  bonkAt: number;
  now: number;
  /** Screen shake offset (px). */
  shakeX: number;
  shakeY: number;
  /** Order the bird reached the nest in (0 = not yet). */
  nestOrder: number;
  reduced: boolean;
}

/** Small integer hash → 0…1 (stable decoration from positions). */
function hash01(a: number, b: number): number {
  let h = Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const FIELDS = ["#8cc35f", "#a9cf63", "#c9d36a", "#7db35a", "#b7c46c", "#9cc86a"];
const FIELD_ROWS = ["#7aae52", "#93ba56", "#b2bd5d", "#6ea14f", "#a2b25f", "#88b65d"];
const BALLOONS: [string, string][] = [
  ["#ff6b6b", "#fff1d6"],
  ["#5ad1ff", "#ffffff"],
  ["#ffc94a", "#ff9f43"],
  ["#a78bfa", "#ffffff"],
  ["#ff7ad9", "#fff1d6"],
];
const FLOWERS = ["#ffffff", "#ffe27a", "#ff9ecf", "#c9b6ff"];

export const BONK_SHOW_MS = 650;
export const FEATHER_LIFE_MS = 1300;

/** Spawn a puff of feathers at a bird (course metres). */
export function spawnFeathers(list: Feather[], x: number, d: number, now: number, seed: number, count = 9): void {
  for (let i = 0; i < count; i++) {
    const a = hash01(seed, i) * Math.PI * 2;
    const sp = 1.2 + hash01(seed + 7, i) * 2.6;
    list.push({
      x,
      d,
      vx: Math.cos(a) * sp,
      vd: Math.sin(a) * sp,
      rot: hash01(seed + 3, i) * Math.PI,
      vr: (hash01(seed + 5, i) - 0.5) * 9,
      born: now,
      life: FEATHER_LIFE_MS * (0.7 + hash01(seed + 9, i) * 0.5),
      light: i % 3 === 0,
    });
  }
}

/** Drop feathers that have faded out. */
export function pruneFeathers(list: Feather[], now: number): Feather[] {
  return list.filter((f) => now - f.born < f.life);
}

/** Draw one lane. `w`/`h` are CSS pixels (the context is already DPR-scaled). */
export function drawLane(ctx: CanvasRenderingContext2D, w: number, h: number, scene: LaneScene): void {
  const course = scene.course;
  const hw = course?.halfWidth ?? 6;
  const cam = laneCamera(w, h, hw);
  const s = cam.scale;
  const bird = scene.bird;
  const dCam = bird?.d ?? 0;
  const X = (x: number) => cam.cx + x * s;
  const Y = (d: number) => cam.birdY - (d - dCam) * s;
  const dMin = dCam - cam.behind - 3;
  const dMax = dCam + cam.ahead + 3;

  ctx.save();
  ctx.clearRect(0, 0, w, h);
  ctx.translate(scene.shakeX, scene.shakeY);

  // ── Farmland either side ──
  ctx.fillStyle = "#86bd5c";
  ctx.fillRect(-20, -20, w + 40, h + 40);
  const BAND = 14;
  const left = X(-hw - 0.9);
  const right = X(hw + 0.9);
  for (let k = Math.floor(dMin / BAND); k <= Math.ceil(dMax / BAND); k++) {
    const yTop = Y((k + 1) * BAND);
    const yBot = Y(k * BAND);
    for (const side of [0, 1]) {
      const pick = Math.floor(hash01(k, side + 1) * FIELDS.length);
      const x0 = side === 0 ? -20 : right;
      const x1 = side === 0 ? left : w + 20;
      if (x1 <= x0) continue;
      ctx.fillStyle = FIELDS[pick];
      ctx.fillRect(x0, yTop, x1 - x0, yBot - yTop);
      // Crop rows
      ctx.strokeStyle = FIELD_ROWS[pick];
      ctx.lineWidth = Math.max(1, s * 0.12);
      ctx.beginPath();
      const vertical = hash01(k, side + 11) < 0.5;
      if (vertical) {
        for (let x = x0 + s * 0.6; x < x1; x += s * 0.9) {
          ctx.moveTo(x, yTop);
          ctx.lineTo(x, yBot);
        }
      } else {
        for (let y = yTop + s * 0.6; y < yBot; y += s * 0.9) {
          ctx.moveTo(x0, y);
          ctx.lineTo(x1, y);
        }
      }
      ctx.stroke();
      // Field edge
      ctx.fillStyle = "rgba(60, 90, 40, 0.35)";
      ctx.fillRect(x0, yBot - 1, x1 - x0, 2);
    }
  }

  // ── The meadow (the course), mown in stripes so speed reads ──
  const STRIPE = 6;
  for (let k = Math.floor(dMin / STRIPE); k <= Math.ceil(dMax / STRIPE); k++) {
    ctx.fillStyle = k % 2 === 0 ? "#a6dc79" : "#98d26c";
    const yTop = Y((k + 1) * STRIPE);
    ctx.fillRect(X(-hw), yTop, 2 * hw * s, STRIPE * s + 1);
  }
  // Flowers
  const CELL = 3;
  for (let k = Math.floor(dMin / CELL); k <= Math.ceil(dMax / CELL); k++) {
    for (let c = 0; c < 4; c++) {
      const r = hash01(k, c + 20);
      if (r > 0.3) continue;
      const fx = -hw + (c + hash01(k, c + 30)) * (hw / 2);
      const fd = (k + hash01(k, c + 40)) * CELL;
      ctx.fillStyle = FLOWERS[Math.floor(r * 13) % FLOWERS.length];
      ctx.beginPath();
      ctx.arc(X(fx), Y(fd), Math.max(1.2, s * 0.09), 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // ── Hedgerows on the course edges ──
  for (const side of [-1, 1]) {
    const hx = side * (hw + 0.45);
    ctx.fillStyle = "#2c6e2e";
    ctx.fillRect(X(hx) - s * 0.4, -20, s * 0.8, h + 40);
    for (let k = Math.floor(dMin / 1.1); k <= Math.ceil(dMax / 1.1); k++) {
      const rr = (0.42 + hash01(k, side + 50) * 0.22) * s;
      const ox = (hash01(k, side + 60) - 0.5) * 0.3 * s;
      ctx.fillStyle = hash01(k, side + 70) < 0.5 ? "#3a8a3a" : "#337f35";
      ctx.beginPath();
      ctx.arc(X(hx) + ox, Y(k * 1.1), rr, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  // ── Start line ──
  if (dMin < 1 && dMax > -1) {
    ctx.strokeStyle = "rgba(255,255,255,0.9)";
    ctx.lineWidth = Math.max(2, s * 0.2);
    ctx.setLineDash([s * 0.6, s * 0.4]);
    ctx.beginPath();
    ctx.moveTo(X(-hw), Y(0));
    ctx.lineTo(X(hw), Y(0));
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // ── The nest line ──
  if (course && course.nest > 0 && course.nest > dMin - 4 && course.nest < dMax + 4) {
    drawNestLine(ctx, X, Y, s, hw, course.nest);
  }

  // ── Obstacles ──
  if (course) {
    const t = scene.now / 1000;
    const visible = course.obstacles.filter((o) => o.d + o.r > dMin && o.d - o.r < dMax);
    for (const o of visible) drawObstacleShadow(ctx, X(o.x), Y(o.d), o.r, o.kind, s);
    visible.forEach((o) => drawObstacle(ctx, X(o.x), Y(o.d), o.r, o.kind, s, t, Math.round(o.d * 10 + o.x * 100)));
  }

  // ── The bird ──
  const bx = X(bird?.x ?? 0);
  const by = cam.birdY;
  const v = bird?.v ?? 0;
  const alt = bird?.nested ? 0 : clamp01((v - 2) / (V_MAX - 2));
  let heading = bird ? headingRad(bird.v, bird.vx) : 0;
  if (bird?.stunned && !scene.reduced) heading += Math.sin(scene.now / 40) * 0.35;
  if (bird?.nested) drawNest(ctx, bx, by + s * 0.1, s);
  const shadowOff = (0.35 + alt * 1.5) * s;
  ctx.save();
  ctx.translate(bx + shadowOff * 0.7, by + shadowOff);
  ctx.rotate(heading);
  ctx.globalAlpha = 0.2 + (1 - alt) * 0.12;
  drawBirdTop(ctx, s * (0.85 + (1 - alt) * 0.1), null, bird?.nested ? 0 : scene.wingL, bird?.nested ? 0 : scene.wingR, !!bird?.nested);
  ctx.restore();
  ctx.save();
  ctx.translate(bx, by);
  ctx.rotate(heading);
  drawBirdTop(ctx, s * (0.95 + alt * 0.18), scene.color, bird?.nested ? 0 : scene.wingL, bird?.nested ? 0 : scene.wingR, !!bird?.nested);
  ctx.restore();

  // Dizzy stars while tumbling
  if (bird?.stunned) {
    ctx.fillStyle = "#ffe27a";
    ctx.strokeStyle = "#8a5a00";
    ctx.lineWidth = 1;
    for (let i = 0; i < 3; i++) {
      const a = scene.now / 180 + (i * Math.PI * 2) / 3;
      drawStar(ctx, bx + Math.cos(a) * s * 0.9, by - s * 0.6 + Math.sin(a) * s * 0.35, Math.max(3, s * 0.22));
    }
  }

  // ── Feathers ──
  for (const f of scene.feathers) {
    const age = (scene.now - f.born) / 1000;
    const life = f.life / 1000;
    if (age < 0 || age > life) continue;
    const drag = 1 - Math.exp(-age * 2.2);
    const fx = f.x + (f.vx / 2.2) * drag;
    const fd = f.d + (f.vd / 2.2) * drag;
    ctx.save();
    ctx.globalAlpha = 1 - age / life;
    ctx.translate(X(fx), Y(fd));
    ctx.rotate(f.rot + f.vr * age);
    ctx.fillStyle = f.light ? scene.color.light : scene.color.hex;
    ctx.strokeStyle = scene.color.deep;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.ellipse(0, 0, Math.max(3, s * 0.22), Math.max(1.4, s * 0.08), 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  // ── BONK! ──
  if (scene.bonkAt > 0) {
    const age = scene.now - scene.bonkAt;
    if (age >= 0 && age < BONK_SHOW_MS) {
      const k = age / BONK_SHOW_MS;
      const size = Math.max(14, Math.min(30, s * 1.5)) * (scene.reduced ? 1 : 0.8 + 0.5 * Math.min(1, k * 4));
      ctx.save();
      ctx.globalAlpha = 1 - k * k;
      ctx.translate(bx, by - s * 1.6 - (scene.reduced ? 0 : k * s));
      ctx.rotate(-0.12);
      ctx.font = `${Math.round(size)}px "Bebas Neue", Impact, sans-serif`;
      ctx.textAlign = "center";
      ctx.lineJoin = "round";
      ctx.lineWidth = Math.max(3, size * 0.18);
      ctx.strokeStyle = "#3b1020";
      ctx.strokeText("BONK!", 0, 0);
      ctx.fillStyle = "#ffe27a";
      ctx.fillText("BONK!", 0, 0);
      ctx.restore();
    }
  }

  ctx.restore();
}

function drawStar(ctx: CanvasRenderingContext2D, x: number, y: number, r: number): void {
  ctx.beginPath();
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rr = i % 2 === 0 ? r : r * 0.45;
    const px = x + Math.cos(a) * rr;
    const py = y + Math.sin(a) * rr;
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
}

function drawNestLine(
  ctx: CanvasRenderingContext2D,
  X: (x: number) => number,
  Y: (d: number) => number,
  s: number,
  hw: number,
  nest: number,
): void {
  // Checkered ribbon across the course.
  const sq = 0.75;
  const cols = Math.ceil((2 * hw) / sq);
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < cols; c++) {
      ctx.fillStyle = (r + c) % 2 === 0 ? "#ffffff" : "#1d1b2a";
      ctx.fillRect(X(-hw + c * sq), Y(nest + (r + 1) * sq), sq * s + 0.5, sq * s + 0.5);
    }
  }
  // A big nest with eggs just past the ribbon, and flags on the hedges.
  drawNest(ctx, X(0), Y(nest + 4), s * 1.6, true);
  for (const side of [-1, 1]) {
    const px = X(side * (hw + 0.45));
    const py = Y(nest + 1.5);
    ctx.fillStyle = "#5b3a1e";
    ctx.fillRect(px - s * 0.08, py - s * 1.6, s * 0.16, s * 1.6);
    ctx.fillStyle = "#ffd84d";
    ctx.beginPath();
    ctx.moveTo(px, py - s * 1.6);
    ctx.lineTo(px + side * -s * 1.1, py - s * 1.3);
    ctx.lineTo(px, py - s * 1.0);
    ctx.closePath();
    ctx.fill();
  }
}

function drawNest(ctx: CanvasRenderingContext2D, x: number, y: number, s: number, eggs = false): void {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = "#8a5a2b";
  ctx.strokeStyle = "#5b3a1e";
  ctx.lineWidth = Math.max(1, s * 0.07);
  ctx.beginPath();
  ctx.ellipse(0, 0, s * 0.95, s * 0.7, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = "#6b4320";
  ctx.beginPath();
  ctx.ellipse(0, 0, s * 0.6, s * 0.42, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = "#c08a4a";
  ctx.lineWidth = Math.max(1, s * 0.05);
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    ctx.moveTo(Math.cos(a) * s * 0.65, Math.sin(a) * s * 0.48);
    ctx.lineTo(Math.cos(a + 0.5) * s * 0.92, Math.sin(a + 0.5) * s * 0.66);
  }
  ctx.stroke();
  if (eggs) {
    ctx.fillStyle = "#f3f6ff";
    ctx.strokeStyle = "#8ea0c8";
    ctx.lineWidth = 1;
    for (const [ex, ey] of [[-0.22, 0.05], [0.2, -0.08], [0.05, 0.18]]) {
      ctx.beginPath();
      ctx.ellipse(ex * s, ey * s, s * 0.17, s * 0.13, 0.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }
  }
  ctx.restore();
}

function drawObstacleShadow(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, kind: number, s: number): void {
  ctx.save();
  ctx.fillStyle = "rgba(20, 50, 20, 0.22)";
  ctx.strokeStyle = "rgba(20, 50, 20, 0.2)";
  if (kind === KIND_POLE) {
    ctx.lineWidth = Math.max(2, s * 0.16);
    ctx.lineCap = "round";
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + s * 1.3, y + s * 1.8);
    ctx.stroke();
  } else if (kind === KIND_BALLOON) {
    ctx.beginPath();
    ctx.ellipse(x + r * s * 0.9, y + r * s * 1.2, r * s * 0.85, r * s * 0.75, 0, 0, Math.PI * 2);
    ctx.fill();
  } else if (kind === KIND_FLOCK) {
    // A soft danger disc (the flock moves within it).
    ctx.fillStyle = "rgba(20, 50, 20, 0.1)";
    ctx.beginPath();
    ctx.arc(x + s * 0.3, y + s * 0.45, r * s, 0, Math.PI * 2);
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(x + r * s * 0.35, y + r * s * 0.45, r * s, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawObstacle(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, kind: number, s: number, t: number, id: number): void {
  const R = r * s;
  ctx.save();
  ctx.translate(x, y);
  if (kind === KIND_POLE) {
    // A telegraph pole from above: the post top, the cross-arm, insulators.
    ctx.fillStyle = "#6b4426";
    ctx.strokeStyle = "#3b2416";
    ctx.lineWidth = Math.max(1, s * 0.06);
    ctx.fillRect(-s * 0.95, -s * 0.09, s * 1.9, s * 0.18);
    ctx.strokeRect(-s * 0.95, -s * 0.09, s * 1.9, s * 0.18);
    ctx.beginPath();
    ctx.arc(0, 0, s * 0.24, 0, Math.PI * 2);
    ctx.fillStyle = "#8a5a33";
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#e8f2ff";
    for (const ix of [-0.78, -0.38, 0.38, 0.78]) {
      ctx.beginPath();
      ctx.arc(ix * s, 0, Math.max(1.2, s * 0.08), 0, Math.PI * 2);
      ctx.fill();
    }
    // Hit area hint
    ctx.strokeStyle = "rgba(59, 36, 22, 0.35)";
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  } else if (kind === KIND_BALLOON) {
    // A hot-air balloon from above: striped gores around a crown.
    const [c1, c2] = BALLOONS[Math.abs(id) % BALLOONS.length];
    const gores = 10;
    for (let i = 0; i < gores; i++) {
      ctx.fillStyle = i % 2 === 0 ? c1 : c2;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.arc(0, 0, R, (i / gores) * Math.PI * 2, ((i + 1) / gores) * Math.PI * 2);
      ctx.closePath();
      ctx.fill();
    }
    ctx.strokeStyle = "#3b2a4a";
    ctx.lineWidth = Math.max(1.2, s * 0.07);
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = "#3b2a4a";
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.16, 0, Math.PI * 2);
    ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.6)";
    ctx.lineWidth = Math.max(1.5, s * 0.1);
    ctx.beginPath();
    ctx.arc(0, 0, R * 0.72, Math.PI * 1.1, Math.PI * 1.45);
    ctx.stroke();
  } else if (kind === KIND_FLOCK) {
    // Geese circling: grey Vs on a slow loop around the hit area.
    ctx.strokeStyle = "rgba(80, 80, 110, 0.35)";
    ctx.setLineDash([4, 4]);
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
    for (let i = 0; i < 4; i++) {
      const a = t * 0.9 + (i * Math.PI) / 2 + id;
      const gx = Math.cos(a) * R * 0.55;
      const gy = Math.sin(a) * R * 0.55;
      const flap = 0.55 + 0.45 * Math.abs(Math.sin(t * 7 + i));
      ctx.save();
      ctx.translate(gx, gy);
      ctx.rotate(a + Math.PI);
      ctx.strokeStyle = "#46465e";
      ctx.lineWidth = Math.max(1.6, s * 0.12);
      ctx.lineCap = "round";
      ctx.beginPath();
      ctx.moveTo(-s * 0.45 * flap, -s * 0.18);
      ctx.lineTo(0, s * 0.08);
      ctx.lineTo(s * 0.45 * flap, -s * 0.18);
      ctx.stroke();
      ctx.fillStyle = "#f4f4f8";
      ctx.beginPath();
      ctx.arc(0, s * 0.06, Math.max(1.5, s * 0.1), 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  } else {
    // A round tree canopy.
    ctx.fillStyle = "#3f9a3f";
    ctx.strokeStyle = "#1f5e22";
    ctx.lineWidth = Math.max(1.2, s * 0.08);
    ctx.beginPath();
    ctx.arc(0, 0, R, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = "#4fae49";
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + id * 0.7;
      ctx.beginPath();
      ctx.arc(Math.cos(a) * R * 0.42, Math.sin(a) * R * 0.42, R * 0.42, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = "#7fd16f";
    ctx.beginPath();
    ctx.arc(-R * 0.3, -R * 0.32, R * 0.24, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/**
 * The bird from above at the origin, facing up. `s` is pixels per metre;
 * `color` null draws the shadow silhouette. Wing angles (deg) shorten the
 * wings as they rise and fall (that's what a beat looks like from above).
 */
function drawBirdTop(ctx: CanvasRenderingContext2D, s: number, color: TeamColor | null, wingL: number, wingR: number, folded: boolean): void {
  const fill = color?.hex ?? "#173d12";
  const deep = color?.deep ?? "#173d12";
  const light = color?.light ?? "#173d12";
  const span = (deg: number) => (folded ? 0.42 : 1 - 0.55 * Math.abs(Math.sin((deg * Math.PI) / 180)));

  const wing = (k: number) => {
    ctx.beginPath();
    ctx.moveTo(-0.2 * s, -0.3 * s);
    ctx.quadraticCurveTo(-0.75 * k * s, -0.48 * s, -1.35 * k * s, -0.1 * s);
    ctx.quadraticCurveTo(-1.18 * k * s, 0.1 * s, -1.02 * k * s, 0.04 * s);
    ctx.quadraticCurveTo(-0.98 * k * s, 0.28 * s, -0.76 * k * s, 0.18 * s);
    ctx.quadraticCurveTo(-0.68 * k * s, 0.4 * s, -0.48 * k * s, 0.3 * s);
    ctx.quadraticCurveTo(-0.36 * s, 0.44 * s, -0.14 * s, 0.32 * s);
    ctx.closePath();
    ctx.fillStyle = fill;
    ctx.fill();
    if (color) {
      ctx.strokeStyle = deep;
      ctx.lineWidth = Math.max(1, s * 0.06);
      ctx.stroke();
      ctx.fillStyle = light;
      ctx.globalAlpha *= 0.7;
      ctx.beginPath();
      ctx.moveTo(-0.22 * s, -0.24 * s);
      ctx.quadraticCurveTo(-0.62 * k * s, -0.36 * s, -0.98 * k * s, -0.1 * s);
      ctx.quadraticCurveTo(-0.6 * k * s, -0.02 * s, -0.2 * s, 0.06 * s);
      ctx.closePath();
      ctx.fill();
      ctx.globalAlpha /= 0.7;
    }
  };

  // Wings (left, then the right mirrored)
  wing(span(wingL));
  ctx.save();
  ctx.scale(-1, 1);
  wing(span(wingR));
  ctx.restore();

  // Tail fan
  ctx.fillStyle = color ? deep : fill;
  for (const a of [-0.35, 0, 0.35]) {
    ctx.save();
    ctx.translate(0, 0.5 * s);
    ctx.rotate(a);
    ctx.beginPath();
    ctx.ellipse(0, 0.22 * s, 0.1 * s, 0.26 * s, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }

  // Body
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.ellipse(0, 0.05 * s, 0.33 * s, 0.6 * s, 0, 0, Math.PI * 2);
  ctx.fill();
  if (!color) return;
  ctx.strokeStyle = deep;
  ctx.lineWidth = Math.max(1, s * 0.06);
  ctx.stroke();
  ctx.fillStyle = light;
  ctx.globalAlpha *= 0.55;
  ctx.beginPath();
  ctx.ellipse(0, 0.12 * s, 0.12 * s, 0.38 * s, 0, 0, Math.PI * 2);
  ctx.fill();
  ctx.globalAlpha /= 0.55;

  // Beak, head, goggle strap, eyes
  ctx.fillStyle = "#f59e0b";
  ctx.strokeStyle = "#8a4006";
  ctx.lineWidth = Math.max(1, s * 0.04);
  ctx.beginPath();
  ctx.moveTo(-0.1 * s, -0.8 * s);
  ctx.lineTo(0, -1.05 * s);
  ctx.lineTo(0.1 * s, -0.8 * s);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = fill;
  ctx.strokeStyle = deep;
  ctx.lineWidth = Math.max(1, s * 0.06);
  ctx.beginPath();
  ctx.arc(0, -0.62 * s, 0.27 * s, 0, Math.PI * 2);
  ctx.fill();
  ctx.stroke();
  ctx.strokeStyle = "#3b2416";
  ctx.lineWidth = Math.max(1.2, s * 0.08);
  ctx.beginPath();
  ctx.moveTo(-0.26 * s, -0.56 * s);
  ctx.quadraticCurveTo(0, -0.47 * s, 0.26 * s, -0.56 * s);
  ctx.stroke();
  for (const ex of [-0.14, 0.14]) {
    ctx.fillStyle = "#ffffff";
    ctx.beginPath();
    ctx.arc(ex * s, -0.72 * s, Math.max(1.4, 0.075 * s), 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#1a1030";
    ctx.beginPath();
    ctx.arc(ex * s, -0.74 * s, Math.max(0.8, 0.04 * s), 0, Math.PI * 2);
    ctx.fill();
  }
}
