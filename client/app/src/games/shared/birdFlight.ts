/**
 * birdFlight.ts — Bird Flight's client logic shared by the phone and the TV:
 * message shapes, the team palette, the phone's flap detector and tap
 * meter, the TV's tick decoding / interpolation, the wing-beat integrator
 * and the lane camera.
 *
 * The server's rules live in server/src/games/registry-35-bird-flight/
 * birdFlightLogic.ts; the constants mirrored here (word rule, palette order,
 * physics scale) are for display and instant validation only.
 */

// ── Messages ─────────────────────────────────────────────────────────────────

export type BirdRole = "left" | "right" | "tail";
export type BirdSubPhase = "naming" | "named" | "preflight" | "flight" | "results";

export interface BirdTeamMember {
  id: string;
  role: BirdRole;
}

export interface BirdNameWords {
  first: string;
  middle: string;
  last: string;
}

export interface BirdTeam {
  id: number;
  color: number;
  colorName: string;
  name: string;
  words: BirdNameWords;
  members: BirdTeamMember[];
  locks: string[];
}

export interface BirdTeamsMsg {
  teams: BirdTeam[];
}

export interface BirdYouMsg {
  teamId: number;
  role: BirdRole;
  suggestions: string[];
  partnerIds: string[];
}

export interface BirdPhaseMsg {
  phase: BirdSubPhase;
  round: number;
  practice: boolean;
  remainingMs: number;
  totalMs: number;
  nest: number;
  roundCount: number;
  flightSecs: number;
}

export interface BirdCourseMsg {
  halfWidth: number;
  nest: number;
  /** [x×100, d×10, r×100, kind] */
  obstacles: number[][];
}

export interface BirdTickMsg {
  t: number;
  b: number[][];
}

export interface BirdBonkMsg {
  teamId: number;
  x: number;
  d: number;
  kind: number;
  collisions: number;
}

export interface BirdNestMsg {
  teamId: number;
  order: number;
  timeMs: number;
}

export interface BirdResultRow {
  teamId: number;
  place: number;
  distance: number;
  collisions: number;
  nested: boolean;
  nestMs: number;
  points: number;
}

export interface BirdResultsMsg {
  round: number;
  practice: boolean;
  final: boolean;
  nest: number;
  ranking: BirdResultRow[];
  totals: { teamId: number; total: number }[];
}

// ── Constants mirrored from the server ───────────────────────────────────────

/** Top speed (m/s): the TV scales speed lines and altitude to it. */
export const V_MAX = 14;
/** The phone's flap summary cadence (ms). */
export const FLAP_SEND_MS = 100;

/** Obstacle kinds (wire values). */
export const KIND_TREE = 0;
export const KIND_POLE = 1;
export const KIND_BALLOON = 2;
export const KIND_FLOCK = 3;

/** Team colours in team order (same order as the server's TEAM_COLORS). */
export const TEAM_COLORS = [
  { hex: "#ff6b6b", deep: "#8f1d2c", light: "#ffc2c2", name: "Coral" },
  { hex: "#5ad1ff", deep: "#0b5a7a", light: "#c4efff", name: "Sky" },
  { hex: "#ffc94a", deep: "#8a5a00", light: "#ffeab3", name: "Sunny" },
  { hex: "#5ee07e", deep: "#0f6b2e", light: "#c6f6d2", name: "Lime" },
  { hex: "#a78bfa", deep: "#4c2f9e", light: "#ded3ff", name: "Lilac" },
  { hex: "#ff9f43", deep: "#8a4006", light: "#ffd8b3", name: "Tangerine" },
  { hex: "#ff7ad9", deep: "#8a1a6c", light: "#ffd0f1", name: "Bubblegum" },
  { hex: "#2dd4bf", deep: "#0b6158", light: "#b8f3ea", name: "Teal" },
] as const;

export type TeamColor = (typeof TEAM_COLORS)[number];

export function teamColor(index: number): TeamColor {
  const n = TEAM_COLORS.length;
  return TEAM_COLORS[((Math.floor(index) % n) + n) % n];
}

export const ROLE_LABEL: Record<BirdRole, string> = {
  left: "Left wing",
  right: "Right wing",
  tail: "Tail",
};

