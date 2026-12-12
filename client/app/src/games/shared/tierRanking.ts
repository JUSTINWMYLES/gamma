/**
 * tierRanking.ts — S-Tier Ranking (registry-11) helpers shared by the phone
 * (`player/TierRanking.svelte`) and the TV (`viewer/TierRankingTV.svelte`).
 *
 * Pure functions only: parsing the results payload, the reveal clock both
 * screens follow (the server sends the schedule), each player's outcome per
 * item, the tier palette and the "how many chips fit" arithmetic the TV board
 * uses to stay inside 720p.
 *
 * Scoring itself is the server's (`tierRankingLogic.ts`, `consensusTiers`):
 * the payload carries each item's consensus tiers and every counted pick, so
 * nothing here re-derives who matched — it only reads it.
 */

export const TIERS = ["S", "A", "B", "C", "D"] as const;
export type Tier = (typeof TIERS)[number];

/** Mirrors the server's TIER_POINTS (shown on the legend and verdicts). */
export const TIER_POINTS: Record<Tier, number> = { S: 5, A: 4, B: 3, C: 2, D: 1 };

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

/**
 * Tier colours are content (a tier list's identity), fixed in both themes:
 * a bright face, a darker edge for the tactile/sticker look, and dark ink
 * that keeps AA contrast on the face. D is a pink, not a grey, so it never
 * reads as a disabled control.
 */
export const TIER_STYLE: Record<Tier, { face: string; face2: string; edge: string; ink: string }> = {
  S: { face: "#ffd84d", face2: "#ffb938", edge: "#b77a00", ink: "#3b2600" },
  A: { face: "#6ee68b", face2: "#3fcf6e", edge: "#1d8a45", ink: "#08311a" },
  B: { face: "#6cc4ff", face2: "#4a9dff", edge: "#1d5fb8", ink: "#062748" },
  C: { face: "#b9a2ff", face2: "#9c7cff", edge: "#5b3fc4", ink: "#1e1147" },
  D: { face: "#ff8fdc", face2: "#ff6ccb", edge: "#a3237f", ink: "#3d0630" },
};

/** Inline CSS variables (`--tf` face, `--tf2`, `--te` edge, `--ti` ink) for one tier. */
export function tierVars(tier: Tier): string {
  const s = TIER_STYLE[tier];
  return `--tf:${s.face};--tf2:${s.face2};--te:${s.edge};--ti:${s.ink}`;
}

// ── Results payload ─────────────────────────────────────────────────────────

export type VoteCounts = Record<Tier, number>;

export interface TierResult {
  item: string;
  /** The room's consensus: every tied top tier (highest first); empty = no agreement. */
  tiers: Tier[];
  /** The board row (highest consensus tier), or null for "no agreement". */
  tier: Tier | null;
  voteCounts: VoteCounts;
  /** Every player's counted pick for this item. */
  picks: Record<string, Tier>;
}

