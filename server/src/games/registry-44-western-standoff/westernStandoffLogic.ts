import { seededRng } from "../../utils/rng";

/**
 * Western Standoff pose math (server copy).
 *
 * MIRRORED on the phone in `client/app/src/games/shared/westernStandoffPose.ts`
 * for the live aim feedback; `server/tests/western-standoff.test.ts` checks the
 * two agree. Change both together.
 *
 * Why a rotation matrix: `alpha` alone is the heading of the phone's TOP EDGE.
 * Held upright in portrait the top edge points at the sky and its heading is
 * meaningless; turned sideways it points left or right of the player. Raw
 * `alpha` therefore read an honest 180° turn as 90° and a quarter turn as
 * 180°. Instead we rebuild the device rotation R = Rz(α)·Rx(β)·Ry(γ) (W3C
 * DeviceOrientation, earth frame x = east, y = north, z = up; the columns of R
 * are the device X/Y/Z axes in earth coordinates) and take the heading of the
 * way the phone's BACK points — the direction a player holding it up in front
 * of them, screen toward their face, is facing. That heading does not change
 * when the phone is rolled (portrait or sideways) and has no gimbal lock.
 *
 * The one grip: phone raised in front of you, screen facing you, like aiming
 * down a sight. Calibrate in it facing away from your rival, turn around, aim
 * the same way.
 */

export interface OrientationSnapshot {
  alpha: number;
  beta: number;
  gamma: number;
}

/**
 * Turn needed between the locked facing and the shot. An honest about-face
 * reads ≈180°, so this tolerates ±55° of wobble; a quarter turn (90°) fails
 * with a wide margin.
 */
export const MIN_TURN_DELTA_DEG = 125;
/**
 * "Raised": the screen is within ~53° of vertical, i.e. the device Z axis
 * (out of the screen) is at most this far toward straight up or down.
 */
export const RAISED_MAX_SCREEN_TILT = 0.8;
/** Below this horizontal length the facing is undefined (phone lying face down). */
export const MIN_FACING_LENGTH = 0.35;
/**
 * As the screen tips toward flat (face up) the back points at the floor and
 * its heading degrades, so the top edge is blended in — a phone held flat is
 * held with the top edge pointing away from you.
 */
export const TOP_EDGE_BLEND_START = 0.75;
export const TOP_EDGE_BLEND_RANGE = 0.2;

export interface ShotValidation {
  valid: boolean;
  turnedAround: boolean;
  aimed: boolean;
  /** Turn from the locked facing in degrees (0–180), or null if unknown. */
  turnDeg: number | null;
}

/**
 * Validate an untrusted orientation payload. Every axis must be a finite
 * number (strings, null, booleans etc. are rejected rather than coerced).
 */
export function normalizeOrientation(input: { alpha?: unknown; beta?: unknown; gamma?: unknown }): OrientationSnapshot | null {
  const { alpha, beta, gamma } = input;
  if (
    typeof alpha !== "number" || typeof beta !== "number" || typeof gamma !== "number" ||
    !Number.isFinite(alpha) || !Number.isFinite(beta) || !Number.isFinite(gamma)
  ) {
    return null;
  }

  return {
    alpha: normalizeDegrees(alpha),
    beta,
    gamma,
  };
}

export function normalizeDegrees(angle: number): number {
  const normalized = angle % 360;
  return normalized < 0 ? normalized + 360 : normalized;
}

export function shortestAngleDelta(a: number, b: number): number {
  const diff = Math.abs(normalizeDegrees(a) - normalizeDegrees(b));
  return diff > 180 ? 360 - diff : diff;
}

const DEG = Math.PI / 180;

/** Row-major 3×3 device→earth rotation for W3C alpha/beta/gamma (degrees). */
export function orientationMatrix(o: OrientationSnapshot): number[] {
  const a = o.alpha * DEG;
  const b = o.beta * DEG;
  const g = o.gamma * DEG;
  const ca = Math.cos(a), sa = Math.sin(a);
  const cb = Math.cos(b), sb = Math.sin(b);
  const cg = Math.cos(g), sg = Math.sin(g);
  return [
    ca * cg - sa * sb * sg, -sa * cb, ca * sg + sa * sb * cg,
    sa * cg + ca * sb * sg, ca * cb, sa * sg - ca * sb * cg,
    -cb * sg, sb, cb * cg,
  ];
}

