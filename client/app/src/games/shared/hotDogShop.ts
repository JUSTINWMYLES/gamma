/**
 * hotDogShop.ts — Hot Dog Shop's wire types and pure helpers, shared by the
 * phone (`player/HotDogShop.svelte`, `shared/HotDogCounter.svelte`) and the
 * TV (`viewer/HotDogShopTV.svelte`).
 *
 * The scoring functions mirror the server's
 * (`server/src/games/registry-41-hot-dog-shop/hotDogShopLogic.ts`) so the
 * phone can show "+150 Perfect!" the instant a dog is served; the server's
 * `hds_dog_ok` stays authoritative. Parity is tested server-side.
 */

// ── Wire types (server → clients) ────────────────────────────────────────────

export type DogSize = "mini" | "classic" | "footlong";
export type DogGrade = "perfect" | "neat" | "messy" | "sloppy";
export type Condiment = "ketchup" | "mustard";
export type DogOrder = "ketchup" | "mustard" | "both";

export interface DogSpec {
  size: DogSize;
  /** Fill line in ml. */
  target: number;
  /** Which condiment(s) this customer ordered. */
  order: DogOrder;
}

export interface HdsHeatInfo {
  matchId: string;
  heatId: string;
  side: "left" | "right" | "center";
  playerIds: string[];
  playerNames: string[];
  advancerCount: number;
  isFinal: boolean;
}

export interface HdsWaveStartPayload {
  /** 1-based round; 0 for the practice wave. */
  wave: number;
  totalWaves: number;
  practice: boolean;
  heatSecs: number;
  heats: HdsHeatInfo[];
  byeIds: string[];
}

export interface HdsBracketInitPayload {
  totalPlayers: number;
  totalWaves: number;
  heatSecs: number;
}

export interface HdsGoPayload {
  matchId: string;
  practice: boolean;
  durationMs: number;
  endsAt: number;
  remainingMs: number;
  dogs: DogSpec[];
  served: number;
  score: number;
}

export interface HdsTimerStartPayload {
  durationMs: number;
  endsAt: number;
  remainingMs: number;
  matchIds: string[];
}

export interface HdsDogOkPayload {
  matchId: string;
  dogIndex: number;
  points: number;
  grade: DogGrade;
  mess: number;
  served: number;
  score: number;
}

export interface HdsDogRejectedPayload {
  matchId: string;
  dogIndex: number;
  reason: string;
  served: number;
}

export interface HdsLivePlayer {
  playerId: string;
  served: number;
  score: number;
  fill: number;
  neat: number;
}

export interface HdsLivePayload {
  heats: { matchId: string; players: HdsLivePlayer[] }[];
}

export interface HdsSloppyDog {
  playerId: string;
  name: string;
  matchId: string;
  practice: boolean;
  dogIndex: number;
  size: DogSize;
  target: number;
  ketchup: number;
  mustard: number;
  spill: number;
  mess: number;
  points: number;
}

export interface HdsSloppiestPayload {
  wave: number;
  practice: boolean;
  dog: HdsSloppyDog | null;
}

export interface HdsHeatStanding {
  playerId: string;
  name: string;
  dogs: number;
  score: number;
  neat: number;
  perfects: number;
  advanced: boolean;
  forfeited: boolean;
}

export interface HdsHeatResultPayload {
  matchId: string;
  heatId: string;
  wave: number;
  practice: boolean;
  isFinal: boolean;
  advancerCount: number;
  advancingIds: string[];
  standings: HdsHeatStanding[];
  durationMs: number;
  walkover: boolean;
}

export interface HdsChampionPayload {
  championId: string;
  championName: string;
  runnerUpId: string;
  runnerUpName: string;
  topServer: { playerId: string; name: string; dogs: number } | null;
  sloppiest: HdsSloppyDog | null;
}

/** A finished dog as the phone reports it. */
export interface DogReport {
  ketchup: number;
  mustard: number;
  spill: number;
}

// ── Scoring mirror (keep in step with the server) ────────────────────────────

export const MIN_HEAT_SECS = 30;
export const MAX_HEAT_SECS = 45;
export const DEFAULT_HEAT_SECS = 40;
/** The dog must reach the line (2% slack, as on the server). */
export const MIN_FILL_RATIO = 0.98;
/** For a "both" order, each condiment must supply at least this share of the line. */
export const BOTH_MIN_SHARE = 0.25;
/** Fixed physical meter capacity (ml) so each customer's fill line visibly shifts. */
export const METER_SCALE_ML = 90;

