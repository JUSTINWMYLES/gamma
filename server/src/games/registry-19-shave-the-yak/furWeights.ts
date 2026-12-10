/**
 * server/src/games/registry-19-shave-the-yak/furWeights.ts
 *
 * What each fur texel is worth toward "% of the yak shaved".
 *
 * The phone wraps each fur shell (body and head) in a full equirectangular UV
 * texture (three.js SphereGeometry), and the server mirrors each texture with
 * one mask cell per texel. Counting cells had two problems:
 *
 *   1. Some texels sit inside another part of the yak: head fur buried in the
 *      body or the snout, body fur inside the head or the legs. A raycast
 *      always hits that other part first, so they can never be shaved. They
 *      were about 13 % of all cells, which capped a perfect shave at ~86 %
 *      and made the S rank unreachable.
 *   2. Rows near a shell's poles cover far less skin than rows at its
 *      equator, so scrubbing the top of the back filled the bar about 2.5×
 *      faster per patch of skin than scrubbing a flank.
 *
 * So every texel gets a weight: the patch of fur surface it covers (world
 * units², from the shell's parametric area element), or 0 when that patch is
 * buried inside another part. Shaved % = shaved weight / total weight, so a
 * fully shaved yak reads 100 % and the bar follows the skin you can see.
 *
 * The geometry below is a read-only copy of `buildYak()` in
 * client/app/src/games/player/ShaveYak.svelte (positions, radii, scales). It
 * only describes the yak's shape for scoring and never changes how the yak
 * looks. If the model is ever edited, update these numbers to match (the
 * tests pin the totals).
 */

export type Vec3 = readonly [number, number, number];

/** An axis-aligned ellipsoid, optionally turned about Z (the ears). */
interface Ellipsoid {
  kind: "ellipsoid";
  centre: Vec3;
  radii: Vec3;
  rotZ?: number;
}

/** A vertical capped cylinder / frustum (CylinderGeometry: radiusTop at +h/2). */
interface Frustum {
  kind: "frustum";
  centre: Vec3;
  height: number;
  radiusTop: number;
  radiusBottom: number;
}

/** A TubeGeometry along a quadratic Bezier (horns, tail). */
interface Tube {
  kind: "tube";
  /** Polyline sampled from the curve (built once). */
  path: Vec3[];
  radius: number;
  min: Vec3;
  max: Vec3;
}

type Solid = Ellipsoid | Frustum | Tube;

/** A fur shell: a sphere of radius 1 scaled by `radii`, centred at `centre`. */
export interface FurShell {
  centre: Vec3;
  radii: Vec3;
}

// ── The yak's shape (mirrors buildYak) ─────────────────────────────────────

/** Body fur: SphereGeometry(1) scaled (1.42, 1.02, 1.02) at (0, 0.3, 0). */
export const BODY_FUR_SHELL: FurShell = { centre: [0, 0.3, 0], radii: [1.42, 1.02, 1.02] };
/** Head fur: SphereGeometry(0.57) scaled (1, 0.92, 0.92) at (0, 0.95, 0.8). */
export const HEAD_FUR_SHELL: FurShell = {
  centre: [0, 0.95, 0.8],
  radii: [0.57, 0.57 * 0.92, 0.57 * 0.92],
};

function ellipsoid(centre: Vec3, radii: Vec3, rotZ?: number): Ellipsoid {
  return { kind: "ellipsoid", centre, radii, rotZ };
}

function sphere(centre: Vec3, r: number): Ellipsoid {
  return ellipsoid(centre, [r, r, r]);
}

function tube(p0: Vec3, p1: Vec3, p2: Vec3, radius: number): Tube {
  const path: Vec3[] = [];
  const steps = 48;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const a = (1 - t) * (1 - t);
    const b = 2 * (1 - t) * t;
    const c = t * t;
    path.push([
      a * p0[0] + b * p1[0] + c * p2[0],
      a * p0[1] + b * p1[1] + c * p2[1],
      a * p0[2] + b * p1[2] + c * p2[2],
    ]);
  }
  const lo = (k: number) => Math.min(...path.map((p) => p[k])) - radius;
  const hi = (k: number) => Math.max(...path.map((p) => p[k])) + radius;
  return { kind: "tube", path, radius, min: [lo(0), lo(1), lo(2)], max: [hi(0), hi(1), hi(2)] };
}

