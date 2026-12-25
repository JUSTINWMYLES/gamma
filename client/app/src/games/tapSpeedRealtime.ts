/**
 * tapSpeedRealtime.ts — Tap Speed's wire types and pure helpers, shared by the
 * phone (`player/TapSpeed.svelte`) and the TV (`viewer/TapSpeedTV.svelte`).
 *
 * Every heat of a wave runs at the same time (server
 * `registry-03-tap-speed`), so live counts and results are keyed by match id.
 */

export interface TapHeatInfo {
  matchId: string;
  heatId: string;
  side: "left" | "right" | "center";
  playerIds: string[];
  playerNames: string[];
  advancerCount: number;
  isFinal: boolean;
}

export interface TapWaveStartPayload {
  /** 1-based round number; 0 for the practice wave. */
  wave: number;
  totalWaves: number;
  practice: boolean;
  heats: TapHeatInfo[];
  /** Still in the bracket but no heat this wave (waiting finalists). */
  byeIds: string[];
}

export interface TapPlayerCount {
  playerId: string;
  taps: number;
}

export interface TapCountsPayload {
  heats: { matchId: string; players: TapPlayerCount[] }[];
}

export interface TapTimerStartPayload {
  durationMs: number;
  endsAt: number;
  matchIds: string[];
}

export interface TapGoPayload {
  matchId: string;
  durationMs: number;
  endsAt?: number;
}

export interface TapHeatStanding {
  playerId: string;
  name: string;
  taps: number;
  advanced: boolean;
  forfeited: boolean;
}

export interface TapHeatResultPayload {
  matchId: string;
  heatId: string;
  wave: number;
  practice: boolean;
  isFinal: boolean;
  advancerCount: number;
  advancingIds: string[];
  /** Best first. */
  standings: TapHeatStanding[];
  durationMs: number;
  walkover: boolean;
}

export interface TapChampionPayload {
  championId: string;
  championName: string;
  runnerUpId: string;
  runnerUpName: string;
}

/** matchId → playerId → taps. */
export type TapCountTable = Record<string, Record<string, number>>;

export function resolveTapSpeedEndsAt(
  durationMs: number,
  endsAt?: number,
  now: number = Date.now(),
): number {
  return typeof endsAt === "number" ? endsAt : now + durationMs;
}

export function getTapSpeedTimeRemainingSecs(
  endsAt: number,
  now: number = Date.now(),
): number {
  return Math.max(0, (endsAt - now) / 1000);
}

/**
 * Merge a `tap_counts` payload into the table. Counts never go down: a late
 * packet can't rewind a bar.
 */
export function mergeTapCounts(prev: TapCountTable, payload: TapCountsPayload): TapCountTable {
  const next: TapCountTable = { ...prev };
  for (const heat of payload.heats ?? []) {
    const row = { ...(next[heat.matchId] ?? {}) };
    for (const p of heat.players) {
      row[p.playerId] = Math.max(row[p.playerId] ?? 0, Math.max(0, p.taps));
    }
    next[heat.matchId] = row;
  }
  return next;
}

/** The heat `meId` is in this wave, if any. */
export function findHeatFor(heats: readonly TapHeatInfo[], meId: string | undefined): TapHeatInfo | null {
  if (!meId) return null;
  return heats.find((h) => h.playerIds.includes(meId)) ?? null;
}

export type TapRole = "entrant" | "bye" | "out" | "watching";

/**
 * What this phone is during a wave: tapping in a heat, waiting on a bye,
 * already knocked out, or just watching (e.g. joined after the draw).
 */
export function tapRole(
  wave: TapWaveStartPayload | null,
  meId: string | undefined,
  isEliminated: boolean,
): TapRole {
  if (wave && findHeatFor(wave.heats, meId)) return "entrant";
  if (isEliminated) return "out";
  if (wave && meId && wave.byeIds.includes(meId)) return "bye";
  return "watching";
}

export interface TapLeaderRow {
  playerId: string;
  name: string;
  taps: number;
  /** 1-based; tied players share a rank. */
  rank: number;
  /** Lane index in the heat's line-up (stable colour). */
  lane: number;
}