/** Short label for tight spots (TV stickers). */
export const ROLE_SHORT: Record<BirdRole, string> = { left: "L", right: "R", tail: "T" };

// ── Team names (mirror of the server rule) ───────────────────────────────────

export const NAME_WORD_RE = /^\p{L}[\p{L}'’-]{1,11}$/u;

/** The typed word cleaned up like the server does, or null if it isn't one 2–12 letter word. */
export function normalizeWord(raw: string): string | null {
  const word = raw.normalize("NFKC").trim();
  if (!NAME_WORD_RE.test(word)) return null;
  const [first, ...rest] = [...word];
  return first.toLocaleUpperCase() + rest.join("");
}

/** The word slot a role fills. */
export function slotFor(role: BirdRole): keyof BirdNameWords {
  return role === "left" ? "first" : role === "right" ? "last" : "middle";
}

// ── Small helpers ────────────────────────────────────────────────────────────

export function clamp01(n: number): number {
  return n <= 0 ? 0 : n >= 1 ? 1 : n;
}

export function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

/** 0:42 style clock (rounded up). */
export function formatClock(ms: number): string {
  const secs = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
}

// ── Flap detection (phone) ───────────────────────────────────────────────────

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface FlapSummary {
  /** Amplitude 0–1 (how big the flaps are). */
  a: number;
  /** Flap rate in Hz. */
  r: number;
}

/** RMS linear acceleration (m/s²) that counts as resting / as full-size flaps. */
export const REST_RMS = 1.2;
export const FULL_RMS = 13;
/** Vertical acceleration (m/s²) a flap must cross both ways (hysteresis). */
export const FLAP_THRESHOLD = 3.5;
/** Windows (ms) for the amplitude and the rate. */
export const AMP_WINDOW_MS = 1000;
export const RATE_WINDOW_MS = 2000;
/** No flap for this long → the rate is 0 (stopped flapping). */
export const FLAP_GAP_MS = 1200;
/** No sensor sample for this long → the summary is 0. */
export const SAMPLE_STALE_MS = 400;
export const MAX_RATE = 6;

function len(v: Vec3): number {
  return Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
}

function finiteVec(v: { x?: number | null; y?: number | null; z?: number | null } | null | undefined): Vec3 | null {
  if (!v) return null;
  const { x, y, z } = v;
  if (typeof x !== "number" || typeof y !== "number" || typeof z !== "number") return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

/**
 * Turns `devicemotion` samples into a flap summary. Waving the phone up and
 * down like a wing makes the acceleration along gravity swing both ways once
 * per flap: each full swing past ±FLAP_THRESHOLD counts one flap, and the
 * RMS of the (gravity-free) acceleration over the last second gives the
 * amplitude. Resting, small hand tremor and walking stay under both.
 */
export class FlapDetector {
  private gravity: Vec3 = { x: 0, y: 0, z: 0 };
  private gravityReady = false;
  private energy: { t: number; e2: number }[] = [];
  private flaps: number[] = [];
  private high = false;
  private lastT = 0;
  /** Magnitude fallback (no gravity): peaks counted, two per flap. */
  private peaks: number[] = [];
  private peakArmed = true;

  /** Time (ms) of the newest sample, 0 before any. */
  get lastSampleAt(): number {
    return this.lastT;
  }

  /**
   * Feed one sample: `acc` is `DeviceMotionEvent.acceleration` (without
   * gravity, may be null), `accG` is `accelerationIncludingGravity`.
   * Returns false when the sample had no usable data.
   */
  feed(
    acc: { x?: number | null; y?: number | null; z?: number | null } | null | undefined,
    accG: { x?: number | null; y?: number | null; z?: number | null } | null | undefined,
    t: number,
  ): boolean {
    const a = finiteVec(acc);
    const g = finiteVec(accG);
    if (!a && !g) return false;
    const dt = this.lastT > 0 ? Math.min(0.2, Math.max(0, (t - this.lastT) / 1000)) : 0.016;
    this.lastT = t;

    // Gravity: exact when both are given, else a slow low-pass of accG.
    if (g) {
      const target = a ? { x: g.x - a.x, y: g.y - a.y, z: g.z - a.z } : g;
      if (!this.gravityReady) {
        this.gravity = target;
        this.gravityReady = true;
      } else {
        const k = a ? 0.3 : 1 - Math.exp(-dt / 0.4);
        this.gravity = {
          x: this.gravity.x + (target.x - this.gravity.x) * k,
          y: this.gravity.y + (target.y - this.gravity.y) * k,
          z: this.gravity.z + (target.z - this.gravity.z) * k,
        };
      }
    }
    const lin: Vec3 = a ?? { x: g!.x - this.gravity.x, y: g!.y - this.gravity.y, z: g!.z - this.gravity.z };

    this.energy.push({ t, e2: lin.x * lin.x + lin.y * lin.y + lin.z * lin.z });
    while (this.energy.length > 0 && t - this.energy[0].t > AMP_WINDOW_MS) this.energy.shift();

    const gLen = this.gravityReady ? len(this.gravity) : 0;
    if (gLen > 4) {
      const v = (lin.x * this.gravity.x + lin.y * this.gravity.y + lin.z * this.gravity.z) / gLen;
      if (!this.high && v > FLAP_THRESHOLD) this.high = true;
      else if (this.high && v < -FLAP_THRESHOLD) {
        this.high = false;
        this.flaps.push(t);
      }
    } else {
      const m = len(lin);
      if (this.peakArmed && m > FLAP_THRESHOLD * 1.6) {
        this.peakArmed = false;
        this.peaks.push(t);
        if (this.peaks.length % 2 === 0) this.flaps.push(t);
      } else if (!this.peakArmed && m < FLAP_THRESHOLD * 0.6) {
        this.peakArmed = true;
      }
    }
    while (this.flaps.length > 0 && t - this.flaps[0] > RATE_WINDOW_MS) this.flaps.shift();
    while (this.peaks.length > 0 && t - this.peaks[0] > RATE_WINDOW_MS) this.peaks.shift();
    return true;
  }

  summary(now: number): FlapSummary {
    if (this.lastT === 0 || now - this.lastT > SAMPLE_STALE_MS) return { a: 0, r: 0 };
    const recent = this.energy.filter((s) => now - s.t <= AMP_WINDOW_MS);
    const rms = recent.length > 0 ? Math.sqrt(recent.reduce((sum, s) => sum + s.e2, 0) / recent.length) : 0;
    const a = clamp01((rms - REST_RMS) / (FULL_RMS - REST_RMS));
    const flaps = this.flaps.filter((f) => now - f <= RATE_WINDOW_MS);
    let r = 0;
    const last = flaps[flaps.length - 1];
    if (last !== undefined && now - last <= FLAP_GAP_MS) {
      if (flaps.length >= 2) r = (flaps.length - 1) / Math.max(0.15, (last - flaps[0]) / 1000);
      else r = 1000 / Math.max(500, now - last + 250);
    }
    return { a: Math.round(a * 100) / 100, r: Math.round(Math.min(MAX_RATE, r) * 100) / 100 };
  }

  reset(): void {
    this.gravityReady = false;
    this.energy = [];
    this.flaps = [];
    this.peaks = [];
    this.high = false;
    this.peakArmed = true;
    this.lastT = 0;
  }
}

/** The server's flap power (0–1) for a summary (mirror of birdFlightLogic.flapPower; display only). */
export function flapPower(a: number, r: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(r) || !(r > 0)) return 0;
  const rate = r < 1.8 ? r / 1.8 : r <= 3.5 ? 1 : Math.max(0.4, 1 - (r - 3.5) * 0.3);
  return clamp01(a) * rate;
}

/** Taps per second that count as full power (×TAP_TO_FLAP = 1.8 Hz). */
export const TAPS_FULL = 7;
const TAP_TO_FLAP = 1.8 / TAPS_FULL;
export const TAP_WINDOW_MS = 1200;

/** Tap-to-flap fallback: tap speed → a flap summary on the same scale. */
export class TapFlapMeter {
  private taps: number[] = [];

  tap(t: number): void {
    this.taps.push(t);
    this.prune(t);
  }

  private prune(t: number): void {
    while (this.taps.length > 0 && t - this.taps[0] > TAP_WINDOW_MS) this.taps.shift();
  }

  summary(now: number): FlapSummary {
    this.prune(now);
    const n = this.taps.length;
    if (n === 0) return { a: 0, r: 0 };
    const perSec = n / (TAP_WINDOW_MS / 1000);
    return { a: 1, r: Math.round(Math.min(MAX_RATE, perSec * TAP_TO_FLAP) * 100) / 100 };
  }

  reset(): void {
    this.taps = [];
  }
}

// ── Course and ticks (TV) ────────────────────────────────────────────────────

export interface BirdObstacle {
  x: number;
  d: number;
  r: number;
  kind: number;
}

export interface BirdCourse {
  halfWidth: number;
  nest: number;
  obstacles: BirdObstacle[];
}

export function decodeCourse(msg: BirdCourseMsg): BirdCourse {
  const obstacles: BirdObstacle[] = [];
  for (const row of msg.obstacles ?? []) {
    if (!Array.isArray(row) || row.length < 4) continue;
    obstacles.push({ x: row[0] / 100, d: row[1] / 10, r: row[2] / 100, kind: row[3] });
  }
  obstacles.sort((a, b) => a.d - b.d);
  return { halfWidth: msg.halfWidth || 6, nest: msg.nest || 0, obstacles };
}

export interface BirdSnap {
  teamId: number;
  x: number;
  d: number;
  v: number;
  vx: number;
  /** Wing power 0–1, amplitude 0–1, rate Hz — left, right, tail. */
  lp: number;
  la: number;
  lr: number;
  rp: number;
  ra: number;
  rr: number;
  tp: number;
  ta: number;
  tr: number;
  stunned: boolean;
  nested: boolean;
  leftEmpty: boolean;
  rightEmpty: boolean;
  collisions: number;
}

export function decodeTick(msg: BirdTickMsg): Map<number, BirdSnap> {
  const out = new Map<number, BirdSnap>();
  for (const b of msg.b ?? []) {
    if (!Array.isArray(b) || b.length < 15) continue;
    const flags = b[14] | 0;
    out.set(b[0], {
      teamId: b[0],
      x: b[1] / 100,
      d: b[2] / 10,
      v: b[3] / 10,
      vx: b[4] / 10,
      lp: b[5] / 100,
      la: b[6] / 100,
      lr: b[7] / 10,
      rp: b[8] / 100,
      ra: b[9] / 100,
      rr: b[10] / 10,
      tp: b[11] / 100,
      ta: b[12] / 100,
      tr: b[13] / 10,
      stunned: (flags & 1) !== 0,
      nested: (flags & 2) !== 0,
      leftEmpty: (flags & 4) !== 0,
      rightEmpty: (flags & 8) !== 0,
      collisions: b[15] ?? 0,
    });
  }
  return out;
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;

/** Blend two snapshots of one bird (t 0 → a, 1 → b; a little past 1 extrapolates). */
export function lerpSnap(a: BirdSnap | undefined, b: BirdSnap, t: number): BirdSnap {
  if (!a || a.teamId !== b.teamId || b.d < a.d) return b;
  const k = Math.max(0, Math.min(1.25, t));
  return {
    ...b,
    x: lerp(a.x, b.x, k),
    d: b.nested ? b.d : lerp(a.d, b.d, k),
    v: lerp(a.v, b.v, Math.min(1, k)),
    vx: lerp(a.vx, b.vx, Math.min(1, k)),
    lp: lerp(a.lp, b.lp, Math.min(1, k)),
    rp: lerp(a.rp, b.rp, Math.min(1, k)),
    tp: lerp(a.tp, b.tp, Math.min(1, k)),
  };
}

// ── Wing beat (TV) ───────────────────────────────────────────────────────────

/** Largest wing swing either side of level (deg) at amplitude 1. */
export const MAX_SWING_DEG = 52;
/** Wing angle while gliding (deg, raised a little). */
export const GLIDE_DEG = 10;

/**
 * Integrates a wing's beat from its live amplitude and rate: the phase
 * advances at the real flap rate, the swing follows the real amplitude, and
 * a wing that stops flapping eases into the glide pose.
 */
export class WingBeat {
  phase = 0;
  angle = GLIDE_DEG;
  /** True for one step when a downstroke starts (for the whoosh). */
  downstroke = false;
  private amp = 0;

  step(dtS: number, amplitude: number, rate: number): number {
    const dt = Math.max(0, Math.min(0.1, dtS));
    const targetAmp = rate > 0.2 ? clamp01(amplitude) : 0;
    this.amp += (targetAmp - this.amp) * (1 - Math.exp(-dt / 0.12));
    const before = this.phase;
    if (rate > 0.2) this.phase = (this.phase + 2 * Math.PI * Math.min(MAX_RATE, rate) * dt) % (2 * Math.PI);
    // The top of the stroke is at phase π/2: crossing it starts a downstroke.
    this.downstroke = rate > 0.2 && before < Math.PI / 2 && this.phase >= Math.PI / 2;
    const swing = this.amp * MAX_SWING_DEG * Math.sin(this.phase);
    const target = GLIDE_DEG * (1 - this.amp) + swing;
    this.angle += (target - this.angle) * (1 - Math.exp(-dt / 0.035));
    return this.angle;
  }

  /** Current swing amplitude 0–1 (eased). */
  get amplitude(): number {
    return this.amp;
  }
}

/** One frame of the behind-the-bird view (BirdFlightBehind's `pose()`). */
export interface BehindPose {
  /** Wing angles in degrees, positive = tip raised. */
  left: number;
  right: number;
  /** Roll (deg): positive rolls right (clockwise). */
  bank: number;
  /** Wing power 0–1 for the bars (left, right, tail). */
  lp: number;
  rp: number;
  tp: number;
  /** Altitude 0–1 (from speed): the bird rises, its shadow shrinks. */
  alt: number;
  /** Speed 0–1: wind streaks and drifting clouds. */
  speed: number;
  /** Tail feather wag (deg). */
  tail: number;
  stunned: boolean;
  leftEmpty: boolean;
  rightEmpty: boolean;
  /** Seconds since the last pose (cloud drift). */
  dt: number;
}

// ── Lane camera (TV) ─────────────────────────────────────────────────────────

/** Metres of course the TV always shows ahead of a bird. */
export const MIN_AHEAD_M = 26;
/** The bird sits this far down the lane (fraction of its height). */
export const BIRD_Y = 0.8;

export interface LaneCamera {
  /** Pixels per metre. */
  scale: number;
  /** The bird's screen y (px). */
  birdY: number;
  /** Metres visible ahead of and behind the bird. */
  ahead: number;
  behind: number;
  /** Course centre x (px). */
  cx: number;
}

/**
 * Scale a lane so the whole course width fits and at least MIN_AHEAD_M of
 * course shows ahead; a wide lane draws farmland either side instead of
 * zooming in (which would hide what's coming).
 */
export function laneCamera(width: number, height: number, halfWidth: number): LaneCamera {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const birdY = h * BIRD_Y;
  const scale = Math.max(1, Math.min(w / (2 * halfWidth + 1.6), birdY / MIN_AHEAD_M));
  return { scale, birdY, ahead: birdY / scale, behind: (h - birdY) / scale, cx: w / 2 };
}

/** The TV's race-view column width cap (px) for a lane area `height` px tall. */
export function maxColumnWidth(laneHeight: number): number {
  return Math.round(laneHeight * 0.9);
}

/**
 * Roll angle (deg) for the bird in turns: a stronger left wing rolls it
 * right (clockwise), capped at ±28°.
 */
export function bankDeg(lp: number, rp: number, vx: number): number {
  const fromWings = (lp - rp) * 26;
  const fromDrift = vx * 3;
  const deg = fromWings * 0.6 + fromDrift * 0.4;
  return Math.max(-28, Math.min(28, deg));
}

/** Heading (rad) of the bird on the course: positive = turning right. */
export function headingRad(v: number, vx: number): number {
  return Math.max(-0.6, Math.min(0.6, Math.atan2(vx, Math.max(1, v))));
}

/** Results / standings: team ids by total points, best first. */
export function standings(totals: { teamId: number; total: number }[]): { teamId: number; total: number; place: number }[] {
  const sorted = [...totals].sort((a, b) => b.total - a.total || a.teamId - b.teamId);
  let place = 0;
  let prev = Number.NaN;
  return sorted.map((t, i) => {
    if (t.total !== prev) place = i + 1;
    prev = t.total;
    return { ...t, place };
  });
}
