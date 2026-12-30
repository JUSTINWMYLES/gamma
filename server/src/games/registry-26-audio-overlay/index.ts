/**
 * server/src/games/registry-26-audio-overlay/index.ts
 *
 * "Audio Overlay" — A random player picks a CATEGORY, everyone picks a clip
 * (a Klipy GIF, or one of the built-in stock clips), gets assigned someone
 * else's pick, records a dub over it in secret, then the TV plays every dub
 * and everyone votes for the best.
 *
 * Game flow (one round; the host picks 1–5 rounds in the lobby):
 * ─────────────────────────────────────────
 *   0. CATEGORY_SELECTION (30s) — A player picks a category. Each round a
 *      different player chooses (everyone gets a turn before anyone repeats),
 *      and a category played earlier in the game can't be picked again
 *      ("Anything Goes" always can).
 *   1. GIF_SELECTION  (120s) — Everyone picks a clip. The pool starts with the
 *      category's search on Klipy; with no Klipy key, or when a search comes
 *      back empty or fails, it is the built-in stock clips (`stockClips.ts`).
 *   2. REDISTRIBUTION        — Server shuffles selections and assigns each
 *                              player a *different* player's clip.
 *   3. RECORDING  (timeLimitSecs, 20–90 s, per player) — One player at a time
 *      records in secret while every other phone says "Cover your ears!".
 *   4. PLAYBACK               — The TV plays each dub: "3-2-1 DUB!", then the
 *      clip restarts from its first frame together with the audio.
 *   5. VOTING  (≥30s)        — The TV replays every dub as a numbered reel;
 *      players vote by number (can't vote for themselves).
 *   6. RESULTS                — Names revealed, the round's points and the
 *      game's running totals. After the last of several rounds, the final
 *      standings and every round's winning dub (`game_final`).
 *
 * Across rounds
 * ─────────────
 * Every round deals fresh clips: a clip dubbed earlier in the game (practice
 * included) is never offered, searched up or auto-assigned again, and no
 * two players hold the same clip in one round (`clip_taken`). The 18 stock
 * clips can run out in a big room or a long game; then the pool is topped
 * up with the clips used longest ago (`recycled: true`), never more than
 * needed. Scores add up per round; `round_result` carries this round's
 * points (`scores`) and the game's totals (`totals`, `standings`).
 *
 * Clip sourcing
 * ─────────────
 * Klipy GIF Search API when `KLIPY_API_KEY` is set; the stock clips otherwise
 * and as the fallback for any empty or failed search. A stock clip's id
 * (`stock:<slug>`) is used wherever a GIF URL would be. The round never skips
 * for lack of GIFs.
 *
 * Server messages → clients:
 *   "category_selection_start" { chooserId, chooserName, categories[{…, played, playedRound?}], durationMs, serverTimestamp, round, totalRounds, practice }
 *   "category_chosen"          { category, chooserName }
 *   "gif_selection_start"      { gifs, category, searchTerm, durationMs, serverTimestamp, totalSelectors, selectorIds, searchMode, round, totalRounds, practice, recycled, taken }
 *   "gif_selection_update"     { submitted, total, taken }                 (taken: clips someone holds this round)
 *   "gif_selection_confirmed"  { gifUrl }                                  (to the picker)
 *   "gif_selection_rejected"   { reason }                                  (to the picker)
 *   "gif_search_results"       { gifs, query, error?, fallback? }          (to the searcher)
 *   "gif_assigned"             { gifUrl, gifLabel, originalPicker, maxClipDurationMs, mode }
 *   "recording_prepare"        { playerId, playerName, durationMs, serverTimestamp, turnNumber, turnCount, upNext }
 *   "recording_turn"           { playerId, playerName, durationMs, serverTimestamp, maxClipDurationMs, mode, turnNumber, turnCount, upNext }
 *   "recording_submitted"      { playerId }
 *   "recording_rejected"       { reason }                                  (to the recorder)
 *   "playback_entry"           { playerId, entryNumber, entryCount, gifUrl, gifLabel, audioBase64?, audioClipPath?, audioMimeType?, audioDurationMs, introDurationMs, postDurationMs }
 *   "playback_done"            {}
 *   "dub_audio"                { entryNumber, audioBase64?, audioClipPath?, audioMimeType? }
 *                              (TV only, on a round-state sync: the audio of every dub
 *                              played so far, for a TV that (re)joined after hearing it)
 *   "voting_start"             { durationMs, entries[{playerId, entryNumber, gifUrl, gifLabel, audioDurationMs}], serverTimestamp, totalVoters, voterIds, reelStartDelayMs, reelGapMs }
 *   "vote_confirmed"           { targetId, entryNumber? }                  (to the voter)
 *   "vote_rejected"            { reason }                                  (to the voter)
 *   "vote_count_update"        { votesIn, totalVoters }
 *   "round_result"             { winner, scores, entries, category, round, totalRounds, practice, finalRound, totals, standings[{playerId, playerName, roundPoints, total, rank}] }
 *   "game_final"               { totalRounds, standings[{playerId, playerName, total, roundsWon, rank}], champions, history[RoundHistoryEntry], durationMs, serverTimestamp }
 *                              (after the last round, only when the game had 2+ rounds)
 *   "round_skipped"            { reason }
 *
 * Client messages ← players:
 *   { action: "select_category", category }
 *   { action: "select_gif", gifUrl }            (label is taken from the server's own search results)
 *   { action: "search_gifs", query }
 *   { action: "submit_recording", audioBase64, durationSecs, mimeType? }
 *   { action: "vote", entryNumber } or { action: "vote", targetId }
 *
 * Dubs are anonymous until results: playback and voting carry an entry
 * number ("Dub #3", a seeded shuffle, not recording order) and no name.
 *
 * Drops (RES-02): a player who drops out (reconnect grace over) after
 * recording keeps their dub — it is played, voted on and scored like
 * everyone else's, votes for it stand, and `scoreRound` credits it with
 * `awardPoints`. A vote they cast stands too; they leave the voter roster,
 * so the vote ends once everyone still here has voted. A clip pick or an
 * assignment they never recorded goes with them.
 * Re-sent (sync) timed payloads add `elapsedMs`, measured on the server's
 * clock; clients count down from `Date.now() + durationMs - elapsedMs`.
 */

import { Client } from "@colyseus/core";
import { BaseGame, type RoundStateSyncOptions } from "../BaseGame";
import { seededRng, stringSeed } from "../../utils/rng";
import { topTied } from "../../utils/ranking";
import {
  buildAudioOverlayClipProxyPath,
  deleteAudioOverlayClips,
  isAudioOverlayObjectStoreEnabled,
  storeAudioOverlayClip,
} from "../../utils/audioOverlayObjectStore";
import {
  DEFAULT_AUDIO_MIME_TYPE,
  DEFAULT_GIF_LABEL,
  isSafeGifUrl,
  remapSessionId,
  resolveRecordingMimeType,
  sanitizeGifLabel,
} from "./audioOverlayLogic";
import {
  STOCK_CLIPS,
  getStockClip,
  isStockClipId,
  searchStockClips,
  stockClipPool,
  stockClipsForCategory,
} from "./stockClips";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Time for the chosen player to pick a category (ms). */
const CATEGORY_SELECTION_DURATION_MS = 45_000;
/** Reveal animation delay after category chosen (ms). */
const CATEGORY_REVEAL_DELAY_MS = 3_000;
/** Time for all players to browse and select a GIF (ms). */
const GIF_SELECTION_DURATION_MS = 120_000;
/** M12: attempts + backoff for the initial GIF search (Klipy only). */
const GIF_INITIAL_SEARCH_RETRIES = 3;
const GIF_INITIAL_SEARCH_RETRY_DELAY_MS = 1_000;
/**
 * Recording turn per player (ms) when the host left the time limit alone.
 * The lobby's "Time limit" sets it, clamped to [MIN, MAX]: a take is at most
 * 10 s, so 55 s leaves room for a few retries without a 12-player room
 * waiting too long.
 */
const DEFAULT_RECORDING_TURN_SECS = 55;
const MIN_RECORDING_TURN_SECS = 20;
const MAX_RECORDING_TURN_SECS = 120;
/** Warning before a player's recording turn starts: the mic warms up and
 *  everyone else is told to cover their ears (ms). */
const RECORDING_PREPARE_MS = 5_000;
/** Small breather between recording turns (ms). */
const RECORDING_TURN_BREAK_MS = 2_500;
/** Max length of a single submitted audio clip (ms). */
const MAX_RECORDING_CLIP_MS = 10_000;
/**
 * Before each dub: the TV shows "Dub #n", then counts "3 · 2 · 1" and the clip
 * restarts with the audio on "DUB!" (ms).
 */
const PLAYBACK_INTRO_MS = 4_500;
/** Pause after each playback entry finishes (ms). */
const PLAYBACK_POST_ENTRY_MS = 3_500;
/** Minimum / maximum voting time (ms). The vote lasts the replay reel + 15 s. */
const MIN_VOTING_DURATION_MS = 35_000;
const MAX_VOTING_DURATION_MS = 180_000;
/** Replay reel during the vote: lead-in and gap between dubs (ms). */
const VOTING_REEL_START_DELAY_MS = 1_500;
const VOTING_REEL_GAP_MS = 1_500;
const VOTING_AFTER_REEL_MS = 15_000;
/** Results display (ms) — long enough for the TV to replay the winning dub. */
const RESULTS_DISPLAY_MS = 12_000;
/** Final standings after the last of several rounds (ms). */
const FINAL_RESULTS_DISPLAY_MS = 10_000;
/**
 * Most rounds in one game. Each round is a full show (pick, dub, playback,
 * vote: about 5–8 minutes), and 5 rounds use 5 of the 6 themed categories.
 */
const MAX_ROUNDS = 5;
/** Spare clips beyond one per picker when the stock pool has to be topped up. */
const STOCK_POOL_SPARE = 2;

/** G26-3: min spacing between one player's GIF API searches (ms). Requests
 *  arriving sooner are coalesced — only the latest query runs. */
const GIF_SEARCH_MIN_INTERVAL_MS = 1_000;
/** G26-3: hard cap on GIF API searches per player per round. */
const GIF_SEARCH_MAX_PER_PLAYER = 30;
/** G26-3: per-round cache of query → results (oldest evicted first). */
const GIF_SEARCH_CACHE_MAX_ENTRIES = 64;
/** Max accepted search query length (chars). */
const GIF_SEARCH_MAX_QUERY_LENGTH = 80;
/** Max accepted base64 recording payload (chars, ~2 MB of audio). */
const MAX_RECORDING_BASE64_CHARS = 2_800_000;

/** Points for each vote received. */
const POINTS_PER_VOTE = 50;
/** Bonus for the most-voted player. */
const WINNER_BONUS = 100;
/** Participation points for submitting a recording. */
const PARTICIPATION_POINTS = 25;

// ── Category & GIF Pool ──────────────────────────────────────────────────────

export interface GifEntry {
  url: string;
  label: string;
}

/** Available GIF categories. */
export type GifCategory =
  | "evil_laughs"
  | "animals"
  | "vehicles"
  | "yells"
  | "dance"
  | "sports"
  | "any";

/** Display info for each category. `icon` is an icon name from the
 *  client's `lib/icons.ts` (the client falls back when it doesn't have it). */
export interface CategoryInfo {
  id: GifCategory;
  name: string;
  icon: string;
  description: string;
}

/** A category as offered to the chooser: played earlier in the game or not. */
interface CategoryChoice extends CategoryInfo {
  played: boolean;
  /** The round it was played in (0 = the practice round). */
  playedRound?: number;
}

type AudioOverlayMode = "randomized" | "record_own";