/** A heat's live rows, most taps first (line-up order breaks ties). */
export function heatLeaderboard(heat: TapHeatInfo, counts: Record<string, number> | undefined): TapLeaderRow[] {
  const rows = heat.playerIds.map((playerId, lane) => ({
    playerId,
    name: heat.playerNames[lane] ?? "Player",
    taps: counts?.[playerId] ?? 0,
    rank: 0,
    lane,
  }));
  rows.sort((a, b) => b.taps - a.taps || a.lane - b.lane);
  for (let i = 0; i < rows.length; i++) {
    rows[i].rank = i > 0 && rows[i].taps === rows[i - 1].taps ? rows[i - 1].rank : i + 1;
  }
  return rows;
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

/** "Winner goes through" / "Top 2 go through". */
export function advanceRule(advancerCount: number): string {
  return advancerCount > 1 ? `Top ${advancerCount} go through` : "Winner goes through";
}

/** "Practice" / "Final" / "Round 2 of 4". */
export function waveTitle(wave: number, totalWaves: number, practice: boolean): string {
  if (practice) return "Practice";
  if (wave > 0 && wave === totalWaves) return "Final";
  return totalWaves > 0 ? `Round ${wave} of ${totalWaves}` : `Round ${wave}`;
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

/**
 * The 1-based round a player was knocked out in (0 if they are still in, or
 * never were). Read from the replicated bracket so it survives a refresh.
 */
export function knockoutRound(bracket: BracketLike | null | undefined, meId: string | undefined): number {
  if (!bracket?.rounds || !meId) return 0;
  for (const round of Array.from(bracket.rounds)) {
    for (const heat of Array.from(round?.heats ?? [])) {
      if (!heat || heat.status !== "complete") continue;
      const inHeat = Array.from(heat.playerIds ?? []).includes(meId);
      if (!inHeat) continue;
      if (!Array.from(heat.advancingIds ?? []).includes(meId)) return (heat.level ?? 0) + 1;
    }
  }
  return 0;
}

/** Taps per second over the trailing `windowMs`. */
export function tapRate(times: readonly number[], now: number, windowMs = 1000): number {
  let n = 0;
  for (let i = times.length - 1; i >= 0; i--) {
    if (now - times[i] > windowMs) break;
    n++;
  }
  return (n * 1000) / windowMs;
}

export const COMBO_HOT_RATE = 8;
export const COMBO_FIRE_RATE = 12;
/** Taps-per-second that fills the combo meter. */
export const COMBO_FULL_RATE = 14;

/** 0 = warming up, 1 = HOT (≥ 8 taps/s), 2 = ON FIRE (≥ 12 taps/s). */
export function comboTier(rate: number): 0 | 1 | 2 {
  if (rate >= COMBO_FIRE_RATE) return 2;
  if (rate >= COMBO_HOT_RATE) return 1;
  return 0;
}

/** Whether `meId` was drawn into the bracket at all (late joiners weren't). */
export function isInBracket(bracket: BracketLike | null | undefined, meId: string | undefined): boolean {
  if (!bracket?.rounds || !meId) return false;
  for (const round of Array.from(bracket.rounds)) {
    for (const heat of Array.from(round?.heats ?? [])) {
      if (heat && Array.from(heat.playerIds ?? []).includes(meId)) return true;
    }
  }
  return false;
}

/**
 * One neutral line about a decided heat, for people who weren't in it:
 * "Alex beats Blair", "Casey and Drew go through", "Eli was fastest".
 */
export function describeHeatResult(r: TapHeatResultPayload): string {
  const nameOf = (id: string) => r.standings.find((s) => s.playerId === id)?.name ?? "Player";
  const adv = r.advancingIds.map(nameOf);
  const list = adv.join(" and ") || "Nobody";
  if (r.practice) return `${adv[0] ?? r.standings[0]?.name ?? "Nobody"} was fastest`;
  if (r.walkover) return `${list} ${adv.length > 1 ? "go" : "goes"} through on a walkover`;
  if (adv.length > 1) return `${list} go through`;
  const losers = r.standings.filter((s) => !s.advanced);
  if (r.isFinal && losers.length === 1) return `${list} wins the final`;
  if (losers.length === 1) return `${list} beats ${losers[0].name}`;
  return `${list} wins the heat`;
}
