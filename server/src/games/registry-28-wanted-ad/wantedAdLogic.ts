export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 12;

// ── Timing ──────────────────────────────────────────────────────────────────
// The writing windows follow the host's "Time limit" (gameConfig.timeLimitSecs,
// 10–300 in the lobby). The poster window is the time limit itself; inventing
// and drawing an outlaw gets a third more. Both end early once everyone
// expected has turned in.

/** `static defaultTimeLimitSecs`: a 110 s poster window and a 150 s outlaw window. */
export const DEFAULT_TIME_LIMIT_SECS = 110;
export const MIN_POSTER_SECS = 30;
export const MAX_POSTER_SECS = 240;
export const MIN_CHARACTER_SECS = 45;
export const MAX_CHARACTER_SECS = 300;

/** Each finished poster is on the wanted wall for 10 s (design doc). */
export const POSTER_REVEAL_MS = 10_000;

/** The vote lasts 5 s per poster, between 25 s and 60 s. */
export const VOTING_SECS_PER_POSTER = 5;
export const MIN_VOTING_SECS = 25;
export const MAX_VOTING_SECS = 60;

export const RESULTS_DISPLAY_MS = 15_000;

// ── Scoring ─────────────────────────────────────────────────────────────────
export const PARTICIPATION_POINTS = 25;
export const VOTE_RECEIVED_POINTS = 50;
export const WINNER_BONUS = 100;
/** The player who invented a poster's outlaw earns this per vote the poster gets. */
export const CREATOR_VOTE_POINTS = 25;

export const MAX_CHARACTER_NAME_LENGTH = 28;
export const MAX_CHARACTER_DESCRIPTION_LENGTH = 120;
export const MAX_CONDITION_LENGTH = 28;
export const MAX_REASON_LENGTH = 120;
export const MAX_BOUNTY_LENGTH = 40;

export interface WantedCharacterSubmission {
  creatorId: string;
  name: string;
  description: string;
  portraitDesign: string;
  submittedAt: number;
}

export interface WantedCharacterAssignment {
  creatorId: string;
  name: string;
  description: string;
  portraitDesign: string;
}

export interface WantedPosterSubmission {
  authorId: string;
  characterCreatorId: string;
  characterName: string;
  characterDescription: string;
  portraitDesign: string;
  condition: string;
  bounty: string;
  reason: string;
  submittedAt: number;
  /** 1-based place on the wanted wall (reveal order); the ballot uses the same numbers. */
  number?: number;
}

export interface WantedPosterResult extends WantedPosterSubmission {
  voteCount: number;
  isWinner: boolean;
}