const CATEGORIES: CategoryInfo[] = [
  { id: "evil_laughs", name: "Evil Laughs", icon: "villain", description: "Villains, evil schemes, and maniacal laughter" },
  { id: "animals", name: "Animals", icon: "paw", description: "Cats, goats, pandas, and wild creatures" },
  { id: "vehicles", name: "Vehicles", icon: "car", description: "Cars, rockets, and things that go vroom" },
  { id: "yells", name: "Yells & Screams", icon: "megaphone", description: "Shouting, screaming, and dramatic reactions" },
  { id: "dance", name: "Dance & Music", icon: "music", description: "Dancing, grooving, and musical moments" },
  { id: "sports", name: "Sports", icon: "trophy", description: "Athletic feats, celebrations, and epic fails" },
  { id: "any", name: "Anything Goes", icon: "dice", description: "A wild mix from every category" },
];

/** Search terms mapped to each category for the Klipy GIF API. */
const CATEGORY_SEARCH_TERMS: Record<GifCategory, string> = {
  evil_laughs: "evil laugh villain",
  animals: "funny animals",
  vehicles: "cars trucks vehicles",
  yells: "yelling screaming reaction",
  dance: "dancing funny moves",
  sports: "sports highlights epic",
  any: "funny reactions",
};

/** Klipy API base URL (v1 — key is a path segment). */
const KLIPY_API_BASE = "https://api.klipy.com/api/v1";

/** How many GIFs to request per page (Klipy accepts 8-50, default 24). */
const KLIPY_PER_PAGE = 30;

/** Timeout for Klipy API requests (ms). */
const KLIPY_FETCH_TIMEOUT_MS = 5_000;

/**
 * Klipy v1 response shape (from https://docs.klipy.com/gifs-api/gifs-search-api).
 *
 *   { "result": true, "data": { "data": [ ... ] } }
 *
 * Each item in data.data[] has:
 *   id, slug, title, file.{sm|md|hd}.{gif|webp|jpg|mp4|webm}.url
 */
interface KlipyGifItem {
  id?: number;
  slug?: string;
  title?: string;
  file?: {
    sm?: { gif?: { url?: string }; webp?: { url?: string } };
    md?: { gif?: { url?: string }; webp?: { url?: string } };
    hd?: { gif?: { url?: string }; webp?: { url?: string } };
  };
}

interface KlipySearchResponse {
  result?: boolean;
  errors?: { message?: string[] };
  data?: {
    data?: KlipyGifItem[];
  };
}

/** Outcome of a GIF search: `ok: false` means the API call itself failed. */
export interface GifSearchResult {
  ok: boolean;
  gifs: GifEntry[];
  /** No GIF service is configured at all (no key): don't retry, use stock clips. */
  unavailable?: boolean;
}

/** Warn once per process, not on every search, when there's no Klipy key. */
let warnedNoKlipyKey = false;

/** True when the server can search real GIFs (Klipy). */
export function isKlipyConfigured(): boolean {
  return typeof process.env.KLIPY_API_KEY === "string" && process.env.KLIPY_API_KEY.length > 0;
}

/**
 * Search the Klipy API. Never throws: any failure (no key, HTTP error, bad
 * JSON, timeout) resolves to `{ ok: false, gifs: [] }`. Titles and URLs are
 * sanitised here so nothing untrusted from the API reaches clients (G26-3).
 */
export async function searchKlipyGifs(query: string): Promise<GifSearchResult> {
  const apiKey = process.env.KLIPY_API_KEY;
  if (!apiKey) {
    if (!warnedNoKlipyKey) {
      warnedNoKlipyKey = true;
      console.info("[AudioOverlay] KLIPY_API_KEY is not set — using the built-in stock clips");
    }
    return { ok: false, gifs: [], unavailable: true };
  }

  try {
    // Klipy v1: key goes in the URL path, customer_id is required
    const url =
      `${KLIPY_API_BASE}/${encodeURIComponent(apiKey)}/gifs/search` +
      `?q=${encodeURIComponent(query)}` +
      `&per_page=${KLIPY_PER_PAGE}` +
      `&customer_id=gamma-game`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), KLIPY_FETCH_TIMEOUT_MS);

    let text: string;
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok || res.status === 204) {
        console.warn(`[AudioOverlay] Klipy API returned ${res.status} for query "${query}"`);
        return { ok: false, gifs: [] };
      }
      // GX-10: read the body while the abort timer is still armed.
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }

    if (!text || text.trim().length === 0) {
      console.warn(`[AudioOverlay] Klipy API returned empty body for query "${query}"`);
      return { ok: false, gifs: [] };
    }

    const json = JSON.parse(text) as KlipySearchResponse;

    // { result: false, errors: ... } = auth/request failure
    if (json.result === false) {
      const msg = json.errors?.message?.[0] ?? "unknown error";
      console.warn(`[AudioOverlay] Klipy API error for query "${query}": ${msg}`);
      return { ok: false, gifs: [] };
    }

    const items = json.data?.data;
    if (!items || !Array.isArray(items)) {
      console.warn(`[AudioOverlay] Klipy API returned no data.data[] for query "${query}"`);
      return { ok: false, gifs: [] };
    }

    const gifs: GifEntry[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      // Prefer small GIF for fast loading; fall back to medium, then webp variants
      const gifUrl =
        item?.file?.sm?.gif?.url ??
        item?.file?.sm?.webp?.url ??
        item?.file?.md?.gif?.url ??
        item?.file?.md?.webp?.url;
      if (!isSafeGifUrl(gifUrl) || seen.has(gifUrl)) continue;
      seen.add(gifUrl);
      gifs.push({ url: gifUrl, label: sanitizeGifLabel(item.title) });
    }

    return { ok: true, gifs };
  } catch (err) {
    console.warn(`[AudioOverlay] Klipy API fetch failed for query "${query}":`, err);
    return { ok: false, gifs: [] };
  }
}

// ── Per-session tracking ──────────────────────────────────────────────────────

interface GifSelection {
  playerId: string;
  playerName: string;
  gifUrl: string;
  gifLabel: string;
}

interface GifAssignment {
  playerId: string;
  playerName: string;
  /** The GIF this player must dub (picked by someone else). */
  gifUrl: string;
  gifLabel: string;
  /** Name of the player who originally picked this GIF. */
  originalPicker: string;
  /** Recorded audio as base64 (filled during recording phase). */
  audioBase64: string;
  /** Object-store clip id when the recording was offloaded. */
  audioClipId: string | null;
  /** Client-reported audio duration in seconds, clamped server-side. */
  audioDurationSecs: number;
  /**
   * G26-1: true once a recording was accepted. Survives the post-playback
   * release of `audioBase64`, so voting and scoring still see the entry.
   */
  hasAudio?: boolean;
  /** G26-4: container of the recorded clip (allowlisted), for playback. */
  audioMimeType?: string;
  /** "Dub #n": numbered in playback order so phones and TV vote by number. */
  entryNumber?: number;
}

/** Where the round currently is — gates which inputs are accepted. */
type SessionStage =
  | "category"
  | "gif_selection"
  | "recording"
  | "playback"
  | "voting"
  | "results";

interface RoundResults {
  winner: string | null;
  /** This round's points (what `scoreRound` banks). */
  scores: Record<string, number>;
  category: string;
  entries: {
    playerId: string;
    playerName: string;
    entryNumber: number;
    gifUrl: string;
    gifLabel: string;
    voteCount: number;
  }[];
}

/** One row of the running standings. */
interface StandingRow {
  playerId: string;
  playerName: string;
  /** Points this round (0 in the practice round's standings). */
  roundPoints: number;
  /** This game's total after this round. */
  total: number;
  /** 1-based; tied totals share a rank. */
  rank: number;
}

/** `round_result`: the round's results plus where the game stands. */
interface RoundResultPayload extends RoundResults {
  /** Display round (0 = the practice round). */
  round: number;
  totalRounds: number;
  practice: boolean;
  /** The last scored round of the game. */
  finalRound: boolean;
  /** playerId → this game's total after this round. */
  totals: Record<string, number>;
  standings: StandingRow[];
}

/** One scored round, as the final results tell it. */
interface RoundHistoryEntry {
  round: number;
  category: { id: string; name: string; icon: string };
  /** Everyone tied on the most votes (empty when nobody voted). */
  winnerIds: string[];
  winnerNames: string[];
  /** The winning dub's clip (the first tied winner's). */
  gifUrl: string | null;
  gifLabel: string | null;
  entryNumber: number | null;
  votes: number;
}

/** G26-3: per-player GIF search throttle state. */
interface GifSearchState {
  inFlight: boolean;
  lastStartedAt: number;
  pending: string | null;
  timer: ReturnType<typeof setTimeout> | null;
  count: number;
}

/** Phone variant of `playback_entry` (no audio bytes). */
interface PlaybackPlayerPayload {
  /** Lets the dubber's own phone say "this one's yours"; no name until results. */
  playerId: string;
  entryNumber: number;
  entryCount: number;
  gifUrl: string;
  gifLabel: string;
  audioDurationMs: number;
  introDurationMs: number;
  postDurationMs: number;
}

/** Display variant of `playback_entry` (carries the audio). */
interface PlaybackViewPayload extends PlaybackPlayerPayload {
  audioBase64?: string;
  audioClipPath?: string;
  audioMimeType?: string;
}

/** `dub_audio`: one played dub's audio, for a TV that missed it. */
interface DubAudioPayload {
  entryNumber: number;
  audioBase64?: string;
  audioClipPath?: string;
  audioMimeType?: string;
}

/** Cached one-shot round broadcast replayed by `sendRoundStateSync`. */
interface RoundSyncSnapshot {
  type: string;
  /** Payload phones received. */
  payload: unknown;
  /** Payload displays received when it differs (playback audio). */
  viewPayload?: unknown;
  /** When it was sent (ms) — lets a late display trim the playback intro. */
  sentAt: number;
}

interface RecordingWaitState {
  playerId: string;
  turnToken: number;
  resolve: (() => void) | null;
}

