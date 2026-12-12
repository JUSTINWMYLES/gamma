/**
 * server/src/games/registry-27-word-build/wordBuildLogic.ts
 *
 * Pure logic utilities for the Word Build game (registry-27).
 * Separated from the game class for testability.
 */

import { seededRng, stringSeed } from "../../utils/rng";

/** Deterministic fallback RNG for callers (tests) that don't pass one. */
const defaultRng = (): (() => number) => seededRng(stringSeed("word-build"));

// ── Word dictionary ──────────────────────────────────────────────────────────

/**
 * Each entry is a word plus every other real word its pieces can be
 * rearranged into. All words are 5–10 letters.
 */
export interface WordEntry {
  word: string;
  /**
   * The word first, then every other real English word that some team can
   * spell by putting the SAME pieces in a different order, for at least one
   * team size the game deals (3–8 phones). Which of them a given team can
   * actually reach depends on how many pieces its word was cut into; see
   * `arrangementsFor`. A team that spells any arrangement its pieces allow
   * counts as correct; anything else is the judges' call.
   */
  validArrangements: string[];
}

/** The design's cap: a word is only dealt when its pieces allow ≤ 3 real words. */
export const MAX_ARRANGEMENTS = 3;

/**
 * Curated word list: common English words, 5–10 letters.
 *
 * Sized so a full game never runs dry: every team-size pair the game can
 * deal (6–16 players) has at least `maxRounds + 1` (10 rounds + practice)
 * words in its normal range, so `selectWord` can't return null even if every
 * round of a game uses the tightest range (15–16 players: 8–10 letters).
 * `word-build.test.ts` checks that bound.
 *
 * Alternative arrangements (2026-12 curation). Every permutation of every
 * word's pieces, for every team size 3–8 it can be dealt to, was checked
 * against two large English word lists (ENABLE and a 370k-word list), and
 * each hit was then checked by hand. Kept: words an ordinary adult player
 * would recognise. Left out (the judges can still accept them): technical
 * or scientific terms (GAMIC, UMBELLAR, PERIANAL), archaic words (BEGIRD),
 * foreign words and plurals (ECLATS, LIVRES, CAPITAN, GRANDE), plant names
 * (SPURRIES), rare forms (SCAPE, PULPER, TWINER, WOLFER, UPRISERS,
 * AUSTERER, PATINING) and non-words the big list carries (DANCY, BOORT,
 * GREIT, TIGRE, ACONE, MONEL, PANTLE, MESPIL, NOWDER, WORDEN, BETASK,
 * SCALET, SCLATE, GARDON, GRANDO, ERVILS, PANCTIA, PINHOLD, ROTONDA,
 * UPFLOWER). Every other word in the list has no real rearrangement.
 */
const word = (w: string, ...alternatives: string[]): WordEntry => ({
  word: w,
  validArrangements: [w, ...alternatives],
});

