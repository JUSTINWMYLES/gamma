/**
 * server/src/games/registry-26-audio-overlay/index.ts
 *
 * "Audio Overlay" — A random player picks a CATEGORY, everyone searches
 * for GIFs using the Klipy API, picks one, gets assigned someone else's pick,
 * records audio over it, then everyone votes for the best.
 *
 * Game flow (single round = full session):
 * ─────────────────────────────────────────
 *   0. CATEGORY_SELECTION (30s) — Random player picks a GIF category.
 *   1. GIF_SELECTION  (120s) — All players search for GIFs via Klipy API and pick one.
 *      The chosen category's search term is used for the initial auto-search.
 *      Players can also search for any term they want.
 *   2. REDISTRIBUTION        — Server shuffles selections and assigns each
 *                              player a *different* player's GIF.
 *   3. RECORDING     (60s/player) — One player at a time records audio over
 *                              their assigned GIF. TV shows recording live.
 *   4. PLAYBACK               — Each GIF+audio combo is played on TV sequentially.
 *   5. VOTING        (30s)    — All players vote for the funniest (can't vote self).
 *   6. RESULTS                — Scores shown.
 *
 * GIF sourcing
 * ────────────
 * All GIFs come from the Klipy GIF Search API (requires KLIPY_API_KEY).
 * There are no hardcoded fallback pools.
 *
 * Server messages → clients:
 *   "category_selection_start" { chooserId, chooserName, categories, durationMs, serverTimestamp }
 *   "category_chosen"          { category, chooserName }
 *   "gif_selection_start"      { gifs, category, searchTerm, durationMs, serverTimestamp, totalSelectors }
 *   "gif_selection_update"     { submitted, total }
 *   "gif_selection_confirmed"  { gifUrl }                                  (to the picker)
 *   "gif_selection_rejected"   { reason }                                  (to the picker)
 *   "gif_search_results"       { gifs, query, error? }                     (to the searcher)
 *   "gif_assigned"             { gifUrl, gifLabel, originalPicker, maxClipDurationMs, mode }
 *   "recording_prepare"        { playerId, playerName, durationMs, serverTimestamp }
 *   "recording_turn"           { playerId, playerName, durationMs, serverTimestamp, maxClipDurationMs, mode }
 *   "recording_submitted"      { playerId }
 *   "recording_rejected"       { reason }                                  (to the recorder)
 *   "playback_entry"           { playerId, playerName, gifUrl, gifLabel, audioBase64?, audioClipPath?, audioMimeType?, audioDurationMs, introDurationMs, postDurationMs }
 *   "playback_done"            {}
 *   "voting_start"             { durationMs, entries, serverTimestamp, totalVoters, voterIds }
 *   "vote_confirmed"           { targetId }                                (to the voter)
 *   "vote_rejected"            { reason }                                  (to the voter)
 *   "vote_count_update"        { votesIn, totalVoters }
 *   "round_result"             { winner, scores, entries, category }
 *   "round_skipped"            { reason }
 *
 * Client messages ← players:
 *   { action: "select_category", category }
 *   { action: "select_gif", gifUrl }            (label is taken from the server's own search results)
 *   { action: "search_gifs", query }
 *   { action: "submit_recording", audioBase64, durationSecs, mimeType? }
 *   { action: "vote", targetId }
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededRng } from "../../utils/rng";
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

// ── Constants ─────────────────────────────────────────────────────────────────

/** Time for the chosen player to pick a category (ms). */
const CATEGORY_SELECTION_DURATION_MS = 30_000;
/** Reveal animation delay after category chosen (ms). */
const CATEGORY_REVEAL_DELAY_MS = 3_000;
/** Time for all players to browse and select a GIF (ms). */
const GIF_SELECTION_DURATION_MS = 120_000;
/** M12: attempts + backoff for the initial GIF search. */
const GIF_INITIAL_SEARCH_RETRIES = 3;
const GIF_INITIAL_SEARCH_RETRY_DELAY_MS = 1_000;
/** M12: short selection grace when the initial pool is empty (API down). */
const GIF_SELECTION_EMPTY_POOL_GRACE_MS = 5_000;
/** Time each player has to record their audio (ms). */
const RECORDING_DURATION_MS = 60_000;
/** Warning before a player's recording turn starts (ms). */
const RECORDING_PREPARE_MS = 5_000;
/** Small breather between recording turns (ms). */
const RECORDING_TURN_BREAK_MS = 2_500;
/** Max length of a single submitted audio clip (ms). */
const MAX_RECORDING_CLIP_MS = 10_000;
/** Silent GIF intro before the audio starts (ms). */
const PLAYBACK_INTRO_MS = 5_000;
/** Pause after each playback entry finishes (ms). */
const PLAYBACK_POST_ENTRY_MS = 5_000;
/** Voting duration (ms). */
const VOTING_DURATION_MS = 30_000;
/** Results display (ms). */
const RESULTS_DISPLAY_MS = 8_000;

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

