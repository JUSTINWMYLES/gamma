/**
 * server/src/games/registry-11-tier-ranking/tierRankingLogic.ts
 *
 * Pure logic utilities for the S-Tier Ranking game (registry-11).
 * Separated from the game class for testability.
 */

// ── Tiers ─────────────────────────────────────────────────────────────────────

/** Ordered from highest to lowest. */
export const TIERS = ["S", "A", "B", "C", "D"] as const;
export type Tier = (typeof TIERS)[number];

/** Points a player earns for an item when their tier is the room's consensus. */
export const TIER_POINTS: Record<Tier, number> = {
  S: 5,
  A: 4,
  B: 3,
  C: 2,
  D: 1,
};

export function isTier(value: unknown): value is Tier {
  return typeof value === "string" && (TIERS as readonly string[]).includes(value);
}

// ── Category suggestions ──────────────────────────────────────────────────────

export const CATEGORY_SUGGESTIONS: string[] = [
  "Best cereals",
  "Superhero movies",
  "Pizza toppings",
  "90s cartoons",
  "Sports",
  "Video games",
  "Fast food restaurants",
  "Board games",
  "Ice cream flavors",
  "Dog breeds",
  "Marvel characters",
  "Streaming services",
  "Social media apps",
  "Candy bars",
  "Animated movies",
  "Holiday traditions",
  "Theme park rides",
  "Reality TV shows",
  "Rock bands",
  "Sandwiches",
  "Breakfast foods",
  "Chip flavors",
  "Pixar movies",
  "Card games",
  "Zoo animals",
  "Pasta shapes",
  "Kitchen gadgets",
  "Cartoon villains",
  "Desserts",
  "School subjects",
  "Soft drinks",
  "Vacation spots",
  "Halloween candy",
  "Dance moves",
  "Superpowers",
  "Condiments",
];

/** How many suggestions the chooser is offered each round. */
export const SUGGESTIONS_SHOWN = 8;

/** Lowercase, trimmed, single-spaced — the key used to spot a repeated category. */
export function normalizeCategory(category: string): string {
  return category.trim().toLowerCase().replace(/\s+/g, " ");
}