export const WORD_LIST: WordEntry[] = [
  // 5 letters — fit teams of 3–5 (6–10 players)
  word("CANDY"), word("PIANO"), word("ROBOT"), word("PIZZA"), word("TIGER"), word("MAGIC"),
  word("OCEAN", "CANOE"), word("LEMON", "MELON"), word("SPACE", "CAPES", "PACES"),
  word("CLOUD", "COULD"), word("HONEY"), word("ZEBRA", "BRAZE"),
  // 6 letters
  word("PLANET", "PLATEN"), word("BRIDGE"), word("CHANGE"), word("FROZEN"), word("MARKET"),
  word("ORANGE", "ONAGER"), word("PURPLE"), word("SIMPLE", "IMPELS"), word("TRAVEL", "VARLET"),
  word("WONDER", "DOWNER"), word("BASKET"), word("CASTLE", "CLEATS"), word("DRAGON"),
  word("FLOWER", "FOWLER", "REFLOW"), word("GARDEN", "DANGER", "GANDER", "RANGED"),
  word("HAMMER"), word("JUNGLE"), word("KNIGHT"), word("LEGEND"), word("PENCIL"),
  word("ROCKET"), word("SILVER", "LIVERS", "SLIVER"), word("TROPHY"), word("WINTER"),
  // 7 letters
  word("BLANKET"), word("CAPTAIN"), word("DOLPHIN"), word("FORTUNE"), word("KINGDOM"),
  word("MONSTER", "MENTORS"), word("PENGUIN"), word("VOLCANO"), word("PANCAKE"), word("POPCORN"),
  word("RAINBOW"), word("PYRAMID"), word("TORNADO", "DONATOR", "ODORANT", "TANDOOR"),
  word("VAMPIRE"), word("GIRAFFE"), word("LANTERN"),
  // 8 letters — with 9–10, the only lengths that fit teams of 8 (15–16 players)
  word("PAINTING"), word("QUESTION"), word("SANDWICH"), word("TREASURE"), word("UMBRELLA"),
  word("CHAMPION"), word("DINOSAUR"), word("ELEPHANT"), word("MAGNETIC"), word("POWERFUL"),
  word("AIRPLANE"), word("BACKPACK"), word("BIRTHDAY"), word("BLIZZARD"), word("CAMPFIRE"),
  word("COMPUTER"), word("FIREWORK"), word("FLAMINGO"), word("HOMEWORK"), word("KANGAROO"),
  word("KEYBOARD"), word("MOUNTAIN"), word("MUSHROOM"), word("NOTEBOOK"), word("SKELETON"),
  word("SNOWBALL"), word("SUNSHINE"), word("SURPRISE"), word("WEREWOLF"), word("BASEBALL"),
  // 9 letters
  word("ADVENTURE"), word("BLUEBERRY"), word("BUTTERFLY"), word("CHAMELEON"),
  word("CHECKMATE"), word("CHOCOLATE"), word("CROCODILE"), word("DETECTIVE"),
  word("DRAGONFLY"), word("HAMBURGER"), word("JELLYFISH"), word("NIGHTMARE"),
  word("PARACHUTE"), word("PINEAPPLE"), word("SCARECROW"), word("SNOWFLAKE"),
  word("SPAGHETTI"), word("SUNFLOWER"), word("SUPERHERO"), word("TELESCOPE"),
  // 10 letters
  word("BASKETBALL"), word("BLACKBOARD"), word("HELICOPTER"), word("LIGHTHOUSE"),
  word("RAINFOREST"), word("SKATEBOARD"), word("STRAWBERRY"), word("TOOTHBRUSH"),
  word("TRAMPOLINE"), word("WATERMELON"),
];

// ── Arrangements ─────────────────────────────────────────────────────────────

/**
 * Can `target` be spelled by putting every one of `pieces` side by side in
 * some order? (Empty pieces are ignored.)
 */
export function canArrange(target: string, pieces: readonly string[]): boolean {
  const total = pieces.reduce((n, p) => n + p.length, 0);
  if (total !== target.length) return false;
  const used = pieces.map(() => false);
  const fill = (pos: number): boolean => {
    if (pos === target.length) return true;
    const tried = new Set<string>();
    for (let i = 0; i < pieces.length; i++) {
      const piece = pieces[i];
      if (used[i] || piece.length === 0 || tried.has(piece)) continue;
      if (!target.startsWith(piece, pos)) continue;
      tried.add(piece);
      used[i] = true;
      if (fill(pos + piece.length)) return true;
      used[i] = false;
    }
    return false;
  };
  return fill(0);
}

/**
 * The real words a team can spell from ITS pieces of `entry`: the word
 * itself first, then each listed alternative those pieces can form. The
 * same word cut into a different number of pieces allows different words
 * (GARDEN on 5 phones can also make GANDER; on 6 also DANGER and RANGED).
 */