/** Display info for each category. */
export interface CategoryInfo {
  id: GifCategory;
  name: string;
  icon: string;
  description: string;
}

type AudioOverlayMode = "randomized" | "record_own";

const CATEGORIES: CategoryInfo[] = [
  { id: "evil_laughs", name: "Evil Laughs", icon: "devil", description: "Villains, evil schemes, and maniacal laughter" },
  { id: "animals", name: "Animals", icon: "paw", description: "Cats, dogs, birds, and wild creatures" },
  { id: "vehicles", name: "Vehicles", icon: "car", description: "Cars, planes, boats, and things that go vroom" },
  { id: "yells", name: "Yells & Screams", icon: "megaphone", description: "Shouting, screaming, and dramatic reactions" },
  { id: "dance", name: "Dance & Music", icon: "music", description: "Dancing, grooving, and musical moments" },
  { id: "sports", name: "Sports", icon: "trophy", description: "Athletic feats, celebrations, and epic fails" },
  { id: "any", name: "Anything Goes", icon: "shuffle", description: "A wild mix from every category" },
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
}

/**
 * Search the Klipy API. Never throws: any failure (no key, HTTP error, bad
 * JSON, timeout) resolves to `{ ok: false, gifs: [] }`. Titles and URLs are
 * sanitised here so nothing untrusted from the API reaches clients (G26-3).
 */