export interface RoundResult {
  category: string;
  /** In reveal order: no agreement, then D up to S. */
  finalTiers: TierResult[];
  scores: Record<string, number>;
  /** How many items each player's counted ballot placed. */
  ranked: Record<string, number>;
  /** Players who pressed Submit (the rest ran out of time). */
  finishedIds: string[];
  itemCount: number;
  endedEarly: boolean;
  /** Players still in the room who never ranked (the round stopped waiting for them). */
  missingCount: number;
  practice: boolean;
  revealAtMs: number[];
  revealEndMs: number;
  displayMs: number;
  /** How far into the results the server already was when it sent this. */
  elapsedMs: number;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function record<T>(value: unknown, keep: (v: unknown) => v is T): Record<string, T> {
  const out: Record<string, T> = {};
  if (!value || typeof value !== "object") return out;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) if (keep(v)) out[k] = v;
  return out;
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Defensive parse of `tr_round_result` (bad fields become empty, never throw). */
export function parseRoundResult(data: unknown): RoundResult {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const rawTiers = Array.isArray(d.finalTiers) ? d.finalTiers : [];
  const finalTiers: TierResult[] = [];
  for (const raw of rawTiers) {
    if (!raw || typeof raw !== "object") continue;
    const r = raw as Record<string, unknown>;
    if (typeof r.item !== "string") continue;
    const counts = (r.voteCounts && typeof r.voteCounts === "object" ? r.voteCounts : {}) as Record<string, unknown>;
    const voteCounts = { S: 0, A: 0, B: 0, C: 0, D: 0 } as VoteCounts;
    for (const t of TIERS) voteCounts[t] = Math.max(0, num(counts[t]));
    const tiers = Array.isArray(r.tiers) ? r.tiers.filter(isTier) : [];
    finalTiers.push({
      item: r.item,
      tiers,
      tier: isTier(r.tier) ? r.tier : tiers[0] ?? null,
      voteCounts,
      picks: record(r.picks, isTier),
    });
  }
  const revealAtMs = Array.isArray(d.revealAtMs) ? d.revealAtMs.filter(isNum) : [];
  const revealEndMs = num(d.revealEndMs, revealAtMs.length ? revealAtMs[revealAtMs.length - 1] + 3000 : 0);
  return {
    category: typeof d.category === "string" ? d.category : "",
    finalTiers,
    scores: record(d.scores, isNum),
    ranked: record(d.ranked, isNum),
    finishedIds: Array.isArray(d.finishedIds) ? d.finishedIds.filter((x): x is string => typeof x === "string") : [],
    itemCount: num(d.itemCount, finalTiers.length),
    endedEarly: d.endedEarly === true,
    missingCount: Math.max(0, Math.round(num(d.missingCount))),
    practice: d.practice === true,
    revealAtMs,
    revealEndMs,
    displayMs: num(d.displayMs, revealEndMs + 8000),
    elapsedMs: Math.max(0, num(d.elapsedMs)),
  };
}

// ── Reveal clock ────────────────────────────────────────────────────────────

export interface RevealCursor {
  /** The item on centre stage (−1 during the intro beat). */
  index: number;
  /** Items that have already landed on the board (all of them once done). */
  landed: number;
  /** ms since the current item took centre stage (or since the start, in the intro). */
  sinceStepMs: number;
  /** Length of the current item's slot (ms). */
  stepMs: number;
  /** The reveal is over: the summary / podium shows. */
  done: boolean;
}

export function revealCursor(revealAtMs: readonly number[], revealEndMs: number, elapsedMs: number): RevealCursor {
  if (revealAtMs.length === 0 || elapsedMs >= revealEndMs) {
    return { index: revealAtMs.length - 1, landed: revealAtMs.length, sinceStepMs: 0, stepMs: 0, done: true };
  }
  let index = -1;
  for (let i = 0; i < revealAtMs.length; i++) if (elapsedMs >= revealAtMs[i]) index = i;
  const start = index < 0 ? 0 : revealAtMs[index];
  const next = index + 1 < revealAtMs.length ? revealAtMs[index + 1] : revealEndMs;
  return { index, landed: Math.max(0, index), sinceStepMs: elapsedMs - start, stepMs: next - start, done: false };
}

/**
 * When the consensus "stamp" lands within an item's slot. Most tiers stamp
 * quickly; S holds for a drum-roll first (scaled to the slot, so a compressed
 * 16-item reveal still has time to celebrate).
 */
export function stampDelayMs(tier: Tier | null, stepMs: number): number {
  if (tier === "S") return Math.round(Math.min(1400, stepMs * 0.32));
  return Math.round(Math.min(650, stepMs * 0.25));
}

// ── Outcomes ────────────────────────────────────────────────────────────────

export type ItemStatus = "match" | "miss" | "unranked";

export interface ItemOutcome {
  pick: Tier | null;
  status: ItemStatus;
  points: number;
}

/** One player's outcome on one item, read from the server's counted picks. */
export function itemOutcome(result: TierResult, playerId: string | undefined): ItemOutcome {
  const pick = playerId && Object.prototype.hasOwnProperty.call(result.picks, playerId) ? result.picks[playerId] : null;
  if (!pick) return { pick: null, status: "unranked", points: 0 };
  return result.tiers.includes(pick)
    ? { pick, status: "match", points: TIER_POINTS[pick] }
    : { pick, status: "miss", points: 0 };
}

/** Players whose pick matched the room on this item (ids, in pick order). */
export function matchedIds(result: TierResult): string[] {
  return Object.keys(result.picks).filter((id) => result.tiers.includes(result.picks[id]));
}

/** "S", "S/A tie" or "No agreement" — the honest consensus label. */
export function consensusLabel(result: Pick<TierResult, "tiers">): string {
  if (result.tiers.length === 0) return "No agreement";
  if (result.tiers.length === 1) return result.tiers[0];
  return `${result.tiers.join("/")} tie`;
}

export function totalVotes(counts: VoteCounts): number {
  return TIERS.reduce((sum, t) => sum + (counts[t] ?? 0), 0);
}

/** Share of voters who picked the winning tier (0–1); the agreement meter. */
export function agreementShare(result: Pick<TierResult, "tiers" | "voteCounts">): number {
  const total = totalVotes(result.voteCounts);
  if (total === 0 || result.tiers.length === 0) return 0;
  return result.voteCounts[result.tiers[0]] / total;
}

/** Board rows top to bottom, with a "no agreement" row only when needed. */
export function boardRows(results: readonly TierResult[]): (Tier | null)[] {
  const rows: (Tier | null)[] = [...TIERS];
  if (results.some((r) => r.tier === null)) rows.push(null);
  return rows;
}

// ── Layout arithmetic (TV) ──────────────────────────────────────────────────

/**
 * How many fixed-size chips fit a box (columns × lines), and how to split a
 * list so it never overflows: show the last `shown` items, plus a "+N more"
 * chip when `more > 0` (the "+N" takes one slot itself).
 */
export function chipCapacity(boxW: number, boxH: number, chipW: number, chipH: number, gap: number): number {
  if (!(boxW > 0 && boxH > 0 && chipW > 0 && chipH > 0)) return 0;
  const cols = Math.max(1, Math.floor((boxW + gap) / (chipW + gap)));
  const lines = Math.max(1, Math.floor((boxH + gap) / (chipH + gap)));
  return cols * lines;
}

export function fitChips<T>(items: readonly T[], capacity: number): { shown: T[]; more: number } {
  if (capacity <= 0) return { shown: [], more: items.length };
  if (items.length <= capacity) return { shown: [...items], more: 0 };
  const keep = Math.max(0, capacity - 1);
  return { shown: items.slice(items.length - keep), more: items.length - keep };
}