/**
 * Heading (degrees counter-clockwise from the sensor's reference, like
 * `alpha`) of the direction the player holding the phone faces, or null when
 * it can't be told (phone lying face down).
 */
export function facingHeadingDeg(o: OrientationSnapshot): number | null {
  const r = orientationMatrix(o);
  const screenUp = r[8];
  const blend = Math.min(1, Math.max(0, (screenUp - TOP_EDGE_BLEND_START) / TOP_EDGE_BLEND_RANGE));
  // Back of the phone (−Z) plus, near flat, the top edge (+Y); horizontal part.
  const east = -r[2] + blend * r[1];
  const north = -r[5] + blend * r[4];
  if (Math.hypot(east, north) < MIN_FACING_LENGTH) return null;
  return normalizeDegrees(Math.atan2(-east, north) / DEG);
}

/** Phone held up (screen roughly vertical), not lying flat at the hip. */
export function isPhoneRaised(o: OrientationSnapshot): boolean {
  return Math.abs(orientationMatrix(o)[8]) <= RAISED_MAX_SCREEN_TILT;
}

/** A calibration needs a readable facing. */
export function isCalibrationPose(o: OrientationSnapshot): boolean {
  return facingHeadingDeg(o) !== null;
}

/** Degrees turned (0–180) from the baseline's facing, or null if unknown. */
export function turnDeltaDeg(baseline: OrientationSnapshot, current: OrientationSnapshot): number | null {
  const from = facingHeadingDeg(baseline);
  const to = facingHeadingDeg(current);
  if (from === null || to === null) return null;
  return shortestAngleDelta(from, to);
}

export function isTurnedAround(
  baseline: OrientationSnapshot,
  current: OrientationSnapshot,
  minTurnDeltaDeg: number = MIN_TURN_DELTA_DEG,
): boolean {
  const turn = turnDeltaDeg(baseline, current);
  return turn !== null && turn >= minTurnDeltaDeg;
}

export function validateShotPose(
  baseline: OrientationSnapshot,
  current: OrientationSnapshot,
): ShotValidation {
  const turnDeg = turnDeltaDeg(baseline, current);
  const turnedAround = turnDeg !== null && turnDeg >= MIN_TURN_DELTA_DEG;
  const aimed = isPhoneRaised(current) && facingHeadingDeg(current) !== null;
  return {
    valid: turnedAround && aimed,
    turnedAround,
    aimed,
    turnDeg,
  };
}

/**
 * False start (turning before the draw) = being in a pose that could have
 * fired: turned ≥ MIN_TURN_DELTA_DEG with the phone raised (the same check a
 * shot passes), and the top edge not hanging down. Only a raised phone gives a
 * trustworthy facing: nearly flat AND sideways, the heading drifts by up to
 * ~90°, so pacing could read as a turn. And `R[7]` (= sin β) is the top edge's
 * "up" component: an arm dangling at the player's side points it at the
 * floor, where the back of the phone can face anywhere (even "behind" a player
 * still facing away). An early turn with the phone lowered isn't flagged, but
 * it can't fire either until the phone comes up.
 */
export const FALSE_START_MIN_TOP_UP = -0.5;
/**
 * The phone only reports a false start once the early turn has been held
 * this long, so a sensor spike or a quick glance doesn't count.
 */
export const FALSE_START_HOLD_MS = 300;

export function isFalseStartPose(baseline: OrientationSnapshot, current: OrientationSnapshot): boolean {
  if (!validateShotPose(baseline, current).valid) return false;
  return orientationMatrix(current)[7] >= FALSE_START_MIN_TOP_UP;
}

export function pickDeterministicWinner(playerIds: string[], seed: number): string {
  if (playerIds.length === 0) return "";
  if (playerIds.length === 1) return playerIds[0] ?? "";
  const rng = seededRng(seed);
  return playerIds[Math.floor(rng() * playerIds.length)] ?? playerIds[0] ?? "";
}

/** Seeded "Steady…" hold before the draw, in [minMs, maxMs]. */
export function pickSteadyHoldMs(seed: number, minMs: number, maxMs: number): number {
  const rng = seededRng(seed);
  return Math.round(minMs + rng() * (maxMs - minMs));
}
