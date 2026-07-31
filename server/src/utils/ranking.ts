/**
 * server/src/utils/ranking.ts
 *
 * Shared, tie-aware ranking helpers — the single source of truth for
 * competition placement across all games, the scoreboard, and the bracket.
 *
 * Standard-competition ("1224") ranking: equal sort-key rows share a rank, and
 * the next rank skips by the number of tied rows. This retires the per-game
 * strict-distinct-rank bugs where ties produced fake 1st/2nd trophies or
 * awarded a single-winner bonus to one arbitrary tied player
 * (S9–S13, S45, S48, S58, and the client display fixes C5/C6/C24).
 */

import { seededShuffle } from "./rng";

export interface RankSlot<T> {
  /** The original item. */
  item: T;
  /** 1-based standard-competition rank. Ties share a rank. */
  rank: number;
  /** The item's original position in the input array (for stable tiebreak). */
  index: number;
  /** The sort key used for ranking. */
  key: number;
}

export interface RankOptions {
  /**
   * When true, lower keys rank better (e.g. paint-match distance, race time).
   * Default false (higher is better, e.g. score).
   */
  ascending?: boolean;
}

/**
 * Rank `items` by `keyFn` using standard-competition ranking.
 *
 * Returns a new array of {@link RankSlot}s sorted best-first. Equal keys share
 * a rank; the next distinct key's rank skips by the count of preceding ties
 * (e.g. keys 100,100,90,90,80 → ranks 1,1,3,3,5). Ties are broken stably by the
 * original input index, so callers that need a reproducible order across ties
 * should pre-sort their input by a seeded criterion.
 */
export function rankWithTies<T>(
  items: readonly T[],
  keyFn: (item: T) => number,
  options?: RankOptions,
): RankSlot<T>[] {
  const sign = options?.ascending ? 1 : -1;
  const indexed = items.map((item, index) => ({ item, index, key: keyFn(item) }));
  indexed.sort((a, b) => sign * (a.key - b.key) || a.index - b.index);

  const slots: RankSlot<T>[] = [];
  let rank = 0;
  let prevKey = Number.NaN;
  for (let i = 0; i < indexed.length; i++) {
    const { item, index, key } = indexed[i];
    if (i === 0 || key !== prevKey) {
      rank = i + 1; // standard competition: next rank = count so far + 1
      prevKey = key;
    }
    slots.push({ item, rank, index, key });
  }
  return slots;
}

/**
 * Return every item tied for the best key (rank 1). Use this to award a "winner"
 * bonus to *all* tied first-place players instead of a single arbitrary one
 * (the S12/S13/S45/S48 single-winner-on-tie bug).
 */
export function topTied<T>(
  items: readonly T[],
  keyFn: (item: T) => number,
  options?: RankOptions,
): T[] {
  return rankWithTies(items, keyFn, options)
    .filter((slot) => slot.rank === 1)
    .map((slot) => slot.item);
}

/**
 * Return every item with rank <= `n` (standard-competition). Includes all items
 * tied at the cut line, so the result may contain more than `n` items. Games
 * that must advance an exact count should apply a deterministic tiebreak among
 * the ties at the cut (see the bracket runner) rather than truncating.
 */
export function topNWithTies<T>(
  items: readonly T[],
  keyFn: (item: T) => number,
  n: number,
  options?: RankOptions,
): T[] {
  return rankWithTies(items, keyFn, options)
    .filter((slot) => slot.rank <= n)
    .map((slot) => slot.item);
}

/**
 * Select *exactly* `n` advancing items from `items` ranked by `keyFn`,
 * breaking ties at the cut line **deterministically** with a seeded RNG so the
 * same inputs always yield the same advancers. This eliminates the
 * "iteration order silently decides who advances" bug (S11, S58): items ranked
 * strictly above the cut advance unconditionally, and the items tied at the
 * cut rank are seeded-shuffled to fill the remaining slots.
 *
 * If `items.length <= n`, all items are returned (no cut, no tiebreak).
 */
export function pickTopN<T>(
  items: readonly T[],
  keyFn: (item: T) => number,
  n: number,
  seed: number,
  options?: RankOptions,
): T[] {
  if (items.length <= n) return [...items];
  const slots = rankWithTies(items, keyFn, options);
  const cutSlot = slots[Math.min(n, slots.length) - 1];
  if (!cutSlot) return [];
  const cutRank = cutSlot.rank;

  const result: T[] = [];
  for (const slot of slots) {
    if (slot.rank < cutRank) result.push(slot.item);
  }
  const remaining = n - result.length;
  if (remaining > 0) {
    const ties = slots.filter((slot) => slot.rank === cutRank).map((slot) => slot.item);
    const shuffled = seededShuffle(ties, seed);
    for (const item of shuffled.slice(0, remaining)) result.push(item);
  }
  return result;
}

/**
 * Assign standard-competition ranks to an *already sorted* (best-first) array,
 * detecting ties with `equal`. Items that compare equal share a rank and the
 * next distinct item's rank skips by the count of preceding ties. Use this for
 * multi-key comparators that cannot be reduced to a single numeric key (e.g.
 * fire-match's finished→finishedAt→stages→contribution ordering).
 *
 * Returns the 1-based rank for each position.
 */
export function rankSorted<T>(
  sorted: readonly T[],
  equal: (a: T, b: T) => boolean,
): number[] {
  const ranks = new Array<number>(sorted.length);
  let rank = 0;
  for (let i = 0; i < sorted.length; i++) {
    if (i === 0 || !equal(sorted[i], sorted[i - 1])) rank = i + 1;
    ranks[i] = rank;
  }
  return ranks;
}

/**
 * Multi-key version of {@link pickTopN}: select exactly `n` items from an
 * already sorted (best-first) array, breaking ties at the cut line (items where
 * `equal(a, b)` is true) deterministically by `seed`. Eliminates
 * iteration-order-decides-advancement for composite comparators (S58).
 */
export function pickTopNSorted<T>(
  sorted: readonly T[],
  equal: (a: T, b: T) => boolean,
  n: number,
  seed: number,
): T[] {
  if (sorted.length <= n) return [...sorted];
  const ranks = rankSorted(sorted, equal);
  const limit = Math.min(n, sorted.length);
  const cutRank = ranks[limit - 1];

  const result: T[] = [];
  for (let i = 0; i < sorted.length; i++) {
    if (ranks[i] < cutRank) result.push(sorted[i]);
  }
  const remaining = n - result.length;
  if (remaining > 0) {
    const ties: T[] = [];
    for (let i = 0; i < sorted.length; i++) {
      if (ranks[i] === cutRank) ties.push(sorted[i]);
    }
    const shuffled = seededShuffle(ties, seed);
    for (const item of shuffled.slice(0, remaining)) result.push(item);
  }
  return result;
}