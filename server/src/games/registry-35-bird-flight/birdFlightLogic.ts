/**
 * server/src/games/registry-35-bird-flight/birdFlightLogic.ts
 *
 * Pure helpers for Bird Flight (no room, no timers), so the rules can be
 * unit-tested directly: pairing, the seeded course, flap power, the wing
 * combination (trio tail, empty wings), the bird physics step, round
 * ranking and points, and team-name words.
 *
 * Units: metres and seconds. The course runs along `d` (distance flown);
 * `x` is the sideways position, −HALF_WIDTH (left hedge) … +HALF_WIDTH.
 */

import { seededRng, seededShuffle } from "../../utils/rng";

// ── Physics constants ────────────────────────────────────────────────────────

/** Half the course width (m). */
export const HALF_WIDTH = 6;
/** The bird's hit radius (m); the drawn wingspan is wider, the hitbox forgiving. */
export const BIRD_R = 0.6;
/** Speed at take-off (m/s). */
export const V_START = 6;
/** Slowest glide (m/s): a bird never stops dead. */
export const V_FLOOR = 2;
/** Top speed at full, even flapping (m/s). */
export const V_MAX = 14;
/** Air drag (1/s): gliding from top speed loses about a third of it in a second. */
export const DRAG = 0.35;
/** Thrust at full power (m/s²): holds V_MAX against the drag. */
export const THRUST = DRAG * V_MAX;
/** Thrust grows a little faster than linearly with effort. */
export const POWER_EXP = 0.8;
/** Sideways push at a full left/right imbalance (m/s²). */
export const STEER_ACCEL = 16;
/** Sideways damping (1/s): max sideways speed = STEER_ACCEL / LAT_DAMP. */
export const LAT_DAMP = 3;
/** Imbalances below this are ignored, so two similar flappers fly straight. */
export const STEER_DEADZONE = 0.1;
/** After a collision: tumbling time (ms) and invulnerable time (ms). */
export const STUN_MS = 900;
export const INVULN_MS = 1600;
/** A collision keeps this much of the speed. */
export const HIT_SPEED_FACTOR = 0.4;
/** A collision knocks the bird sideways at this speed (m/s), away from the obstacle. */
export const HIT_KNOCK = 4;
/** While tumbling, flaps and steering barely work. */
export const STUN_THRUST = 0.25;
export const STUN_STEER = 0.3;
/** The hedges send the bird back at this fraction of its sideways speed. */
export const EDGE_BOUNCE = 0.3;
/** A trio's tail adds this share of its power to the weaker wing. */
export const TAIL_SHARE = 0.6;
/** Flap rate (Hz) that gives full power, and above which flapping is suspicious. */
export const R_FULL = 1.8;
export const R_FAST = 3.5;
/** Largest flap rate a phone may report (Hz). */
export const R_MAX = 6;
/** The nest sits at this fraction of what a perfect bird could fly in the time. */
export const NEST_FRACTION = 0.7;
/** The first stretch of every course is clear (m). */
export const CLEAR_START = 30;
/** No obstacles this close to the nest (m): a clean final approach. */
export const NEST_CLEAR = 10;
/** Largest obstacle radius (m) — bounds the collision scan window. */
export const MAX_OBSTACLE_R = 1.5;

// ── Flight length ────────────────────────────────────────────────────────────

export const DEFAULT_FLIGHT_SECS = 45;
export const MIN_FLIGHT_SECS = 30;
export const MAX_FLIGHT_SECS = 90;

/** The lobby's time limit (10–300 s) mapped to a flight length (30–90 s). */
export function clampFlightSecs(value: unknown): number {
  const n = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : DEFAULT_FLIGHT_SECS;
  return Math.min(MAX_FLIGHT_SECS, Math.max(MIN_FLIGHT_SECS, n));
}

/** Where the nest is for a flight of `flightSecs` (m, to the nearest 10). */
export function nestDistance(flightSecs: number): number {
  return Math.round((clampFlightSecs(flightSecs) * V_MAX * NEST_FRACTION) / 10) * 10;
}

// ── Small maths ──────────────────────────────────────────────────────────────

export function clamp01(n: number): number {
  return n <= 0 ? 0 : n >= 1 ? 1 : n;
}