interface SessionData {
  /** The player chosen to pick the category. */
  categoryChooserId: string;
  /** The chosen GIF category for this round. */
  chosenCategory: GifCategory | null;
  /** Resolve function to unblock category selection wait. */
  categoryResolve: (() => void) | null;
  /** Current stage of the round (input gating). */
  stage: SessionStage;
  /**
   * Every GIF the server has shown to players (initial search + player
   * searches): URL → sanitised label. Selections must come from here and
   * always use the server's label, never the client's (G26-3).
   */
  allowedGifs: Map<string, string>;
  /** G26-3: normalised query → results, for repeated searches. */
  gifSearchCache: Map<string, GifEntry[]>;
  /** Results broadcast at the end of the round; `scoreRound` applies these. */
  finalResults: RoundResultPayload | null;
  /** Which GIF each player selected in phase 1. */
  selections: Map<string, GifSelection>;
  /** Shuffled assignments for recording. */
  assignments: Map<string, GifAssignment>;
  /** Votes: voterId → targetId. */
  votes: Map<string, string>;
  /** Ordered list of player IDs for sequential recording. */
  recordingOrder: string[];
  /** Index of the player currently recording. */
  currentRecorderIndex: number;
  /** Guarded state for the current recording wait. */
  recordingWait: RecordingWaitState | null;
  /** Monotonic token for recording waits so stale async work cannot resolve a newer turn. */
  nextRecordingTurnToken: number;
  /** Snapshot of who can vote during the current voting phase. */
  votingEligibleVoterIds: Set<string>;
  /** Session-scoped RNG for all random choices. */
  rng: () => number;
  /** Where clips come from this round: Klipy GIFs, or stock clips only. */
  searchMode?: "klipy" | "stock";
  /** How many players pick a clip this round (sizes the stock pool). */
  selectorCount?: number;
  /** How many dubs were numbered for playback ("Dub #n of N"). */
  entryCount?: number;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class AudioOverlayGame extends BaseGame {
  // Only the TV plays the dubs: without one nobody hears anything.
  static override requiresTV = true;
  static override supportsBracket = false;
  static override defaultRoundCount = 1;
  static override minRounds = 1;
  static override maxRounds = MAX_ROUNDS;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  // The lobby's "Time limit" is the recording turn per player.
  static override defaultTimeLimitSecs = DEFAULT_RECORDING_TURN_SECS;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = true;
  // Mirror GameMeta bounds (2/12) so S17 lobby gating enforces them.
  static override minPlayers = 2;
  static override maxPlayers = 12;

  private session: SessionData | null = null;
  private readonly storedClipIds = new Set<string>();

  /**
   * M21 (theme #1): most recent one-shot round broadcast so a client that
   * refreshed mid-round — or a display that joined late (GX-02) — can be
   * re-sent it via `sendRoundStateSync` instead of sitting on a blank screen.
   */
  private roundSync: RoundSyncSnapshot | null = null;
  /** G26-3: per-player GIF search throttle / coalescing state (this round). */
  private readonly gifSearchStates = new Map<string, GifSearchState>();
  /**
   * oldId → newId for players who refreshed this round. Phones that didn't
   * refresh still hold the old id in their cached ballot, so votes for it
   * are resolved through here (as Lowball and Wanted Ad do).
   */
  private idAliases = new Map<string, string>();
  // ── Across the rounds of one game (onLoad resets them) ──────────────────
  /** Clips dubbed earlier in this game, practice included: url → the order
   *  of the round that used it (1, 2, …), so the oldest recycle first. */
  private usedClips = new Map<string, number>();
  /** Categories played earlier in this game → their display round (0 = practice). */
  private playedCategories = new Map<GifCategory, number>();
  /** Who has chosen a category; everyone gets a turn before anyone repeats. */
  private pastChoosers: string[] = [];
  /** This game's points per player (scored rounds only). */
  private gameTotals = new Map<string, number>();
  /** Every scored round's winner, for the final results. */
  private roundHistory: RoundHistoryEntry[] = [];
  /** Rounds started in this game, practice included. */
  private roundsStarted = 0;

  /** GIF search backend (a field so tests can stub the network). */
  private gifSearch: (query: string) => Promise<GifSearchResult> = searchKlipyGifs;
  /** Whether a GIF service is configured (a field so tests can flip it). */
  private gifServiceConfigured: () => boolean = isKlipyConfigured;
  // S16: wait-loop poll intervals + fallback timeouts are not self-guarded against
  // teardown. Once `session` is nulled the interval conditions stay falsy (never
  // resolve) but keep firing every 200-300ms against `_recordingEligiblePlayers()`
  // / `_currentVotingEligibleVoterIds()` → a real busy-loop leak. Register them so
  // teardown clears them.
  private _extraIntervals: ReturnType<typeof setInterval>[] = [];
  private _extraTimeouts: ReturnType<typeof setTimeout>[] = [];

  private currentMode(): AudioOverlayMode {
    return this.room.state.gameConfig.gameMode === "record_own" ? "record_own" : "randomized";
  }

  /** One player's recording turn: the lobby time limit, clamped (ms). */
  private recordingTurnMs(): number {
    const raw = Number(this.room.state.gameConfig.timeLimitSecs);
    const secs = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_RECORDING_TURN_SECS;
    return this.scaleTimerMs(
      Math.round(Math.min(MAX_RECORDING_TURN_SECS, Math.max(MIN_RECORDING_TURN_SECS, secs)) * 1000),
    );
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** GX-06: never touches `score` — the room keeps playlist totals. */
  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
    this.usedClips.clear();
    this.playedCategories.clear();
    this.pastChoosers = [];
    this.gameTotals.clear();
    this.roundHistory = [];
    this.roundsStarted = 0;
  }

  /** The rounds this game plays (the room clamps it too; capped here for safety). */
  private totalRounds(): number {
    const raw = Math.round(Number(this.room.state.gameConfig.roundCount));
    return Number.isFinite(raw) ? Math.min(MAX_ROUNDS, Math.max(1, raw)) : 1;
  }

  /**
   * One round is a whole show: category → pick → record → playback → vote →
   * results. The host picks how many rounds (1–5); each deals fresh clips
   * and a new category, and the scores add up.
   */
  protected override async runRound(round: number): Promise<void> {
    // GX-03 / GX-05: forget the previous (e.g. practice) round synchronously,
    // before the first await, so a sync request can't replay it and a skipped
    // round can't re-score the old session.
    this._resetRoundState();

    this.roundsStarted += 1;
    const roundOrder = this.roundsStarted;
    const practice = this.isPracticeRoundNow();
    const roundInfo = {
      round: practice ? 0 : round,
      totalRounds: this.totalRounds(),
      practice,
    };

    const players = this._recordingEligiblePlayers();
    const mode = this.currentMode();
    if (players.length < 2) {
      this._skipRound("Need at least 2 microphone-ready players");
      return;
    }

    const rng = this._createSessionRng(round);

    // A different player chooses each round (everyone before anyone repeats).
    const chooser = this._pickChooser(players, rng);

    this.session = {
      categoryChooserId: chooser.id,
      chosenCategory: null,
      categoryResolve: null,
      stage: "category",
      allowedGifs: new Map(),
      gifSearchCache: new Map(),
      finalResults: null,
      selections: new Map(),
      assignments: new Map(),
      votes: new Map(),
      recordingOrder: [],
      currentRecorderIndex: -1,
      recordingWait: null,
      nextRecordingTurnToken: 0,
      votingEligibleVoterIds: new Set(),
      rng,
      searchMode: this.gifServiceConfigured() ? "klipy" : "stock",
      selectorCount: players.length,
    };
    const session = this.session;
    const isLive = () => this.session === session && !this.isCancelled();

    // ── Phase 0: Category Selection ─────────────────────────────────────
    // M21: cache every one-shot phase broadcast so a mid-phase refresh gets a
    // re-send instead of sitting on "waiting".
    const categoryDurationMs = this.scaleTimerMs(CATEGORY_SELECTION_DURATION_MS);
    this._broadcastPhase("category_selection_start", {
      chooserId: chooser.id,
      chooserName: chooser.name,
      categories: this._categoryChoices(),
      durationMs: categoryDurationMs,
      serverTimestamp: Date.now(),
      ...roundInfo,
    });

    await this._waitForCategoryOrTimeout(categoryDurationMs);
    if (!isLive()) return; // Room disposed during wait

    // Auto-pick if the chooser didn't: a themed category not played yet
    // this game ("Anything Goes" once they're all used).
    if (!session.chosenCategory) {
      const pickable = CATEGORIES.filter((c) => c.id !== "any" && !this.playedCategories.has(c.id));
      session.chosenCategory = pickable.length > 0
        ? pickable[this._randomIndex(pickable.length, session.rng)].id
        : "any";
    }
    if (session.chosenCategory !== "any") {
      this.playedCategories.set(session.chosenCategory, roundInfo.round);
    }

    const chosenCategoryInfo = CATEGORIES.find(
      (c) => c.id === session.chosenCategory,
    ) ?? CATEGORIES[0];

    this._broadcastPhase("category_chosen", {
      category: chosenCategoryInfo,
      chooserName: chooser.name,
    });

    // Brief reveal delay
    await this.delay(CATEGORY_REVEAL_DELAY_MS);
    if (!isLive()) return; // Room disposed during delay

    // ── Phase 1: GIF Selection ──────────────────────────────────────────
    // Auto-search with the category's search term to give players initial
    // results. M12: retry a transient Klipy failure. With no GIF service (no
    // key) or nothing found, the pool is the built-in stock clips, so the
    // round always has something to dub. Clips dubbed in an earlier round
    // of this game are left out.
    const searchTerm = CATEGORY_SEARCH_TERMS[session.chosenCategory] ?? CATEGORY_SEARCH_TERMS["any"];
    let initialGifs: GifEntry[] = [];
    let recycled = false;
    for (let attempt = 0; attempt < GIF_INITIAL_SEARCH_RETRIES && initialGifs.length === 0; attempt++) {
      const result = await this._safeGifSearch(searchTerm);
      if (!isLive()) return; // Room disposed during API call
      initialGifs = this._registerAllowedGifs(session, this._freshOnly(result.gifs));
      if (result.ok) this._cacheGifSearch(session, searchTerm, initialGifs);
      // No service at all, or the service answered "nothing": don't retry.
      if (result.unavailable || result.ok) break;
      if (initialGifs.length === 0 && attempt < GIF_INITIAL_SEARCH_RETRIES - 1) {
        await this.delay(GIF_INITIAL_SEARCH_RETRY_DELAY_MS);
        if (!isLive()) return;
      }
    }
    const initialIsStock = initialGifs.length === 0;
    if (initialIsStock) {
      const stock = this._stockPool(session.chosenCategory, players.length, session.rng);
      initialGifs = this._registerAllowedGifs(session, stock.gifs);
      recycled = stock.recycled;
    }

    // Reset ready flags for selection tracking
    for (const p of players) {
      p.isReady = false;
    }

    session.stage = "gif_selection";
    const gifSelectionDurationMs = this.scaleTimerMs(GIF_SELECTION_DURATION_MS);
    this._broadcastPhase("gif_selection_start", {
      gifs: initialGifs,
      category: chosenCategoryInfo,
      // Pre-fills the phone's search box — only meaningful for Klipy.
      searchTerm: session.searchMode === "klipy" ? searchTerm : "",
      durationMs: gifSelectionDurationMs,
      serverTimestamp: Date.now(),
      totalSelectors: players.length,
      selectorIds: players.map((p) => p.id),
      searchMode: session.searchMode,
      ...roundInfo,
      // Some clips from earlier rounds are back: the stock clips ran out.
      recycled,
      taken: [],
    });

    await this._waitForAllSelectionsOrTimeout(gifSelectionDurationMs);
    if (!isLive()) return; // Room disposed during wait

    // G26-3: searching / picking is over — stop answering (and paying for)
    // GIF searches for the rest of the round.
    session.stage = "recording";
    this._clearGifSearchStates();

    // Auto-assign a clip to anyone who didn't pick: one of the category's
    // stock clips, or one of the top results of the category's GIF search,
    // never one somebody already holds or one dubbed earlier in the game.
    const freshInPool = new Set(initialGifs.map((gif) => gif.url));
    const preferred = initialIsStock
      ? stockClipsForCategory(session.chosenCategory)
        .map((clip) => clip.id)
        .filter((id) => freshInPool.has(id) && !this.usedClips.has(id))
      : initialGifs.slice(0, 8).map((gif) => gif.url);

    for (const p of players) {
      if (!session.selections.has(p.id) && this.isPlayerActive(p)) {
        const url = this._autoPickClip(session, preferred, initialGifs.map((gif) => gif.url));
        session.selections.set(p.id, {
          playerId: p.id,
          playerName: p.name,
          gifUrl: url,
          gifLabel: session.allowedGifs.get(url) ?? DEFAULT_GIF_LABEL,
        });
      }
    }
    // Perf: picking is closed (select_gif and searches are refused outside
    // gif_selection), so the allowlist (up to thousands of URL → label
    // entries) and the search cache are dead weight for the rest of the
    // round — and, after the last round, through game_over.
    session.allowedGifs.clear();
    session.gifSearchCache.clear();

    // These clips are now spent for the rest of the game.
    for (const selection of session.selections.values()) {
      this.usedClips.set(selection.gifUrl, roundOrder);
    }

    // ── Phase 2: Redistribution ─────────────────────────────────────────
    this._redistributeGifs();
    if (!isLive()) return;

    // ── Phase 3: Sequential Recording ───────────────────────────────────
    // Re-read the order each turn: a reconnect re-keys it in place (GX-08).
    const recordingTurnMs = this.recordingTurnMs();
    for (let i = 0; i < session.recordingOrder.length; i++) {
      if (!isLive()) return; // Room disposed between recordings
      session.currentRecorderIndex = i;
      const playerId = session.recordingOrder[i];
      const assignment = session.assignments.get(playerId);
      if (!assignment) continue;
      // A permanently-dropped recorder is gone for good — skip their turn
      // instead of stalling the whole session (onPlayerDropped also resolves
      // the wait if the drop happens DURING their turn).
      if (!this.isPlayerActive(this.room.state.players.get(playerId))) continue;

      this.send(playerId, "gif_assigned", this._gifAssignedPayload(assignment, mode));

      const turnInfo = this._turnInfo(i);
      this._broadcastPhase("recording_prepare", {
        playerId: assignment.playerId,
        playerName: assignment.playerName,
        durationMs: RECORDING_PREPARE_MS,
        serverTimestamp: Date.now(),
        ...turnInfo,
      });

      await this.delay(RECORDING_PREPARE_MS);
      if (!isLive()) return;

      this._broadcastPhase("recording_turn", {
        playerId: assignment.playerId,
        playerName: assignment.playerName,
        durationMs: recordingTurnMs,
        serverTimestamp: Date.now(),
        maxClipDurationMs: MAX_RECORDING_CLIP_MS,
        mode,
        ...turnInfo,
      });

      // Wait for recording submission or timeout. Read the id from the
      // assignment: a reconnect during the prepare window re-keys it.
      await this._waitForRecordingOrTimeout(assignment.playerId, recordingTurnMs);
      if (!isLive()) return;

      await this.delay(RECORDING_TURN_BREAK_MS);
    }

    if (!isLive()) return; // Room disposed during recordings

    // ── Phase 4: TV Playback ────────────────────────────────────────────
    session.stage = "playback";
    const assignments = this._numberEntries();

    for (const entry of assignments) {
      if (!isLive()) return;
      const audioDurationMs = this._entryAudioDurationMs(entry);

      // 1.5: only the TV plays the audio, but every phone shows the GIF
      // thumbnail. Sending the full base64 clip (up to ~2.8 MB per entry) to
      // all 17 clients wasted ~760 MB of WebSocket traffic per round. Send
      // the audio-bearing payload to view screens and a lightweight payload
      // (no audio bytes) to the phones.
      const { viewScreen, player } = this._buildPlaybackEntryPayloads(entry, audioDurationMs);
      this._setRoundSync("playback_entry", player, viewScreen);
      this.sendToViewScreens("playback_entry", viewScreen);
      this.sendToPlayerClients("playback_entry", player);
      await this.delay(audioDurationMs + viewScreen.introDurationMs + viewScreen.postDurationMs);
    }
    if (!isLive()) return;
    this._broadcastPhase("playback_done", {});

    // The TV keeps its own copy of each dub for the replay reel and the
    // winner's encore. The in-memory audio stays until the results are over
    // so a TV that (re)joins meanwhile can be sent it (`dub_audio`); M28
    // releases it after the results.

    // ── Phase 5: Voting ─────────────────────────────────────────────────
    // A dub whose author dropped out stays (RES-02); re-read what's left.
    const votable = this._playableAssignments().sort(
      (a, b) => (a.entryNumber ?? 0) - (b.entryNumber ?? 0),
    );
    const eligibleVoters = this._eligibleVotersForEntries(votable);
    session.votingEligibleVoterIds = new Set(
      eligibleVoters.map((player) => player.id),
    );

    if (votable.length >= 2 && eligibleVoters.length > 0) {
      session.stage = "voting";
      const votingDurationMs = this._votingDurationMs(votable);
      this._broadcastPhase("voting_start", {
        durationMs: votingDurationMs,
        serverTimestamp: Date.now(),
        totalVoters: eligibleVoters.length,
        // G26-2: phones not in this list show a spectator view instead of
        // vote buttons that would be rejected.
        voterIds: eligibleVoters.map((player) => player.id),
        // The TV replays the dubs back to back, in entry order, starting
        // `reelStartDelayMs` after the vote opens; phones follow along.
        reelStartDelayMs: VOTING_REEL_START_DELAY_MS,
        reelGapMs: VOTING_REEL_GAP_MS,
        // Anonymous until results: a number, not the dubber's name.
        entries: votable.map((a) => ({
          playerId: a.playerId,
          entryNumber: a.entryNumber ?? 0,
          gifUrl: a.gifUrl,
          gifLabel: a.gifLabel,
          audioDurationMs: this._entryAudioDurationMs(a),
        })),
      });

      await this._waitForAllVotesOrTimeout(votingDurationMs);
    }

    if (!isLive()) return;
    session.stage = "results";
    session.votingEligibleVoterIds.clear();

    // ── Phase 6: Results ────────────────────────────────────────────────
    // `scoreRound` applies exactly what is shown here.
    const results = this._roundResultPayload(this._computeResults(), chosenCategoryInfo, roundInfo);
    session.finalResults = results;
    this._broadcastPhase("round_result", results);
    await this.delay(RESULTS_DISPLAY_MS);
    // M28: the round's audio is done with (the encore has played) — drop the
    // in-memory base64 so it isn't held through the final standings and
    // game_over. Store copies are cleaned up with the next round / teardown.
    // G26-1: `hasAudio` keeps the entries scoreable.
    for (const assignment of session.assignments.values()) {
      assignment.audioBase64 = "";
    }
    if (!isLive()) return;

    // ── Final standings after the last of several rounds ────────────────
    if (results.finalRound && results.totalRounds > 1) {
      this._broadcastPhase("game_final", this._gameFinalPayload(results));
      await this.delay(FINAL_RESULTS_DISPLAY_MS);
    }
  }

  /**
   * RES-02: by the id the round knew, so a dub whose author dropped out
   * still earns its points (their parked score, or their new slot). The game
   * total follows them back through `onPlayerReturned`.
   */
  protected override scoreRound(_round: number): void {
    const results = this.session?.finalResults;
    if (!results) return;
    for (const [playerId, points] of Object.entries(results.scores)) {
      if (points > 0 && this.awardPoints(playerId, points)) {
        this.gameTotals.set(playerId, (this.gameTotals.get(playerId) ?? 0) + points);
      }
    }
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const input = data as Record<string, unknown>;

    switch (input.action) {
      case "select_category":
        this._handleCategorySelection(client, input.category);
        break;
      case "select_gif":
        this._handleGifSelection(client, input.gifUrl);
        break;
      case "search_gifs":
        this._handleGifSearch(client, input.query);
        break;
      case "submit_recording":
        void this._handleRecordingSubmission(
          client,
          input.audioBase64,
          input.durationSecs,
          input.mimeType,
        ).catch((error) => {
          console.warn("[AudioOverlay] recording submission failed:", error);
        });
        break;
      case "vote":
        this._handleVote(client, input.targetId ?? this._playerIdForEntry(input.entryNumber));
        break;
    }
  }

  override async teardown(): Promise<void> {
    super.teardown();
    this._clearGifSearchStates();
    for (const i of this._extraIntervals) clearInterval(i);
    this._extraIntervals = [];
    for (const t of this._extraTimeouts) clearTimeout(t);
    this._extraTimeouts = [];
    // Resolve any pending waits
    if (this.session?.recordingWait?.resolve) {
      this.session.recordingWait.resolve();
      this.session.recordingWait = null;
    }
    if (this.session?.categoryResolve) {
      this.session.categoryResolve();
    }
    this.session = null;
    this.roundSync = null;
    const clipIds = [...this.storedClipIds];
    this.storedClipIds.clear();
    // T14: await clip deletes instead of fire-and-forget so failures surface as
    // warnings without crashing teardown. The framework calls teardown()
    // synchronously and does not await the returned promise, but awaiting here
    // ensures the delete is bounded and logged rather than dropped. The R2
    // lifecycle rule (Layer 3) is the backstop if the process dies first.
    if (clipIds.length === 0) return;
    try {
      await deleteAudioOverlayClips(clipIds);
    } catch (error) {
      console.warn("[AudioOverlay] teardown deleteAudioOverlayClips failed:", error);
    }
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    this._migratePlayerId(oldId, newId);
  }

  /**
   * RES-02: a player who dropped out came back under a new session id. Their
   * dub, the votes they cast and received, their game total, chooser turn
   * and round wins move to the new id, so the results and standings show
   * them. They sit out the rest of the round (GammaRoom ignores their input).
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    this._migratePlayerId(previousId, newId);
  }

  private _migratePlayerId(oldId: string, newId: string): void {
    // GX-08: cached broadcasts carry chooser / recorder / voter ids and score
    // keys — re-key them so a refreshed phone's sync still recognises itself
    // (e.g. a recorder whose `recording_turn` names the old id can't record).
    if (this.roundSync) {
      this.roundSync = {
        ...this.roundSync,
        payload: remapSessionId(this.roundSync.payload, oldId, newId),
        viewPayload:
          this.roundSync.viewPayload === undefined
            ? undefined
            : remapSessionId(this.roundSync.viewPayload, oldId, newId),
      };
    }
    this.idAliases.set(oldId, newId);
    for (const [from, to] of this.idAliases) {
      if (to === oldId) this.idAliases.set(from, newId);
    }

    // Game-long records: totals, the chooser rotation and round winners.
    this._moveMapValue(this.gameTotals, oldId, newId);
    this.pastChoosers = this.pastChoosers.map((id) => (id === oldId ? newId : id));
    this.roundHistory = remapSessionId(this.roundHistory, oldId, newId);

    // Carry the search quota and spacing over (a reconnect used to grant a
    // fresh 30 searches with no throttle). The pending query and its timer
    // are dropped: an in-flight reply goes to the old id anyway.
    const searchState = this.gifSearchStates.get(oldId);
    if (searchState) {
      if (searchState.timer) clearTimeout(searchState.timer);
      this.gifSearchStates.delete(oldId);
      this.gifSearchStates.set(newId, {
        inFlight: false,
        lastStartedAt: searchState.lastStartedAt,
        pending: null,
        timer: null,
        count: searchState.count,
      });
    }

    if (!this.session) return;

    if (this.session.categoryChooserId === oldId) {
      this.session.categoryChooserId = newId;
    }

    const currentName = this.room.state.players.get(newId)?.name;

    this._moveMapValue(this.session.selections, oldId, newId, (selection) => {
      selection.playerId = newId;
      if (currentName) selection.playerName = currentName;
    });

    this._moveMapValue(this.session.assignments, oldId, newId, (assignment) => {
      assignment.playerId = newId;
      if (currentName) assignment.playerName = currentName;
    });

    if (this.session.votes.has(oldId)) {
      const targetId = this.session.votes.get(oldId) ?? "";
      this.session.votes.delete(oldId);
      this.session.votes.set(newId, targetId === oldId ? newId : targetId);
    }
    for (const [voterId, targetId] of [...this.session.votes.entries()]) {
      if (targetId === oldId) {
        this.session.votes.set(voterId, newId);
      }
    }

    this.session.recordingOrder = this.session.recordingOrder.map((playerId) =>
      playerId === oldId ? newId : playerId,
    );

    if (this.session.recordingWait?.playerId === oldId) {
      this.session.recordingWait.playerId = newId;
    }

    this._moveSetValue(this.session.votingEligibleVoterIds, oldId, newId);

    if (this.session.finalResults) {
      this.session.finalResults = remapSessionId(this.session.finalResults, oldId, newId);
    }

    const assignment = this.session.assignments.get(newId);
    if (
      this.session.stage === "recording" &&
      assignment &&
      !this._assignmentHasPlayableAudio(assignment)
    ) {
      this.send(newId, "gif_assigned", this._gifAssignedPayload(assignment, this.currentMode()));
    }
  }

  /**
   * M21 (theme #1) / GX-02: re-send the current phase as an idempotent
   * snapshot. Phones get the cached phone payload plus their own status
   * (picked GIF, submitted take, cast vote); displays get the display
   * payload (playback audio, trimmed to the remaining intro) plus shared
   * progress counters. Never early-returns for non-players: GammaRoom pushes
   * this to TVs that join mid-round.
   */
  override sendRoundStateSync(client: Client, opts?: RoundStateSyncOptions): void {
    if (this.room.state.phase !== "in_round" || !this.roundSync) return;

    const snapshot = this.roundSync;
    const session = this.session;
    const sessionId = client.sessionId;
    const isDisplay = this.isViewScreenClient(client);
    const recorderId =
      snapshot.type === "recording_prepare" || snapshot.type === "recording_turn"
        ? ((snapshot.payload as { playerId?: string }).playerId ?? null)
        : null;

    // The recorder needs their GIF before the turn screen renders.
    if (!isDisplay && session && recorderId && recorderId === sessionId) {
      const assignment = session.assignments.get(recorderId);
      if (assignment) {
        const mode = (snapshot.payload as { mode?: AudioOverlayMode }).mode ?? this.currentMode();
        client.send("gif_assigned", this._gifAssignedPayload(assignment, mode));
      }
    }

    // A TV that (re)joined after some dubs played never got their audio, and
    // it replays them in the voting reel and the encore: send it first, so it
    // is in the TV's cache before the phase snapshot. A joining TV is pushed
    // twice (the second covers a slow first load); the earlier push carries
    // only the dub on screen, so the backlog crosses the socket once.
    if (isDisplay) {
      for (const audio of this._dubAudioForDisplay(snapshot, { onlyCurrent: opts?.moreToCome === true })) {
        client.send("dub_audio", audio);
      }
    }

    client.send(
      snapshot.type,
      isDisplay ? this._displaySyncPayload(snapshot) : this._withElapsed(snapshot.payload, snapshot.sentAt),
    );

    if (!session) return;
    switch (snapshot.type) {
      case "gif_selection_start": {
        client.send("gif_selection_update", this._selectionProgress(session));
        const selection = isDisplay ? undefined : session.selections.get(sessionId);
        if (selection) client.send("gif_selection_confirmed", { gifUrl: selection.gifUrl });
        break;
      }
      case "recording_turn": {
        const assignment = recorderId ? session.assignments.get(recorderId) : undefined;
        if (assignment && this._assignmentHasPlayableAudio(assignment)) {
          client.send("recording_submitted", { playerId: recorderId });
        }
        break;
      }
      case "voting_start": {
        client.send("vote_count_update", {
          votesIn: this._votesInCount(),
          totalVoters: session.votingEligibleVoterIds.size,
        });
        const vote = isDisplay ? undefined : session.votes.get(sessionId);
        if (vote) client.send("vote_confirmed", this._voteConfirmedPayload(vote));
        break;
      }
    }
  }

  /**
   * A permanently-dropped player can never respond again. Without this, a
   * dropped recorder's turn waited the full RECORDING_DURATION_MS + 6s grace
   * for a submission that never arrives (stalling the whole room), and a
   * dropped category chooser burned the full 30s window.
   *
   * RES-02: a dub they finished stays — players often lock their phones
   * while others record — and is played, voted on and scored with the rest;
   * votes for it stand, and so does a vote they cast. A clip pick or an
   * assignment they never recorded goes.
   */
  override onPlayerDropped(sessionId: string): void {
    this._clearGifSearchState(sessionId);
    const session = this.session;
    if (!session) return;

    // If they were mid-recording, resolve their wait so the loop advances.
    const wait = session.recordingWait;
    if (wait?.playerId === sessionId) {
      this._resolveRecordingWait(sessionId, wait.turnToken);
    }

    // If they were choosing the category and hadn't picked, resolve so the
    // auto-pick runs immediately.
    if (session.categoryChooserId === sessionId && session.categoryResolve) {
      session.categoryResolve();
      session.categoryResolve = null;
    }

    // Forget what they hadn't finished. The GIF-selection wait re-derives
    // who it waits for from active players. recordingOrder is left intact:
    // removing an entry would shift `currentRecorderIndex` onto the wrong
    // player. The turn loop skips ids with no assignment / no longer active.
    session.selections.delete(sessionId);
    const assignment = session.assignments.get(sessionId);
    if (assignment && !this._assignmentHasPlayableAudio(assignment)) {
      session.assignments.delete(sessionId);
    }

    // They can't vote any more: the vote ends once everyone still on the
    // roster has voted (and the TV's count stops waiting for them).
    if (session.votingEligibleVoterIds.delete(sessionId) && session.stage === "voting") {
      this.broadcast("vote_count_update", {
        votesIn: this._votesInCount(),
        totalVoters: session.votingEligibleVoterIds.size,
      });
    }
  }

  // ── Round-state helpers ───────────────────────────────────────────────────

  private _setRoundSync(type: string, payload: unknown, viewPayload?: unknown): void {
    this.roundSync = { type, payload, viewPayload, sentAt: Date.now() };
  }

  /** Cache + broadcast a one-shot phase message (same payload for all). */
  private _broadcastPhase(type: string, payload: unknown): void {
    this._setRoundSync(type, payload);
    this.broadcast(type, payload);
  }

  private _skipRound(reason: string): void {
    this._broadcastPhase("round_skipped", { reason });
  }

  /** GX-03 / GX-05: drop all per-round state left by the previous round. */
  private _resetRoundState(): void {
    this.session = null;
    this.roundSync = null;
    this.idAliases.clear();
    this._clearGifSearchStates();
    // The previous round has finished, so its wait timers are all stale (a
    // leftover category fallback used to null the next round's resolver).
    for (const i of this._extraIntervals) clearInterval(i);
    this._extraIntervals = [];
    for (const t of this._extraTimeouts) clearTimeout(t);
    this._extraTimeouts = [];
    // Practice-round clips are never played again.
    const clipIds = [...this.storedClipIds];
    this.storedClipIds.clear();
    if (clipIds.length > 0) {
      void deleteAudioOverlayClips(clipIds).catch((error) => {
        console.warn("[AudioOverlay] deleteAudioOverlayClips failed:", error);
      });
    }
  }

  private _gifAssignedPayload(assignment: GifAssignment, mode: AudioOverlayMode) {
    return {
      gifUrl: assignment.gifUrl,
      gifLabel: assignment.gifLabel,
      originalPicker: assignment.originalPicker,
      maxClipDurationMs: MAX_RECORDING_CLIP_MS,
      mode,
    };
  }

  /**
   * GX-02: the display variant of the cached broadcast. A display joining
   * during playback gets the audio-bearing payload with the intro trimmed to
   * what is left; once the clip has started we show the GIF without
   * restarting the audio out of sync.
   */
  /**
   * CLI-17: a re-sent timed payload says how long ago (on the server's own
   * clock) its phase started, so a client counts down from
   * `Date.now() + durationMs - elapsedMs` and never mixes its clock with the
   * server's. Fresh broadcasts have no `elapsedMs` (0).
   */
  private _withElapsed(payload: unknown, sentAt: number): unknown {
    if (!payload || typeof payload !== "object" || !("durationMs" in payload)) return payload;
    return { ...(payload as Record<string, unknown>), elapsedMs: Math.max(0, Date.now() - sentAt) };
  }

  private _displaySyncPayload(snapshot: RoundSyncSnapshot): unknown {
    if (snapshot.viewPayload === undefined) return this._withElapsed(snapshot.payload, snapshot.sentAt);
    if (snapshot.type !== "playback_entry") return snapshot.viewPayload;
    const view = snapshot.viewPayload as PlaybackViewPayload;
    const elapsedMs = Math.max(0, Date.now() - snapshot.sentAt);
    if (elapsedMs < view.introDurationMs) {
      return { ...view, introDurationMs: view.introDurationMs - elapsedMs };
    }
    const { audioBase64: _audio, audioClipPath: _clip, audioMimeType: _mime, ...rest } = view;
    return { ...rest, introDurationMs: 0 };
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleCategorySelection(client: Client, category: unknown): void {
    if (!this.session || typeof category !== "string") return;
    if (this.session.stage !== "category") return;
    // Only the chosen player can pick
    if (client.sessionId !== this.session.categoryChooserId) return;
    // Already chosen
    if (this.session.chosenCategory) return;
    // Validate category: one played earlier in this game is spent
    // ("Anything Goes" never is).
    const valid = CATEGORIES.find((c) => c.id === category);
    if (!valid || this.playedCategories.has(valid.id)) return;

    this.session.chosenCategory = valid.id;

    // Unblock the wait
    if (this.session.categoryResolve) {
      this.session.categoryResolve();
      this.session.categoryResolve = null;
    }
  }

  private _handleGifSelection(client: Client, gifUrl: unknown): void {
    const sessionId = client.sessionId;
    const session = this.session;
    const reject = (reason: string) => this.send(sessionId, "gif_selection_rejected", { reason });
    if (!session || session.stage !== "gif_selection") {
      reject("selection_closed");
      return;
    }
    const player = this.room.state.players.get(sessionId);
    if (!player) return;
    if (!this.hasMicPermission(player)) {
      reject("mic_required");
      return;
    }

    // G26-3: the GIF must be one the server itself handed out, and its label
    // always comes from that server-side record — never from the client.
    if (typeof gifUrl !== "string" || !session.allowedGifs.has(gifUrl)) {
      reject("unknown_gif");
      return;
    }
    const label = session.allowedGifs.get(gifUrl) ?? DEFAULT_GIF_LABEL;

    // One clip, one dubber: someone else already holds this one this round.
    for (const selection of session.selections.values()) {
      if (selection.gifUrl === gifUrl && selection.playerId !== sessionId) {
        reject("clip_taken");
        return;
      }
    }

    // Already selected? Overwrite (let them change their mind)
    session.selections.set(sessionId, {
      playerId: sessionId,
      playerName: player.name,
      gifUrl,
      gifLabel: label,
    });
    player.isReady = true;

    this.send(sessionId, "gif_selection_confirmed", { gifUrl });

    // Broadcast progress, and which clips are now spoken for.
    this.broadcast("gif_selection_update", this._selectionProgress(session));
  }

  /** `gif_selection_update`: picks in, and the clips players hold this round. */
  private _selectionProgress(session: SessionData): { submitted: number; total: number; taken: string[] } {
    return {
      submitted: session.selections.size,
      total: this._recordingEligiblePlayers().length,
      taken: [...new Set([...session.selections.values()].map((selection) => selection.gifUrl))],
    };
  }

  /**
   * Handle a player's GIF search. Every request gets a `gif_search_results`
   * reply (with `error` on refusal/failure) so the phone's "Searching…"
   * always clears (G26-2). Searches are phase-gated, cached per round, and
   * throttled per player: requests inside the min interval are coalesced so
   * only the latest query hits the API (G26-3).
   */
  private _handleGifSearch(client: Client, query: unknown): void {
    const sessionId = client.sessionId;
    const q = typeof query === "string" ? query.trim().slice(0, GIF_SEARCH_MAX_QUERY_LENGTH) : "";
    const reply = (payload: { gifs: GifEntry[]; query: string; error?: string }) =>
      this.send(sessionId, "gif_search_results", payload);

    if (q.length < 2) {
      reply({ gifs: [], query: q, error: "invalid_query" });
      return;
    }
    const session = this.session;
    if (!session || session.stage !== "gif_selection") {
      reply({ gifs: [], query: q, error: "search_closed" });
      return;
    }
    if (!this.hasMicPermission(this.room.state.players.get(sessionId))) {
      reply({ gifs: [], query: q, error: "mic_required" });
      return;
    }

    const state = this._gifSearchState(sessionId);
    const cached = session.gifSearchCache.get(q.toLowerCase());
    if (cached) {
      state.pending = null; // this is now the latest query — answered
      this._replySearch(session, sessionId, q, cached);
      return;
    }

    state.pending = q;
    this._pumpGifSearch(sessionId);
  }

  private _gifSearchState(sessionId: string): GifSearchState {
    let state = this.gifSearchStates.get(sessionId);
    if (!state) {
      state = { inFlight: false, lastStartedAt: 0, pending: null, timer: null, count: 0 };
      this.gifSearchStates.set(sessionId, state);
    }
    return state;
  }

  /** Start the player's pending search if the throttle allows, else schedule it. */
  private _pumpGifSearch(sessionId: string): void {
    const state = this.gifSearchStates.get(sessionId);
    if (!state || state.inFlight || state.timer || state.pending === null) return;

    const waitMs = state.lastStartedAt + GIF_SEARCH_MIN_INTERVAL_MS - Date.now();
    if (waitMs > 0) {
      const timer = setTimeout(() => {
        this._dropExtraTimeout(timer);
        state.timer = null;
        if (this.gifSearchStates.get(sessionId) === state) this._pumpGifSearch(sessionId);
      }, waitMs);
      state.timer = timer;
      this._extraTimeouts.push(timer);
      return;
    }

    const query = state.pending;
    state.pending = null;
    if (state.count >= GIF_SEARCH_MAX_PER_PLAYER) {
      this.send(sessionId, "gif_search_results", { gifs: [], query, error: "rate_limited" });
      return;
    }
    state.count += 1;
    state.inFlight = true;
    state.lastStartedAt = Date.now();

    void this._runGifSearch(sessionId, query, this.session)
      .catch((error) => {
        console.warn("[AudioOverlay] GIF search failed:", error);
      })
      .finally(() => {
        state.inFlight = false;
        if (this.gifSearchStates.get(sessionId) === state) this._pumpGifSearch(sessionId);
      });
  }

  private async _runGifSearch(
    sessionId: string,
    query: string,
    session: SessionData | null,
  ): Promise<void> {
    const result = await this._safeGifSearch(query);
    if (this.isCancelled() || !session || this.session !== session) return;

    // A reply that lands after selection closed only gets "search_closed";
    // it no longer refills the (now freed) allowlist and cache first.
    if (session.stage !== "gif_selection") {
      this.send(sessionId, "gif_search_results", { gifs: [], query, error: "search_closed" });
      return;
    }

    const gifs = this._registerAllowedGifs(session, this._freshOnly(result.gifs));
    if (result.ok) this._cacheGifSearch(session, query, gifs);
    this._replySearch(session, sessionId, query, gifs);
  }

  /**
   * Answer a search. GIFs when there are any; otherwise the stock clips that
   * match the query; otherwise the category's stock clips flagged
   * `fallback` ("nothing for that — here are some stock clips"). A failed
   * or unconfigured GIF service lands here too, so a search never leaves the
   * player with an empty grid.
   */
  private _replySearch(session: SessionData, sessionId: string, query: string, gifs: GifEntry[]): void {
    if (gifs.length > 0) {
      this.send(sessionId, "gif_search_results", { gifs, query });
      return;
    }
    const matches = this._registerAllowedGifs(session, this._freshOnly(searchStockClips(query)));
    if (matches.length > 0) {
      this.send(sessionId, "gif_search_results", { gifs: matches, query });
      return;
    }
    const pool = this._registerAllowedGifs(
      session,
      this._stockPool(session.chosenCategory, session.selectorCount ?? 1).gifs,
    );
    this.send(sessionId, "gif_search_results", { gifs: pool, query, fallback: true });
  }

  /** Leave out clips dubbed in an earlier round of this game. */
  private _freshOnly(gifs: GifEntry[]): GifEntry[] {
    return gifs.filter((gif) => !!gif && !this.usedClips.has(gif.url));
  }

  /**
   * The stock clips for a round: the category's own first, then the rest,
   * all fresh. When fewer fresh clips are left than pickers (plus a couple
   * spare), the pool is topped up with the clips used longest ago.
   */
  private _stockPool(
    category: string | null | undefined,
    pickers: number,
    rng?: () => number,
  ): { gifs: GifEntry[]; recycled: boolean } {
    const all = stockClipPool(category, rng);
    const fresh = all.filter((gif) => !this.usedClips.has(gif.url));
    const wanted = Math.max(1, pickers) + STOCK_POOL_SPARE;
    if (fresh.length >= wanted) return { gifs: fresh, recycled: false };
    const oldestFirst = all
      .filter((gif) => this.usedClips.has(gif.url))
      .sort((a, b) => (this.usedClips.get(a.url) ?? 0) - (this.usedClips.get(b.url) ?? 0));
    const topUp = oldestFirst.slice(0, wanted - fresh.length);
    return { gifs: [...fresh, ...topUp], recycled: topUp.length > 0 };
  }

  /**
   * A clip for a player who didn't pick: from `preferred` (the category's
   * best), else the round's pool, else any stock clip, always one nobody
   * holds this round; fresh before recycled.
   */
  private _autoPickClip(session: SessionData, preferred: string[], pool: string[]): string {
    const taken = new Set([...session.selections.values()].map((selection) => selection.gifUrl));
    const stock = this._stockPool(session.chosenCategory, STOCK_CLIPS.length).gifs.map((gif) => gif.url);
    const tiers = [
      preferred,
      pool.filter((url) => !this.usedClips.has(url)),
      pool,
      stock,
    ];
    let url: string | undefined;
    for (const tier of tiers) {
      const open = tier.filter((candidate) => !taken.has(candidate));
      if (open.length > 0) {
        url = open[this._randomIndex(open.length, session.rng)];
        break;
      }
    }
    // A room bigger than every clip there is (can't happen with 12 players
    // and 18 stock clips): share one rather than leave a player out.
    url ??= stock[this._randomIndex(stock.length, session.rng)];
    this._registerAllowedGifs(session, [{ url, label: session.allowedGifs.get(url) ?? DEFAULT_GIF_LABEL }]);
    return url;
  }

  /** Run the GIF backend without ever throwing. */
  private async _safeGifSearch(query: string): Promise<GifSearchResult> {
    try {
      const result = await this.gifSearch(query);
      if (!result || !Array.isArray(result.gifs)) return { ok: false, gifs: [] };
      return result;
    } catch (error) {
      console.warn(`[AudioOverlay] GIF search threw for "${query}":`, error);
      return { ok: false, gifs: [] };
    }
  }

  /**
   * Record GIFs shown to players as selectable (URL → sanitised label) and
   * return the sanitised list that is safe to send to clients.
   */
  private _registerAllowedGifs(session: SessionData, gifs: GifEntry[]): GifEntry[] {
    const safe: GifEntry[] = [];
    for (const gif of gifs) {
      if (!gif) continue;
      // A stock clip's label always comes from the catalogue.
      const stock = isStockClipId(gif.url) ? getStockClip(gif.url) : undefined;
      if (!stock && !isSafeGifUrl(gif.url)) continue;
      const label = stock?.label ?? session.allowedGifs.get(gif.url) ?? sanitizeGifLabel(gif.label);
      session.allowedGifs.set(gif.url, label);
      safe.push({ url: gif.url, label });
    }
    return safe;
  }

  private _cacheGifSearch(session: SessionData, query: string, gifs: GifEntry[]): void {
    const key = query.toLowerCase();
    session.gifSearchCache.delete(key);
    if (session.gifSearchCache.size >= GIF_SEARCH_CACHE_MAX_ENTRIES) {
      const oldest = session.gifSearchCache.keys().next().value;
      if (oldest !== undefined) session.gifSearchCache.delete(oldest);
    }
    session.gifSearchCache.set(key, gifs);
  }

  private _clearGifSearchState(sessionId: string): void {
    const state = this.gifSearchStates.get(sessionId);
    if (!state) return;
    if (state.timer) clearTimeout(state.timer);
    this.gifSearchStates.delete(sessionId);
  }

  private _clearGifSearchStates(): void {
    for (const state of this.gifSearchStates.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.gifSearchStates.clear();
  }

  private async _handleRecordingSubmission(
    client: Client,
    audioBase64: unknown,
    durationSecs?: unknown,
    mimeType?: unknown,
  ): Promise<void> {
    const sessionId = client.sessionId;
    const session = this.session;
    if (!session) return;
    const reject = (reason: string) => this.send(sessionId, "recording_rejected", { reason });

    if (typeof audioBase64 !== "string" || audioBase64.length === 0) {
      reject("empty_recording");
      return;
    }
    const player = this.room.state.players.get(sessionId);
    if (!this.hasMicPermission(player)) {
      reject("mic_required");
      return;
    }

    // A phone that refreshed after submitting may resend its take: confirm
    // instead of rejecting/ignoring it, so it doesn't hang on "Submitting…".
    const existing = session.assignments.get(sessionId);
    if (existing && this._assignmentHasPlayableAudio(existing)) {
      this.send(sessionId, "recording_submitted", { playerId: sessionId });
      return;
    }

    const recordingWait = session.recordingWait;
    if (!recordingWait || recordingWait.playerId !== sessionId) {
      // Late (post grace) or out-of-turn submission: reject explicitly instead
      // of silently dropping it, so the phone doesn't hang on "Submitting…"
      // until the next phase broadcast (M13 pattern).
      reject("recording_window_closed");
      return;
    }

    // Only accept from the current recorder
    const currentId = this._currentRecorderId();
    if (sessionId !== currentId) {
      reject("not_your_turn");
      return;
    }

    // M13: a rejected submission used to be dropped silently — the phone sat
    // on "Submitting..." forever (the "submissions don't register" playtest
    // bug). Send an explicit rejection so the client can surface an error and
    // let the player re-record.
    if (audioBase64.length > MAX_RECORDING_BASE64_CHARS) {
      reject("clip_too_large");
      return;
    }

    const assignment = existing;
    if (!assignment) {
      reject("not_your_turn");
      return;
    }

    let clipBytes: Buffer | null = null;
    try {
      clipBytes = Buffer.from(audioBase64, "base64");
    } catch {
      reject("invalid_encoding");
      return;
    }
    if (clipBytes.byteLength === 0) {
      reject("empty_recording");
      return;
    }

    assignment.audioBase64 = audioBase64;
    assignment.audioClipId = null;
    assignment.hasAudio = true;
    // G26-4: remember the real container (iOS records MP4, not WebM).
    assignment.audioMimeType = resolveRecordingMimeType(mimeType, clipBytes);
    assignment.audioDurationSecs =
      typeof durationSecs === "number" && Number.isFinite(durationSecs) && durationSecs > 0
        ? Math.min(MAX_RECORDING_CLIP_MS / 1000, durationSecs)
        : MAX_RECORDING_CLIP_MS / 1000;

    this.broadcast("recording_submitted", { playerId: sessionId });

    this._resolveRecordingWait(sessionId, recordingWait.turnToken);

    if (isAudioOverlayObjectStoreEnabled()) {
      void this._offloadRecordingAssignment(assignment, clipBytes);
    }
  }

  private _handleVote(client: Client, rawTargetId: unknown): void {
    const targetId = typeof rawTargetId === "string" ? (this.idAliases.get(rawTargetId) ?? rawTargetId) : rawTargetId;
    const sessionId = client.sessionId;
    const session = this.session;
    if (!session) return;
    const reject = (reason: string) => this.send(sessionId, "vote_rejected", { reason });

    // A repeat (e.g. after a refresh) re-confirms the recorded vote.
    const existingVote = session.votes.get(sessionId);
    if (existingVote !== undefined) {
      this.send(sessionId, "vote_confirmed", this._voteConfirmedPayload(existingVote));
      return;
    }
    if (session.stage !== "voting") {
      reject("voting_closed");
      return;
    }
    const player = this.room.state.players.get(sessionId);
    const eligibleVoterIds = new Set(this._currentVotingEligibleVoterIds());
    if (!this.hasMicPermission(player) || !eligibleVoterIds.has(sessionId)) {
      reject("not_eligible");
      return;
    }
    if (typeof targetId !== "string" || targetId === sessionId) {
      reject("invalid_target"); // can't vote for self
      return;
    }
    const targetAssignment = this._playableAssignments().find(
      (assignment) => assignment.playerId === targetId,
    );
    if (!targetAssignment) {
      reject("invalid_target");
      return;
    }

    session.votes.set(sessionId, targetId);
    this.send(sessionId, "vote_confirmed", this._voteConfirmedPayload(targetId));

    this.broadcast("vote_count_update", {
      votesIn: this._votesInCount(),
      totalVoters: eligibleVoterIds.size,
    });
  }

  private async _offloadRecordingAssignment(
    assignment: GifAssignment,
    clipBytes: Buffer,
  ): Promise<void> {
    try {
      const stored = await storeAudioOverlayClip(
        clipBytes,
        assignment.audioMimeType ?? DEFAULT_AUDIO_MIME_TYPE,
      );
      if (!stored) return;

      if (!this.session || this.isCancelled()) {
        await deleteAudioOverlayClips([stored.clipId]);
        return;
      }

      const assignmentStillPresent = [...this.session.assignments.values()].some(
        (candidate) => candidate === assignment,
      );
      if (!assignmentStillPresent) {
        await deleteAudioOverlayClips([stored.clipId]);
        return;
      }

      assignment.audioClipId = stored.clipId;
      assignment.audioBase64 = "";
      this.storedClipIds.add(stored.clipId);
    } catch (error) {
      console.warn(`[AudioOverlay] Failed to offload recording for ${assignment.playerId}:`, error);
    }
  }

  // ── Redistribution ────────────────────────────────────────────────────────

  /**
   * Shuffle GIF selections so each player dubs someone else's pick.
   * Uses a derangement (no one gets their own selection).
   */
  private _redistributeGifs(): void {
    if (!this.session) return;

    const mode = this.currentMode();
    const playerIds = [...this.session.selections.keys()];
    const selections = [...this.session.selections.values()];

    const n = playerIds.length;
    const assignmentIndexes =
      mode === "record_own"
        ? Array.from({ length: n }, (_, i) => i)
        : this._derangement(n);

    const order: string[] = [];

    for (let i = 0; i < n; i++) {
      const assigneeId = playerIds[i];
      const assigneeName =
        this.room.state.players.get(assigneeId)?.name ?? "Player";
      const source = selections[assignmentIndexes[i]];

      this.session.assignments.set(assigneeId, {
        playerId: assigneeId,
        playerName: assigneeName,
        gifUrl: source.gifUrl,
        gifLabel: source.gifLabel,
        originalPicker: source.playerName,
        audioBase64: "",
        audioClipId: null,
        audioDurationSecs: 0,
        hasAudio: false,
      });

      order.push(assigneeId);
    }

    // Shuffle recording order
    this._shuffleInPlace(order, this.session.rng);

    this.session.recordingOrder = order;
  }

  /**
   * Generate a random derangement of [0..n-1].
   * A derangement is a permutation where no element appears in its original position.
   */
  private _derangement(n: number): number[] {
    if (n <= 1) return [0]; // Edge case: can't derange a single element
    const rng = this.session?.rng;
    if (!rng) return Array.from({ length: n }, (_, i) => i);

    // Simple rejection method — expected ~e attempts
    const original = Array.from({ length: n }, (_, i) => i);
    let perm: number[];
    do {
      perm = [...original];
      this._shuffleInPlace(perm, rng);
    } while (perm.some((val, idx) => val === idx));

    return perm;
  }

  // ── Wait helpers ──────────────────────────────────────────────────────────

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  private _recordingEligiblePlayers() {
    return this._activePlayers().filter((p) => this.hasMicPermission(p));
  }

  private async _waitForCategoryOrTimeout(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.session?.chosenCategory) {
        resolve();
        return;
      }
      const session = this.session;
      // Perf: an early pick (or drop) also cancels the 30 s fallback.
      const finish = (): void => {
        clearTimeout(fallback);
        this._dropExtraTimeout(fallback);
        resolve();
      };
      if (session) {
        session.categoryResolve = finish;
      }
      const fallback = setTimeout(() => {
        this._dropExtraTimeout(fallback);
        // GX-05: only clear OUR resolver — a stale fallback must never null
        // a later round's category wait.
        if (session && session.categoryResolve === finish) {
          session.categoryResolve = null;
        }
        resolve();
      }, timeoutMs);
      this._extraTimeouts.push(fallback);
    });
  }