const LEG_SPOTS: [number, number][] = [
  [-0.55, 0.4],
  [0.55, 0.4],
  [-0.5, -0.5],
  [0.5, -0.5],
];

/** Every solid, non-fur part of the yak (group-local coordinates). */
const SOLID_PARTS: Solid[] = [
  ellipsoid([0, 0.3, 0], [1.4, 1, 1]), // body skin
  ellipsoid([0, 0.95, 0.8], [0.55, 0.495, 0.495]), // head skin
  ellipsoid([0, 0.78, 1.25], [0.264, 0.176, 0.22]), // snout
  sphere([-0.08, 0.78, 1.42], 0.04), // nostrils
  sphere([0.08, 0.78, 1.42], 0.04),
  sphere([-0.2, 1.05, 1.15], 0.1), // eyes
  sphere([0.2, 1.05, 1.15], 0.1),
  sphere([-0.2, 1.05, 1.24], 0.055), // pupils
  sphere([0.2, 1.05, 1.24], 0.055),
  sphere([-0.17, 1.08, 1.24], 0.025), // eye highlights
  sphere([0.23, 1.08, 1.24], 0.025),
  tube([-0.25, 1.3, 0.75], [-0.45, 1.7, 0.6], [-0.35, 1.85, 0.5], 0.06), // horns
  tube([0.25, 1.3, 0.75], [0.45, 1.7, 0.6], [0.35, 1.85, 0.5], 0.06),
  ellipsoid([-0.45, 1.05, 0.65], [0.12 * 1.6, 0.12 * 0.6, 0.12], 0.3), // ears
  ellipsoid([0.45, 1.05, 0.65], [0.12 * 1.6, 0.12 * 0.6, 0.12], -0.3),
  ...LEG_SPOTS.map(
    ([x, z]): Frustum => ({ kind: "frustum", centre: [x, -0.4, z], height: 0.7, radiusTop: 0.12, radiusBottom: 0.1 }),
  ),
  ...LEG_SPOTS.map(
    ([x, z]): Frustum => ({ kind: "frustum", centre: [x, -0.8, z], height: 0.12, radiusTop: 0.12, radiusBottom: 0.13 }),
  ),
  tube([0, 0.5, -1.0], [0, 1.0, -1.3], [0.1, 1.2, -1.15], 0.05), // tail
  sphere([0.1, 1.2, -1.15], 0.1), // tail tuft
];

function shellSolid(shell: FurShell): Ellipsoid {
  return ellipsoid(shell.centre, shell.radii);
}

// ── Inside tests ───────────────────────────────────────────────────────────

function insideEllipsoid(p: Vec3, e: Ellipsoid): boolean {
  let x = p[0] - e.centre[0];
  let y = p[1] - e.centre[1];
  const z = p[2] - e.centre[2];
  if (e.rotZ) {
    // The mesh is rotated by rotZ: undo it to test in the ellipsoid's frame.
    const c = Math.cos(-e.rotZ);
    const s = Math.sin(-e.rotZ);
    const rx = c * x - s * y;
    const ry = s * x + c * y;
    x = rx;
    y = ry;
  }
  const nx = x / e.radii[0];
  const ny = y / e.radii[1];
  const nz = z / e.radii[2];
  return nx * nx + ny * ny + nz * nz < 1;
}

function insideFrustum(p: Vec3, f: Frustum): boolean {
  const dy = p[1] - f.centre[1];
  if (Math.abs(dy) > f.height / 2) return false;
  const t = (dy + f.height / 2) / f.height;
  const r = f.radiusBottom + (f.radiusTop - f.radiusBottom) * t;
  const dx = p[0] - f.centre[0];
  const dz = p[2] - f.centre[2];
  return dx * dx + dz * dz < r * r;
}