/** Fisher–Yates with an injected RNG (never Math.random on the server). */
function shuffleWith<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * This round's suggestions: the curated list minus categories this game has
 * already played, shuffled, trimmed to `count`. If every suggestion has been
 * used (10 rounds of 36 can't, but be safe) the full list is offered again.
 */
export function roundSuggestions(
  usedCategories: Iterable<string>,
  rng: () => number,
  count = SUGGESTIONS_SHOWN,
): string[] {
  const used = new Set<string>();
  for (const c of usedCategories) used.add(normalizeCategory(c));
  const fresh = CATEGORY_SUGGESTIONS.filter((s) => !used.has(normalizeCategory(s)));
  const pool = fresh.length > 0 ? fresh : CATEGORY_SUGGESTIONS;
  return shuffleWith(pool, rng).slice(0, Math.max(1, count));
}

// ── Category chooser ──────────────────────────────────────────────────────────

/**
 * Randomly select one player to be the category chooser.
 *
 * @param playerIds  Array of active player session IDs
 * @param rng        Seeded random function (see utils/rng.ts)
 * @returns          The chosen player's session ID
 */
export function selectCategoryChooser(
  playerIds: string[],
  rng: () => number,
): string {
  return playerIds[Math.floor(rng() * playerIds.length)];
}

/**
 * P7: deal choosers like a seeded shuffle — every active player chooses once
 * before anyone chooses twice. `alreadyChose` holds who has chosen in the
 * current cycle; when nobody is left the cycle restarts (`newCycle`), and the
 * caller clears its set before recording the new chooser.
 */
export function nextCategoryChooser(
  playerIds: string[],
  alreadyChose: ReadonlySet<string>,
  rng: () => number,
): { chooserId: string; newCycle: boolean } {
  if (playerIds.length === 0) return { chooserId: "", newCycle: false };
  const fresh = playerIds.filter((id) => !alreadyChose.has(id));
  const newCycle = fresh.length === 0;
  return { chooserId: selectCategoryChooser(newCycle ? playerIds : fresh, rng), newCycle };
}

/**
 * Pick a random category suggestion (the auto-pick when the chooser runs out
 * of time). Draws from `pool` — the suggestions the chooser was shown — so
 * the room never gets a category it has already played.
 */
export function pickRandomSuggestion(
  rng: () => number,
  pool: readonly string[] = CATEGORY_SUGGESTIONS,
): string {
  const list = pool.length > 0 ? pool : CATEGORY_SUGGESTIONS;
  return list[Math.floor(rng() * list.length)];
}

// ── Entry normalization & deduplication ───────────────────────────────────────

/**
 * Normalize an entry string for comparison: trim whitespace and lowercase.
 * Returns null if the entry is empty after normalization.
 */
export function normalizeEntry(entry: string): string | null {
  const normalized = entry.trim().toLowerCase().replace(/\s+/g, " ");
  return normalized.length > 0 ? normalized : null;
}

/**
 * Check whether an entry is a duplicate of any entry already in the list.
 * Comparison is case-insensitive and whitespace-normalized.
 */
export function isDuplicateEntry(entry: string, existingEntries: string[]): boolean {
  const normalized = normalizeEntry(entry);
  if (!normalized) return false;
  return existingEntries.some((e) => normalizeEntry(e) === normalized);
}

/**
 * Return true when every expected player has responded exactly once.
 *
 * Extra responses from players outside the expected list are ignored so a
 * stale reconnect or duplicated client event cannot hold the phase open.
 */
export function haveAllExpectedPlayersResponded(
  expectedPlayerIds: string[],
  respondingPlayerIds: Iterable<string>,
): boolean {
  if (expectedPlayerIds.length === 0) return true;

  const expected = new Set(expectedPlayerIds);
  const responded = new Set<string>();

  for (const playerId of respondingPlayerIds) {
    if (expected.has(playerId)) {
      responded.add(playerId);
    }
  }

  return responded.size === expected.size;
}

// ── Consensus ─────────────────────────────────────────────────────────────────

export interface VoteCounts {
  S: number;
  A: number;
  B: number;
  C: number;
  D: number;
}

/**
 * A tier needs at least this many votes to be the room's pick. A lone vote is
 * never a consensus, so nobody can score by agreeing with themselves (in a
 * 2-player room, S vs D is "no agreement", not an S/D tie both sides win).
 */
export const MIN_CONSENSUS_VOTES = 2;

/**
 * P4: THE consensus function — the TV board, the phone cards and the scoring
 * all use it, so what the room is shown is exactly what everyone is scored
 * against. Returns every tier tied for the most votes (highest tier first),
 * or `[]` when no tier reached {@link MIN_CONSENSUS_VOTES} ("no agreement").
 */
export function consensusTiers(voteCounts: VoteCounts): Tier[] {
  let best = 0;
  for (const tier of TIERS) best = Math.max(best, voteCounts[tier] ?? 0);
  if (best < MIN_CONSENSUS_VOTES) return [];
  return TIERS.filter((tier) => voteCounts[tier] === best);
}

/** Points one pick earns against an item's consensus (0 when it isn't one of the consensus tiers). */
export function pointsForPick(consensus: readonly Tier[], pick: Tier | null | undefined): number {
  return pick && consensus.includes(pick) ? TIER_POINTS[pick] : 0;
}

export interface ItemResult {
  item: string;
  /** The room's consensus: every tied top tier, highest first; `[]` = no agreement. */
  tiers: Tier[];
  /** The board row the item lands in: the highest consensus tier, or null (no agreement). */
  tier: Tier | null;
  voteCounts: VoteCounts;
  /** Each player's counted pick for this item (players who left it unranked are absent). */
  picks: Record<string, Tier>;
}

/**
 * Tally every player's counted picks and work out each item's consensus with
 * {@link consensusTiers}.
 *
 * @param votes  Map of playerId → (Map of item → tier)
 * @param items  Ordered list of all items in the round
 */
export function aggregateVotes(
  votes: Map<string, Map<string, Tier>>,
  items: string[],
): ItemResult[] {
  return items.map((item) => {
    const counts: VoteCounts = { S: 0, A: 0, B: 0, C: 0, D: 0 };
    const picks: Record<string, Tier> = {};
    for (const [playerId, playerVotes] of votes.entries()) {
      const tier = playerVotes.get(item);
      if (isTier(tier)) {
        counts[tier]++;
        picks[playerId] = tier;
      }
    }
    const tiers = consensusTiers(counts);
    return { item, tiers, tier: tiers[0] ?? null, voteCounts: counts, picks };
  });
}

// ── Scoring ───────────────────────────────────────────────────────────────────

/**
 * Per-player points for a round: for each item, TIER_POINTS[your pick] when
 * your pick is one of the item's consensus tiers ({@link consensusTiers}),
 * otherwise 0. Items a player left unranked score 0.
 *
 * @param playerVotes  Map of playerId → (Map of item → tier)
 * @param results      Results from aggregateVotes()
 */
export function scoreRound(
  playerVotes: Map<string, Map<string, Tier>>,
  results: ItemResult[],
): Map<string, number> {
  const scores = new Map<string, number>();
  for (const [playerId, votes] of playerVotes.entries()) {
    let total = 0;
    for (const { item, tiers } of results) total += pointsForPick(tiers, votes.get(item));
    scores.set(playerId, total);
  }
  return scores;
}

/** Board order for the reveal: "no agreement" first, then D, C, B, A, S. */
const REVEAL_ORDER: Record<Tier | "none", number> = { none: 0, D: 1, C: 2, B: 3, A: 4, S: 5 };

/**
 * Order results for the reveal — "no agreement" items, then the lowest tier
 * up to the highest — keeping the original item order within each group.
 */
export function orderResultsForReveal<T extends { tier: Tier | null }>(results: T[]): T[] {
  return results
    .map((result, index) => ({ result, index }))
    .sort((a, b) => {
      const diff = REVEAL_ORDER[a.result.tier ?? "none"] - REVEAL_ORDER[b.result.tier ?? "none"];
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map(({ result }) => result);
}

// ── Reveal timeline ──────────────────────────────────────────────────────────

/** "The room has spoken…" beat before the first item. */
export const REVEAL_INTRO_MS = 2_000;
/**
 * P9: time each item holds centre stage, by where it lands. Low tiers move
 * quickly; S gets a drum-roll hold before it drops.
 */
export const REVEAL_STEP_MS: Record<Tier | "none", number> = {
  none: 2_200,
  D: 2_500,
  C: 2_500,
  B: 3_500,
  A: 3_500,
  S: 5_000,
};
/** The item reveal never runs longer than this; big rounds are paced faster. */
export const REVEAL_BUDGET_MS = 40_000;
/** …but no item is on screen for less than this. */
export const REVEAL_MIN_STEP_MS = 1_600;
/** The round-score podium after the last item. */
export const RESULTS_SUMMARY_MS = 8_000;

export interface RevealSchedule {
  /** When each item (in reveal order) takes centre stage, from the results start. */
  revealAtMs: number[];
  /** When the last item has landed and the score summary takes over. */
  revealEndMs: number;
  /** How long the results phase lasts in total. */
  displayMs: number;
}

/**
 * The shared reveal clock. The server sends it with the results so the TV and
 * every phone step through the same item at the same moment.
 */
export function buildRevealSchedule(ordered: readonly { tier: Tier | null }[]): RevealSchedule {
  const steps = ordered.map((r) => REVEAL_STEP_MS[r.tier ?? "none"]);
  const total = steps.reduce((a, b) => a + b, 0);
  const scale = total > REVEAL_BUDGET_MS ? REVEAL_BUDGET_MS / total : 1;
  const revealAtMs: number[] = [];
  let t = REVEAL_INTRO_MS;
  for (const step of steps) {
    revealAtMs.push(t);
    t += Math.max(REVEAL_MIN_STEP_MS, Math.round(step * scale));
  }
  return { revealAtMs, revealEndMs: t, displayMs: t + RESULTS_SUMMARY_MS };
}

export function getResultsDisplayMs(ordered: readonly { tier: Tier | null }[]): number {
  return buildRevealSchedule(ordered).displayMs;
}

// ── Constants ─────────────────────────────────────────────────────────────────

/** Duration for the category-pick phase (seconds). */
export const CATEGORY_PICK_DURATION_SECS = 45;

/** Duration for the entry-submission phase (seconds). */
export const ENTRY_SUBMIT_DURATION_SECS = 50;

/** Default duration for the tier-ranking phase (seconds); the lobby's time limit overrides it. */
export const TIER_RANK_DURATION_SECS = 90;

/**
 * P10: the lobby's "Time limit" sets the ranking window (same 10–300 s bounds as the room).
 * When left at the default (or unset), scales with item count: clamp(90, 60 + items*5, 180).
 */
export function rankingDurationSecs(timeLimitSecs: unknown, itemCount?: number): number {
  const scaledDefault =
    typeof itemCount === "number" && Number.isFinite(itemCount) && itemCount >= 0
      ? Math.min(180, Math.max(90, 60 + Math.floor(itemCount) * 5))
      : TIER_RANK_DURATION_SECS;
  if (typeof timeLimitSecs !== "number" || !Number.isFinite(timeLimitSecs)) return scaledDefault;
  const clamped = Math.max(10, Math.min(300, Math.round(timeLimitSecs)));
  return clamped === TIER_RANK_DURATION_SECS ? scaledDefault : clamped;
}

/** Fewer unique entries than this and the round is skipped (nothing to compare). */
export const MIN_ENTRIES = 2;

/** Minimum number of connected players required to start a round. */
export const MIN_PLAYERS = 2;

/** Maximum number of supported players. */
export const MAX_PLAYERS = 16;

/**
 * Maximum accepted length (in code units) for a category or entry string.
 * The client enforces maxlength=60 on its inputs, but a raw-WebSocket client is
 * not bound by the UI — without a server-side cap a malicious client could send
 * multi-megabyte strings that get replicated to every connected player (memory
 * + bandwidth amplification, S26). This hard cap is enforced before any string
 * is stored or broadcast.
 */
export const MAX_CATEGORY_LENGTH = 60;
export const MAX_ENTRY_LENGTH = 60;