export async function searchKlipyGifs(query: string): Promise<GifSearchResult> {
  const apiKey = process.env.KLIPY_API_KEY;
  if (!apiKey) {
    console.warn(`[AudioOverlay] KLIPY_API_KEY is not set — cannot search GIFs`);
    return { ok: false, gifs: [] };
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
  scores: Record<string, number>;
  category: string;
  entries: {
    playerId: string;
    playerName: string;
    gifUrl: string;
    gifLabel: string;
    voteCount: number;
  }[];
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
  playerId: string;
  playerName: string;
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
  finalResults: RoundResults | null;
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
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class AudioOverlayGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = 1;
  static override minRounds = 1;
  static override maxRounds = 1;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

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
  /** GIF search backend (a field so tests can stub the network). */
  private gifSearch: (query: string) => Promise<GifSearchResult> = searchKlipyGifs;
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

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  /** GX-06: never touches `score` — the room keeps playlist totals. */
  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
  }

  /**
   * The entire game runs as a single "round" since the flow
   * (category → select → record → playback → vote) is one continuous session.
   */
  protected override async runRound(round: number): Promise<void> {
    // GX-03 / GX-05: forget the previous (e.g. practice) round synchronously,
    // before the first await, so a sync request can't replay it and a skipped
    // round can't re-score the old session.
    this._resetRoundState();

    const players = this._recordingEligiblePlayers();
    const mode = this.currentMode();
    if (players.length < 2) {
      this._skipRound("Need at least 2 microphone-ready players");
      return;
    }

    const rng = this._createSessionRng(round, players.map((player) => player.id));

    // Pick a random player to choose the category
    const chooser = players[this._randomIndex(players.length, rng)];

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
    };
    const session = this.session;
    const isLive = () => this.session === session && !this.isCancelled();

    // ── Phase 0: Category Selection ─────────────────────────────────────
    // M21: cache every one-shot phase broadcast so a mid-phase refresh gets a
    // re-send instead of sitting on "waiting".
    this._broadcastPhase("category_selection_start", {
      chooserId: chooser.id,
      chooserName: chooser.name,
      categories: CATEGORIES,
      durationMs: CATEGORY_SELECTION_DURATION_MS,
      serverTimestamp: Date.now(),
    });

    await this._waitForCategoryOrTimeout(CATEGORY_SELECTION_DURATION_MS);
    if (!isLive()) return; // Room disposed during wait

    // Auto-pick random category if chooser didn't pick
    if (!session.chosenCategory) {
      // Pick a random non-"any" category for variety
      const pickable = CATEGORIES.filter((c) => c.id !== "any");
      const auto = pickable[this._randomIndex(pickable.length, session.rng)];
      session.chosenCategory = auto.id;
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
    // Auto-search with the category's search term to give players initial results.
    // M12: retry the initial search so a transient Klipy failure doesn't hand
    // players an empty grid, and short-circuit the wait when nothing loads so
    // the round doesn't dead-wait the full 120s selection window.
    const searchTerm = CATEGORY_SEARCH_TERMS[session.chosenCategory] ?? CATEGORY_SEARCH_TERMS["any"];
    let initialGifs: GifEntry[] = [];
    for (let attempt = 0; attempt < GIF_INITIAL_SEARCH_RETRIES && initialGifs.length === 0; attempt++) {
      const result = await this._safeGifSearch(searchTerm);
      if (!isLive()) return; // Room disposed during API call
      initialGifs = this._registerAllowedGifs(session, result.gifs);
      if (result.ok) this._cacheGifSearch(session, searchTerm, initialGifs);
      if (initialGifs.length === 0 && attempt < GIF_INITIAL_SEARCH_RETRIES - 1) {
        await this.delay(GIF_INITIAL_SEARCH_RETRY_DELAY_MS);
        if (!isLive()) return;
      }
    }

    // When the initial pool is empty, keep the selection phase short so a
    // down GIF API can't stall the round — players still have a few seconds
    // for their own searches before we auto-assign / skip.
    const selectionTimeoutMs =
      initialGifs.length === 0 ? GIF_SELECTION_EMPTY_POOL_GRACE_MS : GIF_SELECTION_DURATION_MS;

    // Reset ready flags for selection tracking
    for (const p of players) {
      p.isReady = false;
    }

    session.stage = "gif_selection";
    this._broadcastPhase("gif_selection_start", {
      gifs: initialGifs,
      category: chosenCategoryInfo,
      searchTerm,
      durationMs: selectionTimeoutMs,
      serverTimestamp: Date.now(),
      totalSelectors: players.length,
    });

    await this._waitForAllSelectionsOrTimeout(selectionTimeoutMs);
    if (!isLive()) return; // Room disposed during wait

    // G26-3: searching / picking is over — stop answering (and paying for)
    // GIF searches for the rest of the round.
    session.stage = "recording";
    this._clearGifSearchStates();

    // Auto-assign a random GIF to anyone who didn't pick
    // Use all allowed GIF URLs (initial results + any search results)
    const allAllowed = [...session.allowedGifs.keys()];

    // M12: with zero GIFs loaded there is nothing to play — skip the round
    // with a clear reason instead of grinding through a GIF-less round.
    if (allAllowed.length === 0) {
      this._skipRound("Couldn't load any GIFs — check the Klipy API key.");
      return;
    }

    for (const p of players) {
      if (!session.selections.has(p.id) && this.isPlayerActive(p)) {
        const randomUrl = allAllowed[this._randomIndex(allAllowed.length, session.rng)];
        session.selections.set(p.id, {
          playerId: p.id,
          playerName: p.name,
          gifUrl: randomUrl,
          gifLabel: session.allowedGifs.get(randomUrl) ?? DEFAULT_GIF_LABEL,
        });
      }
    }

    // ── Phase 2: Redistribution ─────────────────────────────────────────
    this._redistributeGifs();
    if (!isLive()) return;

    // ── Phase 3: Sequential Recording ───────────────────────────────────
    // Re-read the order each turn: a reconnect re-keys it in place (GX-08).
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

      this._broadcastPhase("recording_prepare", {
        playerId: assignment.playerId,
        playerName: assignment.playerName,
        durationMs: RECORDING_PREPARE_MS,
        serverTimestamp: Date.now(),
      });

      await this.delay(RECORDING_PREPARE_MS);
      if (!isLive()) return;

      this._broadcastPhase("recording_turn", {
        playerId: assignment.playerId,
        playerName: assignment.playerName,
        durationMs: RECORDING_DURATION_MS,
        serverTimestamp: Date.now(),
        maxClipDurationMs: MAX_RECORDING_CLIP_MS,
        mode,
      });

      // Wait for recording submission or timeout. Read the id from the
      // assignment: a reconnect during the prepare window re-keys it.
      await this._waitForRecordingOrTimeout(assignment.playerId, RECORDING_DURATION_MS);
      if (!isLive()) return;

      await this.delay(RECORDING_TURN_BREAK_MS);
    }

    if (!isLive()) return; // Room disposed during recordings

    // ── Phase 4: TV Playback ────────────────────────────────────────────
    session.stage = "playback";
    const assignments = this._playableAssignments();

    for (const entry of assignments) {
      if (!isLive()) return;
      const audioDurationMs = Math.min(
        MAX_RECORDING_CLIP_MS,
        Math.max(250, Math.round((entry.audioDurationSecs || MAX_RECORDING_CLIP_MS / 1000) * 1000)),
      );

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

    // M28: once playback is over the clips aren't needed — drop the in-memory
    // base64 so ~45–90 MB/room isn't held for the rest of the round. (When the
    // object store is on, the store copies are cleaned up at teardown.)
    // G26-1: `hasAudio` keeps these entries votable and scoreable.
    for (const assignment of session.assignments.values()) {
      assignment.audioBase64 = "";
    }

    // ── Phase 5: Voting ─────────────────────────────────────────────────
    const eligibleVoters = this._eligibleVotersForEntries(assignments);
    session.votingEligibleVoterIds = new Set(
      eligibleVoters.map((player) => player.id),
    );

    if (assignments.length >= 2 && eligibleVoters.length > 0) {
      session.stage = "voting";
      this._broadcastPhase("voting_start", {
        durationMs: VOTING_DURATION_MS,
        serverTimestamp: Date.now(),
        totalVoters: eligibleVoters.length,
        // G26-2: phones not in this list show a spectator view instead of
        // vote buttons that would be rejected.
        voterIds: eligibleVoters.map((player) => player.id),
        entries: assignments.map((a) => ({
          playerId: a.playerId,
          playerName: a.playerName,
          gifUrl: a.gifUrl,
          gifLabel: a.gifLabel,
        })),
      });

      await this._waitForAllVotesOrTimeout(VOTING_DURATION_MS);
    }

    if (!isLive()) return;
    session.stage = "results";
    session.votingEligibleVoterIds.clear();

    // ── Phase 6: Results ────────────────────────────────────────────────
    // `scoreRound` applies exactly what is shown here.
    const results = this._computeResults();
    session.finalResults = results;
    this._broadcastPhase("round_result", results);
    await this.delay(RESULTS_DISPLAY_MS);
  }

  protected override scoreRound(_round: number): void {
    const results = this.session?.finalResults;
    if (!results) return;
    for (const [playerId, points] of Object.entries(results.scores)) {
      const player = this.room.state.players.get(playerId);
      if (player && points > 0) {
        player.score += points;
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
        this._handleVote(client, input.targetId);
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
  override sendRoundStateSync(client: Client): void {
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

    client.send(snapshot.type, isDisplay ? this._displaySyncPayload(snapshot) : snapshot.payload);

    if (!session) return;
    switch (snapshot.type) {
      case "gif_selection_start": {
        client.send("gif_selection_update", {
          submitted: session.selections.size,
          total: this._recordingEligiblePlayers().length,
        });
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
        if (vote) client.send("vote_confirmed", { targetId: vote });
        break;
      }
    }
  }

  /**
   * A permanently-dropped player can never respond again. Without this, a
   * dropped recorder's turn waited the full RECORDING_DURATION_MS + 6s grace
   * for a submission that never arrives (stalling the whole room), and a
   * dropped category chooser burned the full 30s window.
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

    // Clean them out of the session maps. Future waits (GIF selection,
    // voting) re-derive eligibility from active players, so this mostly keeps
    // the maps honest.
    session.selections.delete(sessionId);
    session.assignments.delete(sessionId);
    session.votes.delete(sessionId);
    session.votingEligibleVoterIds.delete(sessionId);
    // recordingOrder is left intact: removing an entry would shift
    // `currentRecorderIndex` onto the wrong player. The turn loop skips ids
    // with no assignment / no longer active.

    // Their entry won't be played back, so votes cast against it are void.
    for (const [voterId, targetId] of [...session.votes.entries()]) {
      if (targetId === sessionId) session.votes.delete(voterId);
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
  private _displaySyncPayload(snapshot: RoundSyncSnapshot): unknown {
    if (snapshot.viewPayload === undefined) return snapshot.payload;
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
    // Validate category
    const valid = CATEGORIES.find((c) => c.id === category);
    if (!valid) return;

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

    // Already selected? Overwrite (let them change their mind)
    session.selections.set(sessionId, {
      playerId: sessionId,
      playerName: player.name,
      gifUrl,
      gifLabel: label,
    });
    player.isReady = true;

    this.send(sessionId, "gif_selection_confirmed", { gifUrl });

    // Broadcast progress
    this.broadcast("gif_selection_update", {
      submitted: session.selections.size,
      total: this._recordingEligiblePlayers().length,
    });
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
      reply({ gifs: cached, query: q });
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
      state.timer = setTimeout(() => {
        state.timer = null;
        if (this.gifSearchStates.get(sessionId) === state) this._pumpGifSearch(sessionId);
      }, waitMs);
      this._extraTimeouts.push(state.timer);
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

    const gifs = this._registerAllowedGifs(session, result.gifs);
    if (result.ok) this._cacheGifSearch(session, query, gifs);

    if (session.stage !== "gif_selection") {
      this.send(sessionId, "gif_search_results", { gifs: [], query, error: "search_closed" });
      return;
    }
    this.send(
      sessionId,
      "gif_search_results",
      result.ok ? { gifs, query } : { gifs: [], query, error: "search_failed" },
    );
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
      if (!gif || !isSafeGifUrl(gif.url)) continue;
      const label = session.allowedGifs.get(gif.url) ?? sanitizeGifLabel(gif.label);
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
      this.send(sessionId, "vote_confirmed", { targetId: existingVote });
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
    this.send(sessionId, "vote_confirmed", { targetId });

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
      if (session) {
        session.categoryResolve = resolve;
      }
      const fallback = setTimeout(() => {
        // GX-05: only clear OUR resolver — a stale fallback must never null
        // a later round's category wait.
        if (session && session.categoryResolve === resolve) {
          session.categoryResolve = null;
        }
        resolve();
      }, timeoutMs);
      this._extraTimeouts.push(fallback);
    });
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

      let turnToken = -1;
      if (this.session) {
        turnToken = this.session.nextRecordingTurnToken + 1;
        this.session.nextRecordingTurnToken = turnToken;
        this.session.recordingWait = {
          playerId,
          turnToken,
          resolve,
        };
      }

      const fallback = setTimeout(() => {
        const recordingWait = this.session?.recordingWait;
        if (
          this.session &&
          recordingWait &&
          recordingWait.turnToken === turnToken &&
          recordingWait.resolve === resolve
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
        const eligibleVoterIds = this._currentVotingEligibleVoterIds();
        const allVoted = eligibleVoterIds.every((playerId) =>
          this.session?.votes.has(playerId),
        );
        if (allVoted) {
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
      playerName: entry.playerName,
      gifUrl: entry.gifUrl,
      gifLabel: entry.gifLabel,
      audioDurationMs,
      introDurationMs: PLAYBACK_INTRO_MS,
      postDurationMs: PLAYBACK_POST_ENTRY_MS,
    };
    const viewScreen: PlaybackViewPayload = { ...common };
    if (entry.audioClipId) {
      viewScreen.audioClipPath = buildAudioOverlayClipProxyPath(entry.audioClipId);
    } else if (entry.audioBase64) {
      viewScreen.audioBase64 = entry.audioBase64;
    }
    if (viewScreen.audioClipPath || viewScreen.audioBase64) {
      // G26-4: tell the TV the real container instead of assuming WebM.
      viewScreen.audioMimeType = entry.audioMimeType ?? DEFAULT_AUDIO_MIME_TYPE;
    }
    return { viewScreen, player: common };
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

  private _createSessionRng(round: number, playerIds: string[]): () => number {
    const seedSource = `${this.room.roomId}:${round}:${Date.now()}:${playerIds.sort().join(",")}`;
    let seed = 2166136261;
    for (let i = 0; i < seedSource.length; i++) {
      seed ^= seedSource.charCodeAt(i);
      seed = Math.imul(seed, 16777619);
    }
    return seededRng(seed >>> 0);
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
