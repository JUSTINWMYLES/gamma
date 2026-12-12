/**
 * client/app/src/games/shared/westernStandoffPose.ts
 *
 * Western Standoff pose math for the phone's live aim feedback. MIRRORS
 * `server/src/games/registry-44-western-standoff/westernStandoffLogic.ts`
 * (the server is authoritative); `server/tests/western-standoff.test.ts`
 * checks the two agree. Change both together.
 *
 * The facing is the heading of the way the phone's back points (from the
 * full alpha/beta/gamma rotation), not raw `alpha`, so it reads the same in
 * portrait or sideways and an honest about-face reads ≈180°.
 */

export interface OrientationSnapshot {
  alpha: number;
  beta: number;
  gamma: number;
}

export const MIN_TURN_DELTA_DEG = 125;
export const RAISED_MAX_SCREEN_TILT = 0.8;
export const MIN_FACING_LENGTH = 0.35;
export const TOP_EDGE_BLEND_START = 0.75;
export const TOP_EDGE_BLEND_RANGE = 0.2;

const DEG = Math.PI / 180;

export function normalizeDegrees(angle: number): number {
  const normalized = angle % 360;
  return normalized < 0 ? normalized + 360 : normalized;
}

export function shortestAngleDelta(a: number, b: number): number {
  const diff = Math.abs(normalizeDegrees(a) - normalizeDegrees(b));
  return diff > 180 ? 360 - diff : diff;
}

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

export function facingHeadingDeg(o: OrientationSnapshot): number | null {
  const r = orientationMatrix(o);
  const screenUp = r[8];
  const blend = Math.min(1, Math.max(0, (screenUp - TOP_EDGE_BLEND_START) / TOP_EDGE_BLEND_RANGE));
  const east = -r[2] + blend * r[1];
  const north = -r[5] + blend * r[4];
  if (Math.hypot(east, north) < MIN_FACING_LENGTH) return null;
  return normalizeDegrees(Math.atan2(-east, north) / DEG);
}

export function isPhoneRaised(o: OrientationSnapshot): boolean {
  return Math.abs(orientationMatrix(o)[8]) <= RAISED_MAX_SCREEN_TILT;
}

export function isCalibrationPose(o: OrientationSnapshot): boolean {
  return facingHeadingDeg(o) !== null;
}

export function turnDeltaDeg(baseline: OrientationSnapshot, current: OrientationSnapshot): number | null {
  const from = facingHeadingDeg(baseline);
  const to = facingHeadingDeg(current);
  if (from === null || to === null) return null;
  return shortestAngleDelta(from, to);
}

export interface ShotValidation {
  valid: boolean;
  turnedAround: boolean;
  aimed: boolean;
  turnDeg: number | null;
}

export function validateShotPose(baseline: OrientationSnapshot, current: OrientationSnapshot): ShotValidation {
  const turnDeg = turnDeltaDeg(baseline, current);
  const turnedAround = turnDeg !== null && turnDeg >= MIN_TURN_DELTA_DEG;
  const aimed = isPhoneRaised(current) && facingHeadingDeg(current) !== null;
  return { valid: turnedAround && aimed, turnedAround, aimed, turnDeg };
}

/** Top edge not hanging down (sin β): below this the facing isn't trusted for a false start. */
export const FALSE_START_MIN_TOP_UP = -0.5;
/** An early turn must be held this long before the phone reports a false start. */
export const FALSE_START_HOLD_MS = 300;

/**
 * Turned around before the draw in a pose that could have fired (turned and
 * raised, top edge not hanging down). The server re-checks the reported pose.
 */
export function isFalseStartPose(baseline: OrientationSnapshot, current: OrientationSnapshot): boolean {
  if (!validateShotPose(baseline, current).valid) return false;
  return orientationMatrix(current)[7] >= FALSE_START_MIN_TOP_UP;
}