export function arrangementsFor(entry: WordEntry, pieces: readonly string[]): string[] {
  const words = entry.validArrangements.filter((w) => canArrange(w, pieces));
  return words.length > 0 ? words : [entry.word];
}

/** `arrangementsFor` the pieces a team of `teamSize` would be dealt. */
export function arrangementsForTeamSize(entry: WordEntry, teamSize: number): string[] {
  return arrangementsFor(entry, splitWordIntoFragments(entry.word, teamSize).map((f) => f.letters));
}

// ── Fragment distribution ────────────────────────────────────────────────────

export interface Fragment {
  /** The letters on this device. */
  letters: string;
  /** 0-based index in the correct word order. */
  index: number;
}

/**
 * Split a word into N consecutive fragments for N team members.
 * Each fragment gets 1 or 2 letters; distributes as evenly as possible.
 *
 * @param word    The target word (uppercase)
 * @param count   Number of fragments (= number of team members)
 * @returns       Array of Fragment objects
 */
export function splitWordIntoFragments(word: string, count: number): Fragment[] {
  if (count <= 0) return [];
  if (count >= word.length) {
    // One letter per fragment; extra fragments get empty strings (shouldn't happen with valid words)
    return Array.from({ length: count }, (_, i) => ({
      letters: i < word.length ? word[i] : "",
      index: i,
    }));
  }

  const fragments: Fragment[] = [];
  const baseSize = Math.floor(word.length / count);
  const extra = word.length % count;
  let offset = 0;

  for (let i = 0; i < count; i++) {
    const size = baseSize + (i < extra ? 1 : 0);
    fragments.push({
      letters: word.substring(offset, offset + size),
      index: i,
    });
    offset += size;
  }

  return fragments;
}

/**
 * A teammate left mid-round: share their letters with the phones on either
 * side of them in the word, so the word can still be finished.
 *
 * The phone just before the gap gets the first half of the letters (at its
 * end), the phone just after gets the rest (at its start), so the fragments
 * stay consecutive. A single letter goes to the neighbour with fewer letters
 * (the earlier one on a tie). If the gap is at either end of the word, the
 * one neighbour gets everything.
 *
 * @param remaining  The remaining teammates' fragments (any order)
 * @param dropped    The fragment that left
 * @returns          New fragments, in the same order as `remaining`
 */
export function mergeDroppedFragment(remaining: Fragment[], dropped: Fragment): Fragment[] {
  const out = remaining.map((f) => ({ ...f }));
  const letters = dropped.letters;
  if (out.length === 0 || letters.length === 0) return out;

  let prev = -1;
  let next = -1;
  out.forEach((f, i) => {
    if (f.index < dropped.index && (prev === -1 || f.index > out[prev].index)) prev = i;
    if (f.index > dropped.index && (next === -1 || f.index < out[next].index)) next = i;
  });

  if (prev !== -1 && next !== -1) {
    const toPrev = letters.length === 1
      ? (out[prev].letters.length <= out[next].letters.length ? 1 : 0)
      : Math.ceil(letters.length / 2);
    out[prev].letters += letters.slice(0, toPrev);
    out[next].letters = letters.slice(toPrev) + out[next].letters;
  } else if (prev !== -1) {
    out[prev].letters += letters;
  } else if (next !== -1) {
    out[next].letters = letters + out[next].letters;
  }
  return out;
}

// ── Word selection ───────────────────────────────────────────────────────────

/**
 * Select a random word from the dictionary that fits both team sizes.
 * Prefers words where the letter count allows meaningful fragments
 * (each fragment gets 1–2 letters).
 *
 * The word must be long enough for the LARGER team (every member gets ≥1
 * letter — a shorter word makes `splitWordIntoFragments` emit empty-string
 * fragments that are unplayable) and short enough for the SMALLER team
 * (≤2 letters each, so fragments stay meaningful).
 *
 * @param minTeamSize     Players on the smaller team
 * @param maxTeamSize     Players on the larger team
 * @param usedWords       Words already used this session (to avoid repeats)
 * @param rng             Optional random function for testability
 * @returns               The selected WordEntry, or null if none fit
 */