  /** Forget a fired or cleared timeout (perf: keeps the list to live timers). */
  private _dropExtraTimeout(t: ReturnType<typeof setTimeout>): void {
    const i = this._extraTimeouts.indexOf(t);
    if (i !== -1) this._extraTimeouts.splice(i, 1);
  }

  private async _waitForAllSelectionsOrTimeout(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const check = setInterval(() => {
        const active = this._recordingEligiblePlayers();
        const allSelected = active.every((p) =>
          this.session?.selections.has(p.id),
        );
        if (allSelected) {
          clearInterval(check);
          clearTimeout(fallback);
          resolve();
        }
      }, 300);
      this._extraIntervals.push(check);
      const fallback = setTimeout(() => {
        clearInterval(check);
        resolve();
      }, timeoutMs);
      this._extraTimeouts.push(fallback);
    });
  }

  private async _waitForRecordingOrTimeout(
    playerId: string,
    timeoutMs: number,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      // If player already submitted (shouldn't happen, but safety)
      const assignment = this.session?.assignments.get(playerId);
      if (assignment && this._assignmentHasPlayableAudio(assignment)) {
        resolve();
        return;
      }

      // Perf: a turn that ends early (submission, drop) also cancels its
      // fallback — a 66 s timer per recording turn used to stay armed.
      const finish = (): void => {
        clearTimeout(fallback);
        this._dropExtraTimeout(fallback);
        resolve();
      };
      let turnToken = -1;
      if (this.session) {
        turnToken = this.session.nextRecordingTurnToken + 1;
        this.session.nextRecordingTurnToken = turnToken;
        this.session.recordingWait = {
          playerId,
          turnToken,
          resolve: finish,
        };
      }

      const fallback = setTimeout(() => {
        this._dropExtraTimeout(fallback);
        const recordingWait = this.session?.recordingWait;
        if (
          this.session &&
          recordingWait &&
          recordingWait.turnToken === turnToken &&
          recordingWait.resolve === finish
        ) {
          this.session.recordingWait = null;
        }
        resolve();
      }, timeoutMs + 6000); // +6s grace for encoding/network jitter on slower phones
      this._extraTimeouts.push(fallback);
    });
  }

  private async _waitForAllVotesOrTimeout(timeoutMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const hasVotingRoster = this._currentVotingEligibleVoterIds().length > 0;
      if (!hasVotingRoster) {
        resolve();
        return;
      }

      const check = setInterval(() => {
        if (this._votingSettled()) {
          clearInterval(check);
          clearTimeout(fallback);
          resolve();
        }
      }, 200);
      this._extraIntervals.push(check);
      const fallback = setTimeout(() => {
        clearInterval(check);
        resolve();
      }, timeoutMs);
      this._extraTimeouts.push(fallback);
    });
  }

  // ── Scoring ───────────────────────────────────────────────────────────────

  private _computeResults(): RoundResults {
    if (!this.session)
      return { winner: null, scores: {}, category: "any", entries: [] };

    const voteCounts = new Map<string, number>();
    for (const targetId of this.session.votes.values()) {
      voteCounts.set(targetId, (voteCounts.get(targetId) ?? 0) + 1);
    }

    const scores: Record<string, number> = {};
    let maxVotes = 0;
    let winner: string | null = null;

    const entries = [...this.session.assignments.values()]
      .filter((a) => this._assignmentHasPlayableAudio(a))
      .map((a) => {
        const vc = voteCounts.get(a.playerId) ?? 0;
        scores[a.playerId] = PARTICIPATION_POINTS + vc * POINTS_PER_VOTE;
        if (vc > maxVotes) {
          maxVotes = vc;
        }
        return {
          playerId: a.playerId,
          playerName: a.playerName,
          entryNumber: a.entryNumber ?? 0,
          gifUrl: a.gifUrl,
          gifLabel: a.gifLabel,
          voteCount: vc,
        };
      });

    // Winner bonus: award to ALL players tied at the top vote count, not a
    // single arbitrary one (S13). `winner` is a deterministic representative
    // (first by playerId) of the tied set for client display.
    if (maxVotes > 0) {
      const tied = topTied(entries, (e) => e.voteCount);
      for (const entry of tied) {
        scores[entry.playerId] += WINNER_BONUS;
      }
      tied.sort((a, b) => (a.playerId < b.playerId ? -1 : 1));
      winner = tied[0]?.playerId ?? null;
    }

    // Non-submitters get 0
    for (const p of this._activePlayers()) {
      if (!(p.id in scores)) {
        scores[p.id] = 0;
      }
    }

    return {
      winner,
      scores,
      category: this.session.chosenCategory ?? "any",
      entries,
    };
  }

  // ── Across rounds ─────────────────────────────────────────────────────────

  /** This round's chooser: someone who hasn't chosen yet this game, seeded. */
  private _pickChooser<T extends { id: string }>(players: T[], rng: () => number): T {
    const chosen = new Set(this.pastChoosers);
    let pool = players.filter((p) => !chosen.has(p.id));
    if (pool.length === 0) {
      // Everyone has had a turn: start the rotation again.
      this.pastChoosers = [];
      pool = players;
    }
    const chooser = pool[this._randomIndex(pool.length, rng)];
    this.pastChoosers.push(chooser.id);
    return chooser;
  }

  /** The categories as offered this round: the ones played earlier are spent. */
  private _categoryChoices(): CategoryChoice[] {
    return CATEGORIES.map((category) => {
      const playedRound = this.playedCategories.get(category.id);
      return playedRound === undefined
        ? { ...category, played: false }
        : { ...category, played: true, playedRound };
    });
  }

  /**
   * The round's results plus where the game stands: this round's points,
   * the game's totals after it, and the standings. In the practice round
   * the totals stay as they were (practice scores nothing). A scored round
   * also goes into the history the final results tell.
   */
  private _roundResultPayload(
    results: RoundResults,
    category: CategoryInfo,
    info: { round: number; totalRounds: number; practice: boolean },
  ): RoundResultPayload {
    const totals: Record<string, number> = {};
    const ids = new Set([...this.gameTotals.keys(), ...Object.keys(results.scores)]);
    for (const id of ids) {
      if (!this.room.state.players.has(id)) continue;
      const earned = info.practice ? 0 : (results.scores[id] ?? 0);
      totals[id] = (this.gameTotals.get(id) ?? 0) + earned;
    }
    const standings = this._rank(
      Object.entries(totals).map(([playerId, total]) => ({
        playerId,
        playerName: this.room.state.players.get(playerId)?.name ?? "Player",
        roundPoints: info.practice ? 0 : (results.scores[playerId] ?? 0),
        total,
      })),
      (row) => row.roundPoints,
    );

    if (!info.practice) {
      const top = Math.max(0, ...results.entries.map((entry) => entry.voteCount));
      const winners = top > 0
        ? results.entries
          .filter((entry) => entry.voteCount === top)
          .sort((a, b) => (a.playerId === results.winner ? -1 : b.playerId === results.winner ? 1 : 0))
        : [];
      const lead = winners[0];
      this.roundHistory.push({
        round: info.round,
        category: { id: category.id, name: category.name, icon: category.icon },
        winnerIds: winners.map((entry) => entry.playerId),
        winnerNames: winners.map((entry) => entry.playerName),
        gifUrl: lead?.gifUrl ?? null,
        gifLabel: lead?.gifLabel ?? null,
        entryNumber: lead?.entryNumber ?? null,
        votes: top,
      });
    }

    return {
      ...results,
      ...info,
      finalRound: !info.practice && info.round >= info.totalRounds,
      totals,
      standings,
    };
  }

  /** After the last of several rounds: the final standings and every round's winner. */
  private _gameFinalPayload(results: RoundResultPayload) {
    const roundsWon = (id: string) => this.roundHistory.filter((entry) => entry.winnerIds.includes(id)).length;
    const standings = this._rank(
      results.standings.map(({ playerId, playerName, total }) => ({
        playerId,
        playerName,
        total,
        roundsWon: roundsWon(playerId),
      })),
      (row) => row.roundsWon,
    );
    return {
      totalRounds: results.totalRounds,
      standings,
      champions: standings.filter((row) => row.rank === 1 && row.total > 0).map((row) => row.playerId),
      history: this.roundHistory.map((entry) => ({ ...entry })),
      durationMs: FINAL_RESULTS_DISPLAY_MS,
      serverTimestamp: Date.now(),
    };
  }

  /** Sort by total (then `tiebreak`, then name) and number the ranks; equal totals share one. */
  private _rank<T extends { playerName: string; total: number }>(
    rows: T[],
    tiebreak: (row: T) => number,
  ): (T & { rank: number })[] {
    const sorted = [...rows].sort(
      (a, b) => b.total - a.total || tiebreak(b) - tiebreak(a) || a.playerName.localeCompare(b.playerName),
    );
    let rank = 0;
    return sorted.map((row, i) => {
      if (i === 0 || row.total !== sorted[i - 1].total) rank = i + 1;
      return { ...row, rank };
    });
  }

  /**
   * G26-1: `hasAudio` is the source of truth — base64 audio is released
   * after playback, which used to make every entry unvotable / unscored.
   */
  private _assignmentHasPlayableAudio(assignment: GifAssignment): boolean {
    return (
      assignment.hasAudio === true ||
      assignment.audioBase64.length > 0 ||
      assignment.audioClipId !== null
    );
  }

  private _playableAssignments(): GifAssignment[] {
    if (!this.session) return [];
    return [...this.session.assignments.values()].filter((assignment) =>
      this._assignmentHasPlayableAudio(assignment),
    );
  }

  /** Where a TV gets a dub's audio: the clip proxy, or the base64 itself. */
  private _dubAudioSource(entry: GifAssignment): Pick<PlaybackViewPayload, "audioBase64" | "audioClipPath" | "audioMimeType"> {
    const source: Pick<PlaybackViewPayload, "audioBase64" | "audioClipPath" | "audioMimeType"> = {};
    if (entry.audioClipId) {
      source.audioClipPath = buildAudioOverlayClipProxyPath(entry.audioClipId);
    } else if (entry.audioBase64) {
      source.audioBase64 = entry.audioBase64;
    }
    if (source.audioClipPath || source.audioBase64) {
      // G26-4: tell the TV the real container instead of assuming WebM.
      source.audioMimeType = entry.audioMimeType ?? DEFAULT_AUDIO_MIME_TYPE;
    }
    return source;
  }

  /**
   * `dub_audio` for a TV's round-state sync: every dub played so far that
   * still has audio, in entry order. During playback that is the dubs before
   * the one on screen, plus that one once its intro is over (until then the
   * `playback_entry` snapshot itself carries the audio). `onlyCurrent`: just
   * the dub on screen now, if any (the rest comes with a later push).
   */
  private _dubAudioForDisplay(snapshot: RoundSyncSnapshot, opts: { onlyCurrent?: boolean } = {}): DubAudioPayload[] {
    let firstWanted = 1;
    let lastPlayed: number;
    switch (snapshot.type) {
      case "playback_entry": {
        const view = snapshot.viewPayload as PlaybackViewPayload | undefined;
        if (!view) return [];
        const introOver = Date.now() - snapshot.sentAt >= view.introDurationMs;
        lastPlayed = view.entryNumber - (introOver ? 0 : 1);
        if (opts.onlyCurrent) {
          if (!introOver) return [];
          firstWanted = view.entryNumber;
        }
        break;
      }
      case "playback_done":
      case "voting_start":
      case "round_result":
        if (opts.onlyCurrent) return [];
        lastPlayed = Number.POSITIVE_INFINITY;
        break;
      default:
        return [];
    }
    const out: DubAudioPayload[] = [];
    const played = this._playableAssignments()
      .filter((entry) => (entry.entryNumber ?? 0) >= firstWanted && (entry.entryNumber ?? 0) <= lastPlayed)
      .sort((a, b) => (a.entryNumber ?? 0) - (b.entryNumber ?? 0));
    for (const entry of played) {
      const source = this._dubAudioSource(entry);
      if (source.audioBase64 || source.audioClipPath) out.push({ entryNumber: entry.entryNumber ?? 0, ...source });
    }
    return out;
  }

  /**
   * 1.5: split a `playback_entry` into a TV payload (with the audio bytes /
   * clip URL) and a phone payload (GIF thumbnail only). Phones never play the
   * audio, so shipping the base64 clip to them is pure WebSocket waste.
   */
  private _buildPlaybackEntryPayloads(
    entry: GifAssignment,
    audioDurationMs: number,
  ): { viewScreen: PlaybackViewPayload; player: PlaybackPlayerPayload } {
    const common = {
      playerId: entry.playerId,
      entryNumber: entry.entryNumber ?? 0,
      entryCount: this._entryCount(),
      gifUrl: entry.gifUrl,
      gifLabel: entry.gifLabel,
      audioDurationMs,
      introDurationMs: PLAYBACK_INTRO_MS,
      postDurationMs: PLAYBACK_POST_ENTRY_MS,
    };
    const viewScreen: PlaybackViewPayload = { ...common, ...this._dubAudioSource(entry) };
    return { viewScreen, player: common };
  }

  /** Turn position + the next few recorders' names (TV "up next" list). */
  private _turnInfo(index: number): { turnNumber: number; turnCount: number; upNext: string[] } {
    const session = this.session;
    if (!session) return { turnNumber: index + 1, turnCount: 0, upNext: [] };
    const upcoming = session.recordingOrder
      .slice(index + 1)
      .map((id) => session.assignments.get(id))
      .filter((a): a is GifAssignment => !!a && this.isPlayerActive(this.room.state.players.get(a.playerId)))
      .map((a) => a.playerName);
    return {
      turnNumber: index + 1,
      turnCount: session.recordingOrder.length,
      upNext: upcoming.slice(0, 3),
    };
  }

  /**
   * Number the playable entries 1…N in a seeded shuffle ("Dub #3"): phones
   * and TV show the same numbers, and players vote by number, not by name.
   */
  private _numberEntries(): GifAssignment[] {
    const session = this.session;
    if (!session) return [];
    const order = new Map(session.recordingOrder.map((id, i) => [id, i]));
    const playable = this._playableAssignments().sort(
      (a, b) => (order.get(a.playerId) ?? 0) - (order.get(b.playerId) ?? 0),
    );
    // Not in recording order: the room watched who recorded when, so "Dub #1"
    // would give the first recorder away.
    this._shuffleInPlace(playable, session.rng);
    playable.forEach((assignment, i) => {
      assignment.entryNumber = i + 1;
    });
    session.entryCount = playable.length;
    return playable;
  }

  /** The player behind "Dub #n" (votes may name the number). */
  private _playerIdForEntry(entryNumber: unknown): string | undefined {
    if (typeof entryNumber !== "number" || !Number.isInteger(entryNumber) || entryNumber < 1) return undefined;
    return this._playableAssignments().find((a) => a.entryNumber === entryNumber)?.playerId;
  }

  private _voteConfirmedPayload(targetId: string): { targetId: string; entryNumber?: number } {
    const entryNumber = this.session?.assignments.get(targetId)?.entryNumber;
    return entryNumber ? { targetId, entryNumber } : { targetId };
  }

  private _entryCount(): number {
    return this.session?.entryCount ?? 0;
  }

  private _entryAudioDurationMs(entry: GifAssignment): number {
    return Math.min(
      MAX_RECORDING_CLIP_MS,
      Math.max(250, Math.round((entry.audioDurationSecs || MAX_RECORDING_CLIP_MS / 1000) * 1000)),
    );
  }

  /** Long enough for the TV's replay reel plus time to decide. */
  private _votingDurationMs(entries: GifAssignment[]): number {
    const reelMs =
      VOTING_REEL_START_DELAY_MS +
      entries.reduce((sum, entry) => sum + this._entryAudioDurationMs(entry) + VOTING_REEL_GAP_MS, 0);
    return this.scaleTimerMs(
      Math.min(
        MAX_VOTING_DURATION_MS,
        Math.max(MIN_VOTING_DURATION_MS, reelMs + VOTING_AFTER_REEL_MS),
      ),
    );
  }

  private _eligibleVotersForEntries(entries: GifAssignment[]) {
    if (entries.length < 2) return [];
    const entryPlayerIds = [...new Set(entries.map((entry) => entry.playerId))];
    return this._recordingEligiblePlayers().filter((player) =>
      entryPlayerIds.some((entryPlayerId) => entryPlayerId !== player.id),
    );
  }

  private _currentVotingEligibleVoterIds(): string[] {
    return this.session ? [...this.session.votingEligibleVoterIds] : [];
  }

  /**
   * The vote can end: every voter on the roster has voted, or the only ones
   * left are phones quiet for longer than the 15 s wait tolerance (as in the
   * other games' waits). With nobody connected at all the timer runs, so a
   * venue-wide Wi-Fi blip doesn't close the vote on an empty room.
   */
  private _votingSettled(): boolean {
    const session = this.session;
    if (!session) return true;
    const waitingOn = this._currentVotingEligibleVoterIds().filter((id) => !session.votes.has(id));
    if (waitingOn.length === 0) return true;
    const players = this.room.state.players;
    if (waitingOn.some((id) => this.isPlayerBlockingWait(players.get(id)))) return false;
    return [...players.values()].some((p) => p.isConnected);
  }

  private _votesInCount(): number {
    if (!this.session) return 0;
    const eligibleVoterIds = new Set(this._currentVotingEligibleVoterIds());
    if (eligibleVoterIds.size === 0) return 0;

    let votesIn = 0;
    for (const voterId of this.session.votes.keys()) {
      if (eligibleVoterIds.has(voterId)) votesIn += 1;
    }
    return votesIn;
  }

  private _currentRecorderId(): string | null {
    if (!this.session) return null;
    const { currentRecorderIndex, recordingOrder } = this.session;
    if (currentRecorderIndex < 0 || currentRecorderIndex >= recordingOrder.length) {
      return null;
    }
    return recordingOrder[currentRecorderIndex] ?? null;
  }

  private _resolveRecordingWait(playerId: string, turnToken: number): void {
    const recordingWait = this.session?.recordingWait;
    if (
      !this.session ||
      !recordingWait ||
      recordingWait.playerId !== playerId ||
      recordingWait.turnToken !== turnToken
    ) {
      return;
    }

    const resolve = recordingWait.resolve;
    this.session.recordingWait = null;
    resolve?.();
  }

  private _moveMapValue<T>(
    map: Map<string, T>,
    oldId: string,
    newId: string,
    update?: (value: T) => void,
  ): void {
    if (!map.has(oldId)) return;
    const value = map.get(oldId) as T;
    map.delete(oldId);
    update?.(value);
    map.set(newId, value);
  }

  private _moveSetValue(set: Set<string>, oldId: string, newId: string): void {
    if (set.delete(oldId)) {
      set.add(newId);
    }
  }

  /** Seeded per game run and round (AGENTS.md): reproducible, and Play
   *  Again / the practice round don't repeat the same chooser and swap. */
  private _createSessionRng(round: number): () => number {
    return seededRng(stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:audio-overlay`));
  }

  private _randomIndex(length: number, rng: () => number): number {
    if (length <= 1) return 0;
    return Math.floor(rng() * length);
  }

  private _shuffleInPlace<T>(items: T[], rng: () => number): void {
    for (let i = items.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      [items[i], items[j]] = [items[j], items[i]];
    }
  }
}
