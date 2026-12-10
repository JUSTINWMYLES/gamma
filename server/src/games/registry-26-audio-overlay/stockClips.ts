/**
 * server/src/games/registry-26-audio-overlay/stockClips.ts
 *
 * Built-in "stock clips": short, silent, looping cartoon scenes drawn in code
 * on the client (`client/app/src/games/shared/stockClips/`). They make Audio
 * Overlay playable with no GIF service at all (local dev, a fresh clone, any
 * install without `KLIPY_API_KEY`), and they are the fallback whenever a GIF
 * search comes back empty or fails.
 *
 * A stock clip travels through the game exactly like a GIF: its id
 * (`stock:<slug>`) is used where a GIF URL would be, and the client renders it
 * with `<StockClip>` instead of an `<img>`. Every scene loops on a fixed beat,
 * so restarting it from its first frame lines a dub up with the action.
 *
 * Keep the ids in step with `client/app/src/games/shared/stockClips/catalogue.ts`
 * (a parity test in `server/tests/audio-overlay.test.ts` checks them).
 */

export type StockClipCategory =
  | "evil_laughs"
  | "animals"
  | "vehicles"
  | "yells"
  | "dance"
  | "sports";

export interface StockClipInfo {
  /** `stock:<slug>` — stands in for a GIF URL everywhere in the game. */
  id: string;
  /** Short caption shown on phones and as alt text. */
  label: string;
  category: StockClipCategory;
  /** Extra words a player might search for. */
  keywords: readonly string[];
}

export const STOCK_CLIP_PREFIX = "stock:";

export const STOCK_CLIPS: readonly StockClipInfo[] = [
  // ── Evil laughs ──────────────────────────────────────────────────────────
  { id: "stock:villain-cackle", label: "Villain cackles in the storm", category: "evil_laughs", keywords: ["villain", "evil", "laugh", "cackle", "castle", "lightning", "cape", "mustache"] },
  { id: "stock:mad-scientist", label: "Mad scientist: it's alive!", category: "evil_laughs", keywords: ["scientist", "mad", "alive", "lab", "lever", "monster", "evil", "laugh"] },
  { id: "stock:evil-cat", label: "Cat knocks the glass off the table", category: "evil_laughs", keywords: ["cat", "glass", "evil", "table", "smash", "kitchen", "pet"] },
  // ── Animals ──────────────────────────────────────────────────────────────
  { id: "stock:screaming-goat", label: "Goat screams from a rock", category: "animals", keywords: ["goat", "scream", "yell", "farm", "rock", "animal"] },
  { id: "stock:cucumber-cat", label: "Cat meets a cucumber", category: "animals", keywords: ["cat", "cucumber", "jump", "scared", "pet", "animal", "kitten"] },
  { id: "stock:sneezing-panda", label: "Baby panda sneezes", category: "animals", keywords: ["panda", "sneeze", "baby", "bamboo", "bear", "animal", "achoo"] },
  // ── Vehicles ─────────────────────────────────────────────────────────────
  { id: "stock:race-car", label: "Race car zooms past", category: "vehicles", keywords: ["car", "race", "racing", "zoom", "fast", "vroom", "flag", "track"] },
  { id: "stock:clown-car", label: "Way too many clowns in one car", category: "vehicles", keywords: ["clown", "car", "circus", "tiny", "honk", "funny"] },
  { id: "stock:rocket-launch", label: "Rocket lift-off", category: "vehicles", keywords: ["rocket", "launch", "space", "liftoff", "blast", "countdown", "ship"] },
  // ── Yells & screams ──────────────────────────────────────────────────────
  { id: "stock:jump-scare", label: "Ghost jumps out of a book", category: "yells", keywords: ["ghost", "scare", "scream", "book", "boo", "spooky", "jump"] },
  { id: "stock:toe-stub", label: "Stubbed toe on the coffee table", category: "yells", keywords: ["toe", "ouch", "pain", "stub", "table", "hop", "yell"] },
  { id: "stock:spider-drop", label: "Spider drops in", category: "yells", keywords: ["spider", "scream", "scared", "bug", "panic", "yell"] },
  // ── Dance & music ────────────────────────────────────────────────────────
  { id: "stock:disco-robot", label: "Robot hits the disco", category: "dance", keywords: ["robot", "disco", "dance", "music", "party", "groove"] },
  { id: "stock:penguin-conga", label: "Penguin conga line", category: "dance", keywords: ["penguin", "conga", "dance", "ice", "party", "line"] },
  { id: "stock:dance-frog", label: "Frog drops the beat", category: "dance", keywords: ["frog", "dance", "music", "beat", "headphones", "groove", "pond"] },
  // ── Sports ───────────────────────────────────────────────────────────────
  { id: "stock:slam-dunk", label: "Slam dunk shakes the hoop", category: "sports", keywords: ["basketball", "dunk", "slam", "hoop", "jump", "sport"] },
  { id: "stock:penalty-miss", label: "Penalty sails over the bar", category: "sports", keywords: ["soccer", "football", "penalty", "miss", "goal", "kick", "fail", "sport"] },
  { id: "stock:bowling-strike", label: "Bowling strike!", category: "sports", keywords: ["bowling", "strike", "pins", "ball", "win", "sport"] },
];