export function selectWord(
  minTeamSize: number,
  maxTeamSize: number,
  usedWords: Set<string> = new Set(),
  rng: () => number = defaultRng(),
): WordEntry | null {
  // The design's cap: neither team's pieces may allow more than
  // MAX_ARRANGEMENTS real words (GARDEN on 6 phones allows 4).
  const capped = (entry: WordEntry) =>
    arrangementsForTeamSize(entry, minTeamSize).length <= MAX_ARRANGEMENTS &&
    arrangementsForTeamSize(entry, maxTeamSize).length <= MAX_ARRANGEMENTS;

  // Filter to words where both teams fit: each fragment gets 1–2 letters.
  const candidates = WORD_LIST.filter((entry) => {
    if (usedWords.has(entry.word)) return false;
    const len = entry.word.length;
    return len >= maxTeamSize && len <= minTeamSize * 2 && capped(entry);
  });

  if (candidates.length === 0) {
    // Fallback: allow any unused word still long enough that no team member
    // gets an empty fragment. If none exists, the caller skips the round
    // rather than emitting unplayable empty fragments.
    const fallback = WORD_LIST.filter(
      (e) => !usedWords.has(e.word) && e.word.length >= maxTeamSize && capped(e),
    );
    if (fallback.length === 0) return null;
    return fallback[Math.floor(rng() * fallback.length)];
  }

  return candidates[Math.floor(rng() * candidates.length)];
}

// ── Team assignment ──────────────────────────────────────────────────────────

export interface TeamAssignment {
  teamId: string;
  playerIds: string[];
}

/**
 * Split players into 2 roughly equal teams.
 * Shuffles the player list before splitting.
 *
 * @param playerIds  Array of player session IDs
 * @param rng        Optional random function
 * @returns          Two TeamAssignment objects
 */
export function assignTeams(
  playerIds: string[],
  rng: () => number = defaultRng(),
): [TeamAssignment, TeamAssignment] {
  // Shuffle using Fisher-Yates
  const shuffled = [...playerIds];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }

  const mid = Math.ceil(shuffled.length / 2);
  return [
    { teamId: "team-a", playerIds: shuffled.slice(0, mid) },
    { teamId: "team-b", playerIds: shuffled.slice(mid) },
  ];
}

export interface TeamReconcile {
  teams: [TeamAssignment, TeamAssignment];
  /** True when the teams were drawn now (the game's first round). */
  drawn: boolean;
  /** Players who weren't on a team and were added to one. */
  joined: string[];
  /** Players moved to the other team to even the sizes up. */
  moved: string[];
}

/**
 * Teams stay together for the whole game (the design forms them once, in
 * the lobby). Each round:
 *   - with no teams yet, draw them (`assignTeams`);
 *   - otherwise keep everyone on their team, dropping players who are no
 *     longer active;
 *   - add players who aren't on a team (joined late, sat a round out) to the
 *     smaller team, one at a time;
 *   - if drops left the teams more than one apart, move random players from
 *     the bigger team until they're within one.
 * Team ids and the order of the remaining members never change.
 */