export function heatLengthSecs(timeLimitSecs: unknown): number {
  const n = typeof timeLimitSecs === "number" && Number.isFinite(timeLimitSecs) ? Math.round(timeLimitSecs) : DEFAULT_HEAT_SECS;
  return Math.min(MAX_HEAT_SECS, Math.max(MIN_HEAT_SECS, n));
}

/** Split poured condiments into ordered (wanted) and unrequested (wrong) amounts. */
export function wantedAndWrong(ketchup: number, mustard: number, order: DogOrder): { wanted: number; wrong: number } {
  if (order === "ketchup") return { wanted: ketchup, wrong: mustard };
  if (order === "mustard") return { wanted: mustard, wrong: ketchup };
  return { wanted: ketchup + mustard, wrong: 0 };
}

/** Whether a dog's poured amounts satisfy both the fill line and condiment order. */
export function orderSatisfied(
  ketchup: number,
  mustard: number,
  spec: Pick<DogSpec, "target" | "order">,
  ratio: number = MIN_FILL_RATIO,
): boolean {
  const { wanted } = wantedAndWrong(ketchup, mustard, spec.order);
  if (wanted < spec.target * ratio) return false;
  if (spec.order === "both") {
    const minEach = spec.target * BOTH_MIN_SHARE * ratio;
    if (ketchup < minEach || mustard < minEach) return false;
  }
  return true;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** Mess in % of the line: overflow past the line + everything that missed the dog. */
export function dogMessPct(onDogMl: number, spillMl: number, targetMl: number): number {
  if (!(targetMl > 0)) return 0;
  const over = Math.max(0, onDogMl / targetMl - 1) * 100;
  const spill = Math.max(0, spillMl) / targetMl * 100;
  return round1(over + spill);
}

export function dogPoints(messPct: number): number {
  const m = Math.max(0, Number.isFinite(messPct) ? messPct : 0);
  if (m <= 5) return 150;
  if (m <= 25) return Math.round(150 - (m - 5) * 2.5);
  return Math.max(10, Math.round(100 - (m - 25) * 2));
}

export function dogGrade(messPct: number): DogGrade {
  if (messPct <= 5) return "perfect";
  if (messPct <= 15) return "neat";
  if (messPct <= 40) return "messy";
  return "sloppy";
}

export function neatnessPct(messPct: number): number {
  return Math.max(0, Math.min(100, Math.round(100 - messPct)));
}

/**
 * The phone serves a dog from this fill (a hair above the server's 98% so
 * rounding the report can never drop it under the line).
 */
export const READY_RATIO = MIN_FILL_RATIO + 0.005;
/** The server refuses more than 4 lines' worth on one dog; stay under it. */
export const REPORT_CAP_RATIO = 3.9;

/**
 * Round a finished dog for the wire: on-dog amounts round UP to 0.01 ml (a
 * dog at the line stays at the line), and a dog drowned past the server's cap
 * is scaled back to it (the points bottom out long before that anyway).
 */
export function capReport(r: DogReport, target: number): DogReport {
  const cap = Math.max(1, target) * REPORT_CAP_RATIO;
  const up = (n: number) => Math.ceil(Math.max(0, n) * 100) / 100;
  let ketchup = Math.max(0, r.ketchup);
  let mustard = Math.max(0, r.mustard);
  const onDog = ketchup + mustard;
  if (onDog > cap) {
    ketchup = (ketchup / onDog) * cap;
    mustard = (mustard / onDog) * cap;
    return { ketchup: Math.floor(ketchup * 100) / 100, mustard: Math.floor(mustard * 100) / 100, spill: Math.min(cap, up(r.spill)) };
  }
  return { ketchup: up(ketchup), mustard: up(mustard), spill: Math.min(cap, up(r.spill)) };
}

export const GRADE_LABEL: Record<DogGrade, string> = {
  perfect: "Perfect!",
  neat: "Neat",
  messy: "Messy",
  sloppy: "Sloppy!",
};

export const SIZE_LABEL: Record<DogSize, string> = {
  mini: "Mini",
  classic: "Classic",
  footlong: "Footlong",
};

export const ORDER_LABEL: Record<DogOrder, string> = {
  ketchup: "Ketchup only",
  mustard: "Mustard only",
  both: "Ketchup + Mustard",
};

/** Length of each dog size relative to a classic (drawing and hit zone). */
export const SIZE_SCALE: Record<DogSize, number> = {
  mini: 0.84,
  classic: 1,
  footlong: 1.16,
};

// ── Squeeze physics (phone) ──────────────────────────────────────────────────

/** A bottle held still still trickles. */
export const FLOW_MIN_ML_S = 12;
/** A fast drag squirts this much (the server allows 75 ml/s). */
export const FLOW_MAX_ML_S = 60;
/** Drag speed, in stage widths per second, that reaches the max flow. */
export const FLOW_FULL_SPEED = 1.3;
/** A fresh squeeze ramps up over this long (ms). */
export const FLOW_RAMP_MS = 140;
/** Condiment in the air between the nozzle and the dog (ms). */
export const STREAM_LAG_MS = 110;
/** After letting go, wait for the stream in the air to land (ms). */
export const SETTLE_MS = STREAM_LAG_MS + 50;
/** The meter's full scale, as a multiple of the fill line. */
export const METER_MAX_RATIO = 1.5;

/**
 * Flow in ml/s for a drag `speedPxS` on a stage `stageW` px wide, `heldMs`
 * into the squeeze (the bottle ramps up).
 */
export function flowRate(speedPxS: number, stageW: number, heldMs: number): number {
  const w = Math.max(1, stageW);
  const t = Math.max(0, Math.min(1, (Number.isFinite(speedPxS) ? speedPxS : 0) / (FLOW_FULL_SPEED * w)));
  const ramp = Math.max(0, Math.min(1, heldMs / FLOW_RAMP_MS));
  return (FLOW_MIN_ML_S + (FLOW_MAX_ML_S - FLOW_MIN_ML_S) * t) * ramp;
}

/** Fraction of the meter to fill for a fill ratio (on-dog / line). */
export function meterFrac(fill: number): number {
  return Math.max(0, Math.min(1, fill / METER_MAX_RATIO));
}

/** Where the fill line sits on the meter (0–1) for compact rival/TV bars. */
export const METER_LINE_FRAC = 1 / METER_MAX_RATIO;

/** Where a customer's fill line sits on the phone's fixed-scale meter (0–1). */
export function meterLineFrac(targetMl: number): number {
  if (!(targetMl > 0)) return METER_LINE_FRAC;
  return Math.max(0.18, Math.min(0.84, targetMl / METER_SCALE_ML));
}

// ── Stage layout + hit test ──────────────────────────────────────────────────

export interface DogZone {
  /** Centre of the dog at rest, stage px. */
  cx: number;
  cy: number;
  /** Footprint of the dog (classic size), stage px. */
  w: number;
  h: number;
}

/** The classic dog's footprint for a stage (the 3D camera is fitted to it). */
export function dogZone(stageW: number, stageH: number): DogZone {
  const w = Math.max(120, Math.min(stageW * 0.74, stageH * 1.25, 420));
  return { cx: stageW / 2, cy: stageH * 0.47, w, h: w * 0.42 };
}

/**
 * Does a point land on the dog? The dog is a capsule (`scale` for its size,
 * `dx` for how far it has slid), with a little forgiveness at the ends.
 */
export function onDog(x: number, y: number, zone: DogZone, scale = 1, dx = 0): boolean {
  const halfW = (zone.w * scale) / 2;
  const halfH = (zone.h * scale) / 2;
  const px = x - (zone.cx + dx);
  const py = y - zone.cy;
  const r = halfH;
  const ax = Math.max(0, Math.abs(px) - (halfW - r));
  return (ax * ax) / (r * r) + (py * py) / (halfH * halfH) <= 1;
}

// ── Live tables ──────────────────────────────────────────────────────────────

/** matchId → playerId → live row. */
export type HdsLiveTable = Record<string, Record<string, HdsLivePlayer>>;

/** Merge a `hds_live` payload. Served counts never go down (late packets). */
export function mergeLive(prev: HdsLiveTable, payload: HdsLivePayload): HdsLiveTable {
  const next: HdsLiveTable = { ...prev };
  for (const heat of payload.heats ?? []) {
    const row = { ...(next[heat.matchId] ?? {}) };
    for (const p of heat.players) {
      const old = row[p.playerId];
      row[p.playerId] = old && old.served > p.served ? old : { ...p };
    }
    next[heat.matchId] = row;
  }
  return next;
}

/** Fold a heat result into the live table (final numbers, meters empty). */
export function liveFromResult(prev: HdsLiveTable, r: HdsHeatResultPayload): HdsLiveTable {
  const row: Record<string, HdsLivePlayer> = {};
  for (const s of r.standings) {
    row[s.playerId] = { playerId: s.playerId, served: s.dogs, score: s.score, fill: 0, neat: s.neat };
  }
  return { ...prev, [r.matchId]: row };
}

// ── Roles, titles ─────────────────────────────────────────────────────────────

export function findHeatFor(heats: readonly HdsHeatInfo[], meId: string | undefined): HdsHeatInfo | null {
  if (!meId) return null;
  return heats.find((h) => h.playerIds.includes(meId)) ?? null;
}

export type HdsRole = "entrant" | "bye" | "out" | "watching";

export function hdsRole(wave: HdsWaveStartPayload | null, meId: string | undefined, isEliminated: boolean): HdsRole {
  if (wave && findHeatFor(wave.heats, meId)) return "entrant";
  if (isEliminated) return "out";
  if (wave && meId && wave.byeIds.includes(meId)) return "bye";
  return "watching";
}

export function waveTitle(wave: number, totalWaves: number, practice: boolean): string {
  if (practice) return "Practice";
  if (wave > 0 && wave === totalWaves) return "Final";
  return totalWaves > 0 ? `Round ${wave} of ${totalWaves}` : `Round ${wave}`;
}

export function advanceRule(advancerCount: number): string {
  return advancerCount > 1 ? `Top ${advancerCount} go through` : "Higher score goes through";
}

export function ordinal(n: number): string {
  const mod100 = n % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${n}th`;
  switch (n % 10) {
    case 1: return `${n}st`;
    case 2: return `${n}nd`;
    case 3: return `${n}rd`;
    default: return `${n}th`;
  }
}

/** "Alex beats Blair 820–610", "Casey and Drew go through". */
export function describeHeatResult(r: HdsHeatResultPayload): string {
  const nameOf = (id: string) => r.standings.find((s) => s.playerId === id)?.name ?? "Player";
  const adv = r.advancingIds.map(nameOf);
  const list = adv.join(" and ") || "Nobody";
  if (r.practice) return `${r.standings[0]?.name ?? "Nobody"} topped the warm-up`;
  if (r.walkover) return `${list} ${adv.length > 1 ? "go" : "goes"} through on a walkover`;
  if (adv.length > 1) return `${list} go through`;
  const losers = r.standings.filter((s) => !s.advanced);
  const top = r.standings[0];
  if (losers.length === 1 && top) {
    const verb = r.isFinal ? "wins the final against" : "beats";
    return `${list} ${verb} ${losers[0].name} ${top.score}–${losers[0].score}`;
  }
  return `${list} wins the heat`;
}

interface BracketLike {
  rounds?: ArrayLike<{ heats?: ArrayLike<HeatLike | undefined> } | undefined>;
}
interface HeatLike {
  playerIds?: ArrayLike<string>;
  advancingIds?: ArrayLike<string>;
  status?: string;
  level?: number;
}

/** 1-based round a player was knocked out in (0 = still in / never in). */
export function knockoutRound(bracket: BracketLike | null | undefined, meId: string | undefined): number {
  if (!bracket?.rounds || !meId) return 0;
  for (const round of Array.from(bracket.rounds)) {
    for (const heat of Array.from(round?.heats ?? [])) {
      if (!heat || heat.status !== "complete") continue;
      if (!Array.from(heat.playerIds ?? []).includes(meId)) continue;
      if (!Array.from(heat.advancingIds ?? []).includes(meId)) return (heat.level ?? 0) + 1;
    }
  }
  return 0;
}

/** Whether `meId` was drawn into the bracket (late joiners weren't). */
export function isInBracket(bracket: BracketLike | null | undefined, meId: string | undefined): boolean {
  if (!bracket?.rounds || !meId) return false;
  for (const round of Array.from(bracket.rounds)) {
    for (const heat of Array.from(round?.heats ?? [])) {
      if (heat && Array.from(heat.playerIds ?? []).includes(meId)) return true;
    }
  }
  return false;
}

// ── Timers ────────────────────────────────────────────────────────────────────

/**
 * Local end time from the server's `remainingMs` (accurate to latency, and
 * immune to a phone whose clock is off). Falls back to `endsAt`.
 */
export function localEndsAt(remainingMs: unknown, endsAt: unknown, now: number = Date.now()): number {
  if (typeof remainingMs === "number" && Number.isFinite(remainingMs)) return now + Math.max(0, remainingMs);
  if (typeof endsAt === "number" && Number.isFinite(endsAt)) return endsAt;
  return now;
}

export function secondsLeft(endsAt: number, now: number = Date.now()): number {
  return Math.max(0, (endsAt - now) / 1000);
}

/** Friendly words for a dog the server refused. */
export function rejectReasonText(reason: string): string {
  switch (reason) {
    case "under_line": return "That one wasn't up to the line";
    case "wrong_order": return "That didn't match the customer's order";
    case "too_fast": return "Too quick — the server didn't believe it";
    case "implausible_flow":
    case "too_much": return "That squeeze didn't add up";
    case "no_more_dogs": return "Out of hot dogs!";
    default: return "That dog didn't count — try again";
  }
}

/** "+66% over" / "right on the line" for a sloppy dog's caption. */
export function messCaption(mess: number): string {
  if (mess <= 5) return "right on the line";
  return `${Math.round(mess)}% over the line`;
}