function clampSecs(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function timeLimitOrDefault(timeLimitSecs: unknown): number {
  return typeof timeLimitSecs === "number" && Number.isFinite(timeLimitSecs) && timeLimitSecs > 0
    ? timeLimitSecs
    : DEFAULT_TIME_LIMIT_SECS;
}

/** Poster-writing window for the host's time limit. */
export function posterWindowSecs(timeLimitSecs: unknown): number {
  return clampSecs(timeLimitOrDefault(timeLimitSecs), MIN_POSTER_SECS, MAX_POSTER_SECS);
}

/** Outlaw-creation window (name + drawing + description) for the host's time limit. */
export function characterWindowSecs(timeLimitSecs: unknown): number {
  return clampSecs((timeLimitOrDefault(timeLimitSecs) * 15) / 11, MIN_CHARACTER_SECS, MAX_CHARACTER_SECS);
}

/** Vote window: clamp(25 s, 5 s × posters, 60 s). */
export function votingWindowSecs(posterCount: number): number {
  const n = Number.isFinite(posterCount) ? Math.max(0, Math.floor(posterCount)) : 0;
  return clampSecs(n * VOTING_SECS_PER_POSTER, MIN_VOTING_SECS, MAX_VOTING_SECS);
}

function normalizeText(value: string, maxLength: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

export function normalizeCharacterName(value: string): string {
  return normalizeText(value, MAX_CHARACTER_NAME_LENGTH);
}

export function normalizeCharacterDescription(value: string): string {
  return normalizeText(value, MAX_CHARACTER_DESCRIPTION_LENGTH);
}

export function normalizeCondition(value: string): string {
  return normalizeText(value, MAX_CONDITION_LENGTH);
}

export function normalizeReason(value: string): string {
  return normalizeText(value, MAX_REASON_LENGTH);
}

export function normalizeBounty(value: unknown): string {
  if (value === null || value === undefined) return "";
  return normalizeText(String(value), MAX_BOUNTY_LENGTH);
}

/** A poster needs at least one written line (condition, bounty or reason). */
export function posterHasContent(poster: Pick<WantedPosterSubmission, "condition" | "bounty" | "reason">): boolean {
  return [poster.condition, poster.bounty, poster.reason].some((line) => line.trim().length > 0);
}

/** Fisher-Yates with the caller's seeded RNG (never Math.random). */
export function shuffleWithRng<T>(items: readonly T[], rng: () => number): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export function createRoundAssignments(
  playerIds: string[],
  rng: () => number,
): Map<string, string> {
  if (playerIds.length < 2) return new Map();

  const order = shuffleWithRng(playerIds, rng);
  const assignments = new Map<string, string>();
  for (let i = 0; i < order.length; i++) {
    assignments.set(order[i], order[(i + 1) % order.length]);
  }
  return assignments;
}

function toAssignment(character: WantedCharacterSubmission): WantedCharacterAssignment {
  return {
    creatorId: character.creatorId,
    name: character.name,
    description: character.description,
    portraitDesign: character.portraitDesign,
  };
}

/**
 * The creation round: a seeded cycle over the players who turned in an
 * outlaw, so each writes up the next one's creation (never their own).
 */
export function buildCharacterAssignments(
  characters: WantedCharacterSubmission[],
  rng: () => number,
): Map<string, WantedCharacterAssignment> {
  const characterIds = characters.map((character) => character.creatorId);
  const assignments = createRoundAssignments(characterIds, rng);
  const byCreatorId = new Map(characters.map((character) => [character.creatorId, character]));

  return new Map(
    [...assignments.entries()]
      .map(([authorId, targetCreatorId]) => {
        const target = byCreatorId.get(targetCreatorId);
        if (!target) return null;
        return [authorId, toAssignment(target)] as const;
      })
      .filter((entry): entry is readonly [string, WantedCharacterAssignment] => entry !== null),
  );
}

/**
 * Later rounds re-deal the outlaw pool from the creation round to every
 * active player:
 *  - nobody gets the outlaw they invented;
 *  - an outlaw is dealt twice only when there are more writers than outlaws;
 *  - where possible, nobody gets an outlaw they have written up before
 *    (`history`: author id → creator ids of the outlaws they had).
 * Seeded attempts at a randomised greedy deal; the cheapest one wins.
 */
export function dealOutlaws(
  authorIds: string[],
  pool: WantedCharacterSubmission[],
  history: ReadonlyMap<string, ReadonlySet<string>>,
  rng: () => number,
  attempts = 48,
): Map<string, WantedCharacterAssignment> {
  const byCreator = new Map(pool.map((character) => [character.creatorId, character]));
  const creators = [...byCreator.keys()];
  const authors = [...new Set(authorIds)];
  if (creators.length < 2 || authors.length === 0) return new Map();

  let best: Map<string, string> | null = null;
  let bestCost = Number.POSITIVE_INFINITY;

  for (let attempt = 0; attempt < attempts && bestCost > 0; attempt++) {
    const uses = new Map<string, number>();
    const pairs = new Map<string, string>();
    let repeats = 0;
    for (const author of shuffleWithRng(authors, rng)) {
      const seen = history.get(author);
      let pick = "";
      let pickKey = Number.POSITIVE_INFINITY;
      for (const creatorId of creators) {
        if (creatorId === author) continue;
        const key = (uses.get(creatorId) ?? 0) * 100 + (seen?.has(creatorId) ? 10 : 0) + rng();
        if (key < pickKey) {
          pickKey = key;
          pick = creatorId;
        }
      }
      if (!pick) continue;
      if (seen?.has(pick)) repeats++;
      pairs.set(author, pick);
      uses.set(pick, (uses.get(pick) ?? 0) + 1);
    }
    // Pairs of writers sharing an outlaw: zero when nobody shares, and
    // lowest when the sharing is spread evenly (2 + 2 beats 3 + 1).
    let shared = 0;
    for (const count of uses.values()) shared += (count * (count - 1)) / 2;
    const cost = shared * 100 + repeats;
    if (cost < bestCost) {
      best = pairs;
      bestCost = cost;
    }
  }

  const deal = new Map<string, WantedCharacterAssignment>();
  if (!best) return deal;
  for (const author of authors) {
    const creatorId = best.get(author);
    const character = creatorId ? byCreator.get(creatorId) : undefined;
    if (character) deal.set(author, toAssignment(character));
  }
  return deal;
}

export function haveAllExpectedPlayersResponded(
  responded: Set<string>,
  expectedPlayerIds: string[],
): boolean {
  return expectedPlayerIds.every((playerId) => responded.has(playerId));
}

export function tallyPosterVotes(
  posters: WantedPosterSubmission[],
  votes: Map<string, string>,
): WantedPosterResult[] {
  const counts = new Map<string, number>();
  for (const poster of posters) counts.set(poster.authorId, 0);
  for (const targetAuthorId of votes.values()) {
    if (counts.has(targetAuthorId)) {
      counts.set(targetAuthorId, (counts.get(targetAuthorId) ?? 0) + 1);
    }
  }

  const highestVoteCount = Math.max(0, ...counts.values());
  return posters
    .map((poster) => ({
      ...poster,
      voteCount: counts.get(poster.authorId) ?? 0,
      isWinner: highestVoteCount > 0 && (counts.get(poster.authorId) ?? 0) === highestVoteCount,
    }))
    .sort((a, b) => {
      if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
      // Ties keep wall order (falls back to submit order without numbers).
      const byNumber = (a.number ?? 0) - (b.number ?? 0);
      if (byNumber !== 0) return byNumber;
      return a.submittedAt - b.submittedAt;
    });
}

/** Points each outlaw's inventor earns: CREATOR_VOTE_POINTS per vote their outlaw's poster got. */
export function computeOutlawPoints(results: WantedPosterResult[]): Map<string, number> {
  const points = new Map<string, number>();
  for (const result of results) {
    if (!result.characterCreatorId || result.voteCount <= 0) continue;
    points.set(
      result.characterCreatorId,
      (points.get(result.characterCreatorId) ?? 0) + result.voteCount * CREATOR_VOTE_POINTS,
    );
  }
  return points;
}

/**
 * Round points per player: poster authors get participation + per-vote
 * points + the winner bonus; outlaw inventors add CREATOR_VOTE_POINTS per
 * vote their outlaw's poster earned.
 */
export function computeRoundPoints(results: WantedPosterResult[]): Map<string, number> {
  const scores = new Map<string, number>();
  const add = (id: string, points: number) => scores.set(id, (scores.get(id) ?? 0) + points);

  for (const result of results) {
    let points = PARTICIPATION_POINTS + result.voteCount * VOTE_RECEIVED_POINTS;
    if (result.isWinner) points += WINNER_BONUS;
    add(result.authorId, points);
  }
  for (const [creatorId, points] of computeOutlawPoints(results)) add(creatorId, points);

  return scores;
}