function clamp(n: number, lo: number, hi: number): number {
  return n < lo ? lo : n > hi ? hi : n;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

// ── Teams ────────────────────────────────────────────────────────────────────

export type Role = "left" | "right" | "tail";

export interface Seat {
  id: string;
  role: Role;
}

/** Most teams a game can have (16 players in pairs). */
export const MAX_TEAMS = 8;

/**
 * Pair players at random (seeded): left wing + right wing. With an odd
 * count the last player becomes the tail of the last pair (a trio). A lone
 * player flies as a left wing (the right wing mirrors them).
 */
export function makeTeams(ids: readonly string[], seed: number): Seat[][] {
  const shuffled = seededShuffle([...ids], seed);
  const teams: Seat[][] = [];
  const pairs = Math.floor(shuffled.length / 2);
  for (let i = 0; i < pairs; i++) {
    teams.push([
      { id: shuffled[2 * i], role: "left" },
      { id: shuffled[2 * i + 1], role: "right" },
    ]);
  }
  if (shuffled.length % 2 === 1) {
    const last = shuffled[shuffled.length - 1];
    if (teams.length > 0) teams[teams.length - 1].push({ id: last, role: "tail" });
    else teams.push([{ id: last, role: "left" }]);
  }
  return teams;
}

/** Team colours, in team order (the client palette has the same order). */
export const TEAM_COLORS = [
  { hex: "#ff6b6b", name: "Coral" },
  { hex: "#5ad1ff", name: "Sky" },
  { hex: "#ffc94a", name: "Sunny" },
  { hex: "#5ee07e", name: "Lime" },
  { hex: "#a78bfa", name: "Lilac" },
  { hex: "#ff9f43", name: "Tangerine" },
  { hex: "#ff7ad9", name: "Bubblegum" },
  { hex: "#2dd4bf", name: "Teal" },
] as const;

// ── Team names ───────────────────────────────────────────────────────────────

export const FIRST_WORDS = [
  "Thunder", "Turbo", "Fluffy", "Mighty", "Cosmic", "Sneaky", "Golden", "Wild",
  "Breezy", "Rocket", "Midnight", "Crispy", "Jolly", "Stormy", "Funky", "Royal",
  "Speedy", "Feathery", "Sunny", "Wobbly", "Electric", "Lucky", "Mega", "Fancy",
] as const;

export const MIDDLE_WORDS = [
  "Disco", "Flying", "Space", "Baby", "Super", "Danger", "Party", "Ninja",
  "Jazz", "Pirate", "Laser", "Tiny", "Grumpy", "Sparkle", "Bouncy", "Secret",
] as const;

export const LAST_WORDS = [
  "Pigeons", "Eagles", "Falcons", "Ducks", "Puffins", "Owls", "Sparrows", "Flamingos",
  "Geese", "Pelicans", "Parrots", "Robins", "Toucans", "Swallows", "Hawks", "Penguins",
  "Seagulls", "Chickens", "Herons", "Swans", "Crows", "Ostriches", "Kiwis", "Hummingbirds",
] as const;

/** Suggestions shown per player. */
export const SUGGESTION_COUNT = 8;

/** One word, 2–12 letters (apostrophes and hyphens allowed inside). */
export const NAME_WORD_RE = /^\p{L}[\p{L}'’-]{1,11}$/u;

/**
 * A player's typed or picked word, cleaned up: NFKC, trimmed, first letter
 * upper-cased. Returns null when it isn't a single 2–12 letter word.
 */
export function normalizeWord(raw: unknown): string | null {
  if (typeof raw !== "string" || raw.length > 64) return null;
  const word = raw.normalize("NFKC").trim();
  if (!NAME_WORD_RE.test(word)) return null;
  const [first, ...rest] = [...word];
  return first.toLocaleUpperCase() + rest.join("");
}

/** Which word of the name a role picks. */
export function slotFor(role: Role): "first" | "middle" | "last" {
  return role === "left" ? "first" : role === "right" ? "last" : "middle";
}

/** The suggestion list for one seat (seeded per game, team and role). */
export function suggestionsFor(role: Role, seed: number): string[] {
  const pool = role === "left" ? FIRST_WORDS : role === "right" ? LAST_WORDS : MIDDLE_WORDS;
  return seededShuffle([...pool], seed).slice(0, SUGGESTION_COUNT);
}

export interface NameWords {
  first: string;
  middle: string;
  last: string;
}

/** The team name from its words ("Thunder Disco Pigeons"); empty when no words. */
export function joinName(words: NameWords): string {
  return [words.first, words.middle, words.last].filter((w) => w.length > 0).join(" ");
}

/**
 * Make names unique (case-insensitive): later duplicates get " II", " III"…
 * Returns the names in the same order.
 */
export function dedupeNames(names: readonly string[]): string[] {
  const seen = new Map<string, number>();
  const ROMAN = ["", " II", " III", " IV", " V", " VI", " VII", " VIII"];
  return names.map((name) => {
    const key = name.toLocaleLowerCase();
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n === 0 ? name : `${name}${ROMAN[n] ?? ` ${n + 1}`}`;
  });
}

// ── Course ───────────────────────────────────────────────────────────────────

/** Obstacle kinds (wire values). */
export const KIND_TREE = 0;
export const KIND_POLE = 1;
export const KIND_BALLOON = 2;
export const KIND_FLOCK = 3;
export type ObstacleKind = 0 | 1 | 2 | 3;

export interface Obstacle {
  x: number;
  d: number;
  r: number;
  kind: ObstacleKind;
}

/** One row's guaranteed gap (for tests and tuning). */
export interface GapRow {
  d: number;
  centre: number;
  width: number;
  spacing: number;
}

export interface Course {
  seed: number;
  halfWidth: number;
  nest: number;
  obstacles: Obstacle[];
  rows: GapRow[];
}

/** Row spacing (m) and gap width (m) from the start to the nest. */
export const SPACING_START = 16;
export const SPACING_END = 9;
export const GAP_START = 5;
export const GAP_END = 3.4;
/** How far a gap may move from the previous one, per metre of spacing. */
export const GAP_SHIFT_PER_M = 0.22;

function pickKind(roll: number): ObstacleKind {
  if (roll < 0.45) return KIND_TREE;
  if (roll < 0.65) return KIND_POLE;
  if (roll < 0.85) return KIND_BALLOON;
  return KIND_FLOCK;
}

function radiusFor(kind: ObstacleKind, roll: number): number {
  switch (kind) {
    case KIND_TREE: return 0.9 + roll * 0.5;
    case KIND_POLE: return 0.45;
    case KIND_BALLOON: return 1.0 + roll * 0.3;
    default: return 1.1;
  }
}

/**
 * The seeded course for one round. Every row of obstacles leaves a gap at
 * least GAP_END wide whose centre moves at most GAP_SHIFT_PER_M × spacing
 * from the previous row's, so there is always a way through. Rows get
 * closer, gaps narrower and rows fuller towards the nest.
 */
export function generateCourse(seed: number, flightSecs: number): Course {
  const rng = seededRng(seed);
  const nest = nestDistance(flightSecs);
  const obstacles: Obstacle[] = [];
  const rows: GapRow[] = [];
  // The bird takes off in the middle of the course.
  let prevD = 0;
  let prevCentre = 0;
  let d = CLEAR_START;

  while (d < nest - NEST_CLEAR) {
    const t = clamp01(d / nest);
    const spacing = d - prevD;
    const width = lerp(GAP_START, GAP_END, t);
    const edge = HALF_WIDTH - width / 2 - 0.3;
    const maxShift = spacing * GAP_SHIFT_PER_M;
    const centre = clamp(prevCentre + (rng() * 2 - 1) * maxShift, -edge, edge);
    rows.push({ d, centre, width, spacing });

    // 1–2 obstacles early, up to 4 near the nest.
    const most = 2 + Math.round(t * 2);
    const count = 1 + Math.floor(rng() * most);
    const placed: Obstacle[] = [];
    for (let k = 0; k < count; k++) {
      const kind = pickKind(rng());
      const r = Math.round(radiusFor(kind, rng()) * 100) / 100;
      // Free intervals for this obstacle's centre: anywhere on the course
      // except where its circle would reach into the gap.
      const gapLo = centre - width / 2 - r;
      const gapHi = centre + width / 2 + r;
      for (let attempt = 0; attempt < 8; attempt++) {
        // Rounded as sent on the wire, so the gap check is exact.
        const x = Math.round((-HALF_WIDTH + 0.3 + rng() * (2 * HALF_WIDTH - 0.6)) * 100) / 100;
        if (x > gapLo - 0.01 && x < gapHi + 0.01) continue;
        if (placed.some((o) => Math.abs(o.x - x) < o.r + r + 0.4)) continue;
        const jitter = (rng() * 2 - 1) * 1.2;
        placed.push({ x, d: Math.round((d + jitter) * 10) / 10, r, kind });
        break;
      }
    }
    obstacles.push(...placed);
    prevD = d;
    prevCentre = centre;
    d += lerp(SPACING_START, SPACING_END, t) + (rng() * 2 - 1);
  }

  obstacles.sort((a, b) => a.d - b.d);
  return { seed, halfWidth: HALF_WIDTH, nest, obstacles, rows };
}

// ── Flap power and wings ─────────────────────────────────────────────────────

/** How much a flap rate counts: ramps up to R_FULL, full to R_FAST, then falls. */
export function rateFactor(r: number): number {
  if (!(r > 0)) return 0;
  if (r < R_FULL) return r / R_FULL;
  if (r <= R_FAST) return 1;
  return Math.max(0.4, 1 - (r - R_FAST) * 0.3);
}

/** A player's flap power (0–1) from amplitude (0–1) and rate (Hz). */
export function flapPower(a: number, r: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(r)) return 0;
  return clamp01(a) * rateFactor(r);
}

/** One seat's live input for the wing combination. */
export interface WingInput {
  /** Smoothed power 0–1. */
  p: number;
  /** Amplitude 0–1 and rate (Hz), for the TV's wing beat. */
  a: number;
  r: number;
  /** Connected (or only just dropped). */
  present: boolean;
}

export interface Wings {
  L: number;
  R: number;
  la: number;
  lr: number;
  ra: number;
  rr: number;
  tp: number;
  ta: number;
  tr: number;
  leftEmpty: boolean;
  rightEmpty: boolean;
  hasTail: boolean;
}

/**
 * Combine a team's seats into the two wing powers:
 * - an empty wing is taken over by a present tail, else it mirrors the other
 *   wing (the bird flies straight rather than spinning);
 * - a remaining tail adds TAIL_SHARE of its power to the weaker wing.
 */
export function combineWings(
  left: WingInput | null,
  right: WingInput | null,
  tail: WingInput | null,
): Wings {
  let l = left?.present ? left : null;
  let r = right?.present ? right : null;
  let t = tail?.present ? tail : null;
  const leftEmpty = !l;
  const rightEmpty = !r;
  if (!l && t) { l = t; t = null; }
  else if (!r && t) { r = t; t = null; }
  if (!l && r) l = r;
  if (!r && l) r = l;

  let L = l?.p ?? 0;
  let R = r?.p ?? 0;
  if (t && t.p > 0) {
    if (L <= R) L = Math.min(1, L + t.p * TAIL_SHARE);
    else R = Math.min(1, R + t.p * TAIL_SHARE);
  }
  return {
    L,
    R,
    la: l?.a ?? 0,
    lr: l?.r ?? 0,
    ra: r?.a ?? 0,
    rr: r?.r ?? 0,
    tp: t?.p ?? 0,
    ta: t?.a ?? 0,
    tr: t?.r ?? 0,
    leftEmpty,
    rightEmpty,
    hasTail: !!tail,
  };
}

/** Left/right imbalance after the dead zone, −1…1 (positive = left stronger). */
export function steerInput(L: number, R: number): number {
  const delta = L - R;
  const mag = Math.abs(delta);
  if (mag <= STEER_DEADZONE) return 0;
  return Math.sign(delta) * Math.min(1, (mag - STEER_DEADZONE) / (1 - STEER_DEADZONE));
}

// ── Bird physics ─────────────────────────────────────────────────────────────

export interface Bird {
  x: number;
  d: number;
  v: number;
  vx: number;
  /** Flight-clock ms until which the bird tumbles / can't be hit again. */
  stunUntil: number;
  invulnUntil: number;
  collisions: number;
  nested: boolean;
  /** Flight-clock ms when it reached the nest. */
  nestMs: number;
  /** First obstacle index not yet passed (collision scan start). */
  scan: number;
}

export function newBird(): Bird {
  return { x: 0, d: 0, v: V_START, vx: 0, stunUntil: 0, invulnUntil: 0, collisions: 0, nested: false, nestMs: 0, scan: 0 };
}

export type StepEvent =
  | { type: "hit"; index: number; obstacle: Obstacle }
  | { type: "nest" };

/**
 * Advance one bird by `dt` seconds with wing powers L and R at flight time
 * `nowMs`. Returns what happened (a collision, reaching the nest).
 */
export function stepBird(bird: Bird, L: number, R: number, dt: number, nowMs: number, course: Course): StepEvent[] {
  if (bird.nested || !(dt > 0)) return [];
  const stunned = nowMs < bird.stunUntil;
  const P = clamp01((clamp01(L) + clamp01(R)) / 2);
  const thrust = THRUST * Math.pow(P, POWER_EXP) * (stunned ? STUN_THRUST : 1);
  bird.v = clamp(bird.v + (thrust - DRAG * bird.v) * dt, V_FLOOR, V_MAX);

  const steer = STEER_ACCEL * steerInput(clamp01(L), clamp01(R)) * (stunned ? STUN_STEER : 1);
  bird.vx += (steer - LAT_DAMP * bird.vx) * dt;
  bird.x += bird.vx * dt;
  bird.d += bird.v * dt;

  const lim = course.halfWidth - BIRD_R;
  if (bird.x > lim) {
    bird.x = lim;
    if (bird.vx > 0) bird.vx = -bird.vx * EDGE_BOUNCE;
  } else if (bird.x < -lim) {
    bird.x = -lim;
    if (bird.vx < 0) bird.vx = -bird.vx * EDGE_BOUNCE;
  }

  if (bird.d >= course.nest) {
    bird.d = course.nest;
    bird.nested = true;
    bird.nestMs = nowMs;
    bird.vx = 0;
    return [{ type: "nest" }];
  }

  const obs = course.obstacles;
  while (bird.scan < obs.length && obs[bird.scan].d + obs[bird.scan].r < bird.d - BIRD_R) bird.scan++;
  if (nowMs < bird.invulnUntil) return [];
  for (let i = bird.scan; i < obs.length; i++) {
    const o = obs[i];
    if (o.d - MAX_OBSTACLE_R > bird.d + BIRD_R) break;
    const dx = bird.x - o.x;
    const dd = bird.d - o.d;
    const reach = o.r + BIRD_R;
    if (dx * dx + dd * dd >= reach * reach) continue;
    bird.collisions++;
    bird.v = Math.max(V_FLOOR, bird.v * HIT_SPEED_FACTOR);
    bird.vx = (bird.x >= o.x ? 1 : -1) * HIT_KNOCK;
    bird.stunUntil = nowMs + STUN_MS;
    bird.invulnUntil = nowMs + INVULN_MS;
    return [{ type: "hit", index: i, obstacle: o }];
  }
  return [];
}

// ── Ranking and points ───────────────────────────────────────────────────────

/** Points for reaching the nest, and for winning the round. */
export const NEST_BONUS = 100;
export const ROUND_WIN_BONUS = 50;

export interface FlightOutcome {
  teamId: number;
  distance: number;
  collisions: number;
  nested: boolean;
  nestMs: number;
}

export interface RankedOutcome extends FlightOutcome {
  place: number;
  points: number;
}

/** Whole metres flown (what the TV shows and what ranks). */
export function metres(distance: number): number {
  return Math.max(0, Math.floor(distance + 1e-6));
}

function compareOutcomes(a: FlightOutcome, b: FlightOutcome): number {
  const byDistance = metres(b.distance) - metres(a.distance);
  if (byDistance !== 0) return byDistance;
  const byCollisions = a.collisions - b.collisions;
  if (byCollisions !== 0) return byCollisions;
  if (a.nested && b.nested && a.nestMs !== b.nestMs) return a.nestMs - b.nestMs;
  return 0;
}

/**
 * Rank a round: farthest first (whole metres), then fewer collisions, then
 * the earlier nest arrival. Fully tied teams share a place. Points: metres
 * (capped at the nest) + NEST_BONUS + ROUND_WIN_BONUS for 1st place (only
 * when more than one team flew).
 */
export function rankFlights(outcomes: readonly FlightOutcome[], nest: number): RankedOutcome[] {
  const sorted = [...outcomes].sort((a, b) => compareOutcomes(a, b) || a.teamId - b.teamId);
  const ranked: RankedOutcome[] = [];
  sorted.forEach((o, i) => {
    const prev = ranked[i - 1];
    const place = prev && compareOutcomes(prev, o) === 0 ? prev.place : i + 1;
    const capped = Math.min(metres(o.distance), metres(nest));
    const win = place === 1 && outcomes.length > 1 ? ROUND_WIN_BONUS : 0;
    ranked.push({ ...o, place, points: capped + (o.nested ? NEST_BONUS : 0) + win });
  });
  return ranked;
}