export function reconcileTeams(
  previous: readonly TeamAssignment[] | null,
  activeIds: readonly string[],
  rng: () => number = defaultRng(),
): TeamReconcile {
  const active = new Set(activeIds);
  const prevA = previous?.find((t) => t.teamId === "team-a");
  const prevB = previous?.find((t) => t.teamId === "team-b");
  const a = (prevA?.playerIds ?? []).filter((id) => active.has(id));
  const b = (prevB?.playerIds ?? []).filter((id) => active.has(id));

  if (!previous || a.length + b.length === 0) {
    return { teams: assignTeams([...activeIds], rng), drawn: true, joined: [], moved: [] };
  }

  const onTeam = new Set([...a, ...b]);
  const newcomers = activeIds.filter((id) => !onTeam.has(id));
  const joined: string[] = [];
  for (const id of newcomers) {
    const toA = a.length < b.length || (a.length === b.length && rng() < 0.5);
    (toA ? a : b).push(id);
    joined.push(id);
  }

  const moved: string[] = [];
  while (Math.abs(a.length - b.length) > 1) {
    const [from, to] = a.length > b.length ? [a, b] : [b, a];
    const [id] = from.splice(Math.floor(rng() * from.length), 1);
    to.push(id);
    moved.push(id);
  }

  return {
    teams: [
      { teamId: "team-a", playerIds: a },
      { teamId: "team-b", playerIds: b },
    ],
    drawn: false,
    joined,
    moved,
  };
}

// ── Scoring ──────────────────────────────────────────────────────────────────

/** Points for the team that finishes first with a correct arrangement. */
export const FIRST_CORRECT_POINTS = 100;

/** Points for the team that finishes second with a correct arrangement. */
export const SECOND_CORRECT_POINTS = 50;

/** Points when both teams fail (draw). */
export const DRAW_POINTS = 0;

export interface TeamResult {
  teamId: string;
  completionTimeMs: number | null;
  /**
   * The verdict on the team's claim: true when the other team judged it
   * correct (or nobody objected in time), false when judged wrong, null when
   * the team never pressed Done.
   */
  judgedCorrect: boolean | null;
}

/**
 * Points per team: FIRST_CORRECT_POINTS for the earliest correct finish,
 * SECOND_CORRECT_POINTS for the next, DRAW_POINTS for everyone else.
 */
export function teamPointsFor(results: TeamResult[]): Map<string, number> {
  const finishers = results
    .filter((r) => r.judgedCorrect === true && r.completionTimeMs !== null)
    .sort((a, b) => (a.completionTimeMs as number) - (b.completionTimeMs as number));

  const points = new Map<string, number>();
  for (const r of results) points.set(r.teamId, DRAW_POINTS);
  if (finishers[0]) points.set(finishers[0].teamId, FIRST_CORRECT_POINTS);
  if (finishers[1]) points.set(finishers[1].teamId, SECOND_CORRECT_POINTS);
  return points;
}

/**
 * Compute per-player scores for a round based on team results.
 *
 * @param teams      Array of team assignments
 * @param results    Array of team results
 * @returns          Map of playerId → points earned this round
 */
export function scoreRoundResults(
  teams: TeamAssignment[],
  results: TeamResult[],
): Map<string, number> {
  const teamPoints = teamPointsFor(results);
  const scores = new Map<string, number>();
  for (const team of teams) {
    const points = teamPoints.get(team.teamId) ?? DRAW_POINTS;
    for (const playerId of team.playerIds) scores.set(playerId, points);
  }
  return scores;
}

/**
 * Default build time in seconds (`static defaultTimeLimitSecs`). The host's
 * lobby "Time limit" (10–300 s) overrides it; see `buildDurationSecs`.
 */
export const ROUND_DURATION_SECS = 60;

/** Bounds the lobby enforces on `gameConfig.timeLimitSecs`. */
export const MIN_BUILD_SECS = 10;
export const MAX_BUILD_SECS = 300;

/** The build stage length for a configured time limit (falls back to 60 s). */
export function buildDurationSecs(timeLimitSecs: unknown): number {
  if (typeof timeLimitSecs !== "number" || !Number.isFinite(timeLimitSecs)) return ROUND_DURATION_SECS;
  return Math.min(MAX_BUILD_SECS, Math.max(MIN_BUILD_SECS, Math.round(timeLimitSecs)));
}

/** Minimum players required to play. */
export const MIN_PLAYERS = 6;

/** Maximum players supported — capped at the lobby limit (GammaRoom.MAX_LOBBY_PLAYERS = 16). */
export const MAX_PLAYERS = 16;