const STOCK_CLIP_BY_ID: ReadonlyMap<string, StockClipInfo> = new Map(
  STOCK_CLIPS.map((clip) => [clip.id, clip]),
);

/** True for the id of a clip in the catalogue (`stock:<slug>`). */
export function isStockClipId(value: unknown): value is string {
  return typeof value === "string" && STOCK_CLIP_BY_ID.has(value);
}

export function getStockClip(id: string): StockClipInfo | undefined {
  return STOCK_CLIP_BY_ID.get(id);
}

/**
 * The starting pool for a category: its own clips first, then every other
 * clip, so a big room has enough to choose from. "any" (or an unknown
 * category) gets the whole catalogue in `rng` order.
 */
export function stockClipPool(
  category: string | null | undefined,
  rng?: () => number,
): { url: string; label: string }[] {
  const own = STOCK_CLIPS.filter((clip) => clip.category === category);
  const rest = STOCK_CLIPS.filter((clip) => clip.category !== category);
  if (rng) {
    shuffle(own, rng);
    shuffle(rest, rng);
  }
  return [...own, ...rest].map((clip) => ({ url: clip.id, label: clip.label }));
}

/** The clips of one category (or all, for "any"). */
export function stockClipsForCategory(category: string | null | undefined): StockClipInfo[] {
  const own = STOCK_CLIPS.filter((clip) => clip.category === category);
  return own.length > 0 ? own : [...STOCK_CLIPS];
}

const STOP_WORDS = new Set(["the", "off", "out", "one", "too", "way", "from", "its", "and", "with", "into"]);

function tokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 2 && !STOP_WORDS.has(word));
}

/**
 * Keyword search over the catalogue: a clip matches when a query word starts
 * one of its label words, keywords or its category. Best matches first.
 */
export function searchStockClips(query: string): { url: string; label: string }[] {
  const words = tokens(query);
  if (words.length === 0) return [];
  const scored: { clip: StockClipInfo; score: number }[] = [];
  for (const clip of STOCK_CLIPS) {
    const haystack = new Set([
      ...tokens(clip.label),
      ...clip.keywords,
      ...tokens(clip.category),
    ]);
    let score = 0;
    for (const word of words) {
      let best = 0;
      for (const candidate of haystack) {
        // "cat" finds "cats" (2 points); "cats" finds "cat" (1 point, and
        // only for words of 3+ letters), so "rocket" ranks the rocket above
        // the goat on a rock.
        if (candidate.startsWith(word)) best = 2;
        else if (best < 1 && candidate.length >= 3 && word.startsWith(candidate)) best = 1;
        if (best === 2) break;
      }
      score += best;
    }
    if (score > 0) scored.push({ clip, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map(({ clip }) => ({ url: clip.id, label: clip.label }));
}

function shuffle<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
}