function insideTube(p: Vec3, tb: Tube): boolean {
  for (let k = 0; k < 3; k++) if (p[k] < tb.min[k] || p[k] > tb.max[k]) return false;
  const r2 = tb.radius * tb.radius;
  for (let i = 1; i < tb.path.length; i++) {
    const a = tb.path[i - 1];
    const b = tb.path[i];
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abz = b[2] - a[2];
    const len2 = abx * abx + aby * aby + abz * abz;
    const t = len2 > 0
      ? Math.max(0, Math.min(1, ((p[0] - a[0]) * abx + (p[1] - a[1]) * aby + (p[2] - a[2]) * abz) / len2))
      : 0;
    const dx = p[0] - (a[0] + abx * t);
    const dy = p[1] - (a[1] + aby * t);
    const dz = p[2] - (a[2] + abz * t);
    if (dx * dx + dy * dy + dz * dz < r2) return true;
  }
  return false;
}

function insideSolid(p: Vec3, s: Solid): boolean {
  switch (s.kind) {
    case "ellipsoid":
      return insideEllipsoid(p, s);
    case "frustum":
      return insideFrustum(p, s);
    case "tube":
      return insideTube(p, s);
  }
}

// ── Weight tables ──────────────────────────────────────────────────────────

export interface FurWeightTable {
  width: number;
  height: number;
  /** Per-cell weight (row-major, row 0 = the shell's top pole). 0 = buried. */
  weights: Float32Array;
  /** Sum of `weights` (world units² of visible fur on this shell). */
  total: number;
  /** Cells with weight 0 (buried inside another part). */
  buriedCells: number;
}

/**
 * Weigh every cell of a `width × height` mask laid over `shell` the way
 * three.js lays its UVs: column → longitude φ = u·2π, row → colatitude
 * θ = v·π from the top pole (the phone's canvas y = (1 − uv.y) · H).
 */
function buildFurWeightTable(
  shell: FurShell,
  width: number,
  height: number,
  occluders: readonly Solid[],
): FurWeightTable {
  const weights = new Float32Array(width * height);
  const [a, b, c] = shell.radii;
  const dTheta = Math.PI / height;
  const dPhi = (2 * Math.PI) / width;
  let total = 0;
  let buriedCells = 0;
  for (let y = 0; y < height; y++) {
    const theta = (y + 0.5) * dTheta;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);
    for (let x = 0; x < width; x++) {
      const phi = (x + 0.5) * dPhi;
      const sinP = Math.sin(phi);
      const cosP = Math.cos(phi);
      // SphereGeometry vertex: (−cosφ·sinθ, cosθ, sinφ·sinθ), then scaled.
      const p: Vec3 = [
        shell.centre[0] - a * cosP * sinT,
        shell.centre[1] + b * cosT,
        shell.centre[2] + c * sinP * sinT,
      ];
      let buried = false;
      for (const s of occluders) {
        if (insideSolid(p, s)) {
          buried = true;
          break;
        }
      }
      if (buried) {
        buriedCells++;
        continue;
      }
      const idx = y * width + x;
      // |∂p/∂θ × ∂p/∂φ| — the area element of the scaled sphere.
      const cx = b * c * cosP * sinT * sinT;
      const cy = a * c * cosT * sinT;
      const cz = a * b * sinP * sinT * sinT;
      const w = Math.sqrt(cx * cx + cy * cy + cz * cz) * dTheta * dPhi;
      weights[idx] = w;
      total += weights[idx]; // sum the stored float32 so totals match shaved sums
    }
  }
  return { width, height, weights, total, buriedCells };
}

const cache = new Map<string, { body: FurWeightTable; head: FurWeightTable }>();

/**
 * The body and head weight tables for masks of the given sizes (built once
 * per size; the yak never changes shape).
 */
export function getFurWeights(
  bodyW: number,
  bodyH: number,
  headW: number,
  headH: number,
): { body: FurWeightTable; head: FurWeightTable } {
  const key = `${bodyW}x${bodyH}:${headW}x${headH}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const tables = {
    body: buildFurWeightTable(BODY_FUR_SHELL, bodyW, bodyH, [shellSolid(HEAD_FUR_SHELL), ...SOLID_PARTS]),
    head: buildFurWeightTable(HEAD_FUR_SHELL, headW, headH, [shellSolid(BODY_FUR_SHELL), ...SOLID_PARTS]),
  };
  cache.set(key, tables);
  return tables;
}
