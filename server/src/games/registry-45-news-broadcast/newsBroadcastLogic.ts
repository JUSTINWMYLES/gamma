import { seededShuffle } from "../../utils/rng";
import {
  getStockClip,
  searchStockClips,
  STOCK_CLIPS,
} from "../registry-26-audio-overlay/stockClips";

export const MIN_PLAYERS = 2;
export const MAX_PLAYERS = 12;

export const HEADLINE_SUBMISSION_DURATION_MS = 75_000;
export const ASSIGNMENT_REVEAL_DURATION_MS = 5_000;
export const SCRIPT_VOICE_DURATION_MS = 120_000;
export const GIF_SELECTION_DURATION_MS = 120_000;
export const LOGO_CREATION_DURATION_MS = 135_000;
// M38: capped the buffering and per-segment waits so a queued-but-never-ready
// TTS job can't leave the TV on "Up Next" for a full minute per segment.
// Shortening the cap trades a bit more captions-only fallback for much less
// dead air.
export const BUFFERING_MAX_WAIT_MS = 40_000;
export const PRESENTATION_PREPARE_MS = 2_000;
export const PRESENTATION_END_HOLD_MS = 4_000;
export const PRESENTATION_EXTRA_WAIT_MS = 20_000;
export const VOTING_DURATION_MS = 35_000;
export const RESULTS_DISPLAY_MS = 8_000;
/** Voting window scaled by broadcast count: clamp(35s, 15s + broadcastCount * 4s, 70s). */
export function votingDurationMsFor(broadcastCount: number): number {
  const count = Number.isFinite(broadcastCount) ? Math.max(0, Math.floor(broadcastCount)) : 0;
  return Math.min(70, Math.max(35, 15 + count * 4)) * 1000;
}
/** A captions-only segment (no TTS audio) is on screen for its estimated
 * read-out time (headline + script), clamped to this window. */
export const CAPTIONS_ONLY_MIN_MS = 5_000;
export const CAPTIONS_ONLY_MAX_MS = 14_000;
/**
 * "Last call": when everyone but one producer has turned a creative stage
 * in (rooms of 3+), the time left is cut to this, so one wandering guest
 * doesn't hold the room for the whole stage.
 */
export const LAST_CALL_MS = 30_000;
export const LAST_CALL_MIN_PLAYERS = 3;

export const MIN_HEADLINE_LENGTH = 12;
export const MAX_HEADLINE_LENGTH = 90;
export const MAX_SCRIPT_LENGTH = 150;
export const MAX_SPOKEN_DURATION_MS = 20_000;

export const PARTICIPATION_POINTS = 25;
export const VOTE_RECEIVED_POINTS = 50;
export const WINNER_BONUS = 100;

export const DEFAULT_VOICE_PRESET_ID = "anchor_classic_a";

export const FALLBACK_VOICE_OPTIONS: VoiceOption[] = [
  {
    id: "anchor_classic_a",
    label: "Classic Anchor",
    tone: "Formal nightly news",
    source: "builtin",
    available: true,
  },
  {
    id: "anchor_classic_b",
    label: "Veteran Anchor",
    tone: "Older and steady",
    source: "builtin",
    available: true,
  },
  {
    id: "anchor_local_fast",
    label: "Local Reporter",
    tone: "Fast and energetic",
    source: "voice_pack",
    available: false,
    placeholder: true,
    availabilityReason: "Voice pack coming soon",
  },
];

export interface NormalizedMediaEntry {
  provider: string;
  providerAssetId: string;
  label: string;
  previewUrl: string;
  playbackUrl: string;
  fallbackImageUrl: string;
  mimeType: string;
  width?: number;
  height?: number;
  durationMs?: number;
}

export interface HeadlineSubmission {
  playerId: string;
  headline: string;
  submittedAt: number;
  /** "submitted" (pressed Submit), "draft" (typed, filed at the deadline) or
   * "wire" (the player wrote nothing: a stand-in from the newsroom pool). */
  source?: "submitted" | "draft" | "wire";
}

/** The parts of a segment the newsroom can file for a producer at a deadline. */
export type SegmentPart = "script" | "visual" | "logo";

export interface BroadcastSubmission {
  playerId: string;
  playerName: string;
  assignedHeadline: string;
  script: string;
  spokenText: string;
  voicePresetId: string;
  voiceLabel: string;
  selectedMedia: NormalizedMediaEntry;
  logoDesign: string;
  estimatedSpeechMs: number;
  submittedAt: number;
  ttsJobId?: string;
  ttsPriority?: TTSJobPriority;
  ttsStatus?: string;
  audioDurationMs?: number;
  audioMimeType?: string;
  /** Words of `spokenText` that belong to the headline (the anchor reads the
   * headline first): the TV paces its lower third and captions with it. */
  headlineWordCount?: number;
  /** Parts filed from the producer's unsubmitted draft at the deadline. */
  autoFiled?: SegmentPart[];
  /** Parts the producer left empty: the newsroom filled in a stand-in. */
  standIns?: SegmentPart[];
}

export type TTSJobPriority = "blocker" | "next" | "background";

export interface BroadcastResult extends BroadcastSubmission {
  voteCount: number;
  isWinner: boolean;
}

export interface VoiceOption {
  id: string;
  label: string;
  tone: string;
  source?: string;
  available: boolean;
  placeholder?: boolean;
  availabilityReason?: string;
}

export const FALLBACK_MEDIA_ENTRY: NormalizedMediaEntry = {
  provider: "gamma_builtin",
  providerAssetId: "news-broadcast-default-frame",
  label: "Technical Difficulties",
  previewUrl: "/news-broadcast-default-frame.svg",
  playbackUrl: "",
  fallbackImageUrl: "/news-broadcast-default-frame.svg",
  mimeType: "image/svg+xml",
  width: 1280,
  height: 720,
};

const FALLBACK_HEADLINES = [
  "Town council baffled by mysterious fountain of orange juice",
  "Local raccoon elected employee of the month by mistake",
  "Meteorologist insists tiny umbrella saved entire neighborhood",
  "Mayor denies rumors of secret alpaca emergency task force",
  "Breaking: sandwich declared legally suspicious at county fair",
  "City zoo blames escaped penguins for commuter rail slowdown",
  "Witnesses report dramatic standoff between leaf blower and birthday cake",
  "Officials investigate why every traffic cone now points at Greg",
];

function normalizeText(value: string, maxLength: number): string {
  return value.replace(/\s+/g, " ").trim().slice(0, maxLength);
}

function ensureSentence(text: string): string {
  if (!text) return text;
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

export function normalizeHeadline(value: string): string | null {
  const normalized = normalizeText(value, MAX_HEADLINE_LENGTH);
  if (normalized.length < MIN_HEADLINE_LENGTH) return null;
  const wordCount = normalized.split(/\s+/).filter(Boolean).length;
  if (wordCount < 2) return null;
  return normalized;
}

export function normalizeScript(value: string): string | null {
  const normalized = normalizeText(value, MAX_SCRIPT_LENGTH);
  return normalized.length > 0 ? normalized : null;
}

export function normalizeSpokenText(value: string): string {
  const normalized = value
    .replace(/[\u{1F300}-\u{1FAFF}]/gu, "")
    .replace(/\s+/g, " ")
    .replace(/([!?.,])\1+/g, "$1")
    .trim();
  return ensureSentence(normalized);
}

export function buildSpokenText(headline: string, script: string): string {
  return normalizeSpokenText(`${ensureSentence(headline)} ${ensureSentence(script)}`);
}

export function estimateSpeechMs(text: string): number {
  return estimateSpeechMsFromNormalizedText(normalizeSpokenText(text));
}

export function estimateSpeechMsFromNormalizedText(normalizedText: string): number {
  const words = normalizedText.split(/\s+/).filter(Boolean).length;
  const punctuationBonus = (normalizedText.match(/[,.!?]/g) ?? []).length * 120;
  return Math.max(3_000, Math.round(words * 380 + punctuationBonus + 900));
}

export function validateSpokenTextWithinBudget(text: string): boolean {
  return estimateSpeechMs(text) <= MAX_SPOKEN_DURATION_MS;
}

export function pickFallbackHeadline(index: number, seed: number): string {
  const shuffled = seededShuffle(FALLBACK_HEADLINES, seed);
  return shuffled[index % shuffled.length] ?? FALLBACK_HEADLINES[0];
}

/**
 * Stand-in scripts for a producer who wrote nothing at all. They never repeat
 * the headline: the anchor reads the headline first anyway
 * (`buildSpokenText`), so a stand-in that began with it was read twice.
 */
const FALLBACK_SCRIPTS = [
  "Witnesses say the situation escalated quickly, and officials promise a full update after the commercial break.",
  "Our reporter on the scene was unavailable for comment, mostly because they were also confused.",
  "Experts are baffled. Neighbors are thrilled. Nobody has been able to explain any of it.",
  "We are still waiting on the details, but sources describe the scene as deeply unusual.",
  "Authorities urge everyone to remain calm, and to stop sending us photos of it.",
];

export function buildFallbackScript(pick = 0, seed = 0): string {
  const shuffled = seededShuffle(FALLBACK_SCRIPTS, seed);
  const index = Math.abs(Math.trunc(pick)) % shuffled.length;
  return normalizeText(shuffled[index] ?? FALLBACK_SCRIPTS[0], MAX_SCRIPT_LENGTH);
}

/** How many words of the spoken text the headline takes (see buildSpokenText). */
export function countHeadlineWords(headline: string, spokenText: string): number {
  const headlineWords = normalizeSpokenText(headline).split(/\s+/).filter(Boolean).length;
  const spokenWords = spokenText.split(/\s+/).filter(Boolean).length;
  return Math.min(headlineWords, spokenWords);
}

/** On-screen time of a captions-only segment (no TTS audio). */
export function captionsOnlyDurationMs(estimatedSpeechMs: number): number {
  const estimate = Number.isFinite(estimatedSpeechMs) ? estimatedSpeechMs : CAPTIONS_ONLY_MIN_MS;
  return Math.min(CAPTIONS_ONLY_MAX_MS, Math.max(CAPTIONS_ONLY_MIN_MS, Math.round(estimate)));
}

export function trimTextToSpeechBudget(text: string): string {
  const words = normalizeSpokenText(text).split(/\s+/).filter(Boolean);
  let candidate = words.join(" ");
  while (words.length > 1 && estimateSpeechMsFromNormalizedText(ensureSentence(candidate)) > MAX_SPOKEN_DURATION_MS) {
    words.pop();
    candidate = words.join(" ");
  }
  return ensureSentence(candidate);
}

export function haveAllExpectedPlayersResponded(
  responded: Set<string>,
  expectedPlayerIds: string[],
): boolean {
  return expectedPlayerIds.every((playerId) => responded.has(playerId));
}

export function createHeadlineAssignments(playerIds: string[], seed: number): Map<string, string> {
  if (playerIds.length < 2) return new Map();
  const shuffled = seededShuffle([...playerIds], seed);
  const assignments = new Map<string, string>();
  for (let i = 0; i < shuffled.length; i++) {
    assignments.set(shuffled[i], shuffled[(i + 1) % shuffled.length]);
  }
  return assignments;
}

export function createPresentationOrder(playerIds: string[], seed: number): string[] {
  return seededShuffle([...playerIds], seed);
}

export function tallyBroadcastVotes(submissions: BroadcastSubmission[], votes: Map<string, string>): BroadcastResult[] {
  const counts = new Map<string, number>();
  for (const submission of submissions) {
    counts.set(submission.playerId, 0);
  }
  for (const targetId of votes.values()) {
    if (counts.has(targetId)) {
      counts.set(targetId, (counts.get(targetId) ?? 0) + 1);
    }
  }
  const highestVoteCount = Math.max(0, ...counts.values());
  return submissions
    .map((submission) => ({
      ...submission,
      voteCount: counts.get(submission.playerId) ?? 0,
      isWinner: highestVoteCount > 0 && (counts.get(submission.playerId) ?? 0) === highestVoteCount,
    }))
    .sort((a, b) => {
      if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
      return a.submittedAt - b.submittedAt;
    });
}

export function computeRoundPoints(results: BroadcastResult[]): Map<string, number> {
  const scores = new Map<string, number>();
  for (const result of results) {
    let points = PARTICIPATION_POINTS + result.voteCount * VOTE_RECEIVED_POINTS;
    if (result.isWinner) points += WINNER_BONUS;
    scores.set(result.playerId, points);
  }
  return scores;
}

/**
 * Accept a media URL only if it is http(s) or a site-relative URL (S20).
 * `previewUrl`/`playbackUrl`/`fallbackImageUrl` are rendered on TV/phone
 * clients, so a crafted `javascript:`/`data:`/`file:` URL is a stored-XSS
 * surface. Empty/whitespace values pass through (allowed to be absent); a
 * non-string or disallowed scheme collapses to "" so the entry is rejected
 * downstream if it was the only URL.
 */
export function safeMediaUrl(value: unknown): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim().slice(0, 500);
  if (trimmed === "") return "";
  // Allow relative URLs (no scheme) and protocol-relative `//host`.
  if (/^[/#]/.test(trimmed) || !/:/.test(trimmed.split(/[/?#]/)[0] ?? "")) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return trimmed;
  } catch {
    /* not a valid absolute URL — fall through to reject */
  }
  return "";
}

export function normalizeMediaEntry(value: unknown): NormalizedMediaEntry | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const provider = typeof raw.provider === "string" ? raw.provider.trim().slice(0, 40) : "";
  const providerAssetId = typeof raw.providerAssetId === "string" ? raw.providerAssetId.trim().slice(0, 100) : "";
  const label = typeof raw.label === "string" ? raw.label.trim().slice(0, 120) : "";
  const previewUrl = safeMediaUrl(raw.previewUrl);
  const playbackUrl = safeMediaUrl(raw.playbackUrl);
  const fallbackImageUrl = safeMediaUrl(raw.fallbackImageUrl);
  const mimeType = typeof raw.mimeType === "string" ? raw.mimeType.trim().slice(0, 120) : "";

  if (!provider || !providerAssetId || !label) return null;
  if (!previewUrl && !playbackUrl && !fallbackImageUrl) return null;

  const width = typeof raw.width === "number" && Number.isFinite(raw.width) ? raw.width : undefined;
  const height = typeof raw.height === "number" && Number.isFinite(raw.height) ? raw.height : undefined;
  const durationMs = typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) ? raw.durationMs : undefined;

  return {
    provider,
    providerAssetId,
    label,
    previewUrl,
    playbackUrl,
    fallbackImageUrl,
    mimeType,
    width,
    height,
    durationMs,
  };
}

// ── Stock clips (no GIF service needed) ────────────────────────────────────
//
// The built-in animated stock clips Audio Overlay draws in SVG
// (`registry-26-audio-overlay/stockClips.ts`, client
// `games/shared/stockClips/`). Offered in the visual stage alongside (or, with
// no `KLIPY_API_KEY`, instead of) GIF search, so the stage can always be
// finished. A stock clip travels as a normal media entry; clients see the
// provider and draw `<StockClip id={providerAssetId}>`. Its
// `fallbackImageUrl` is the stock frame, for anything that can't draw it.

export const STOCK_MEDIA_PROVIDER = "gamma_stock";
export const STOCK_MEDIA_MIME_TYPE = "application/x-gamma-stock-clip";

export function stockMediaEntry(id: string): NormalizedMediaEntry | null {
  const clip = getStockClip(id);
  if (!clip) return null;
  return {
    provider: STOCK_MEDIA_PROVIDER,
    providerAssetId: clip.id,
    label: clip.label,
    previewUrl: "",
    playbackUrl: "",
    fallbackImageUrl: FALLBACK_MEDIA_ENTRY.previewUrl,
    mimeType: STOCK_MEDIA_MIME_TYPE,
    width: 1600,
    height: 1000,
  };
}

/** Every stock clip, in catalogue order. */
export function stockMediaCatalogue(): NormalizedMediaEntry[] {
  return STOCK_CLIPS
    .map((clip) => stockMediaEntry(clip.id))
    .filter((entry): entry is NormalizedMediaEntry => entry !== null);
}

/** Keyword search over the stock clips (best matches first; [] for none). */
export function searchStockMedia(query: string): NormalizedMediaEntry[] {
  return searchStockClips(query)
    .map((clip) => stockMediaEntry(clip.url))
    .filter((entry): entry is NormalizedMediaEntry => entry !== null);
}

/** Stable identity of a media pick: provider + provider asset id. */
export function mediaSelectionKey(media: Pick<NormalizedMediaEntry, "provider" | "providerAssetId">): string {
  return `${media.provider}\u0000${media.providerAssetId}`;
}

/**
 * G45-3: resolve a client-supplied media pick to the SERVER's own copy of
 * that entry, or null when the server never offered it. The previous
 * `isAllowedMediaSelection` trusted the client's URLs: claiming the
 * `gamma_builtin` provider id (with arbitrary URLs), or pairing one
 * allowlisted URL with arbitrary others, put any image/video on the TV.
 * Returning the canonical entry means client-sent URLs are never used.
 */
export function resolveAllowedMedia(
  media: Pick<NormalizedMediaEntry, "provider" | "providerAssetId"> | null | undefined,
  allowedMedia: ReadonlyMap<string, NormalizedMediaEntry>,
): NormalizedMediaEntry | null {
  if (!media) return null;
  if (media.provider === FALLBACK_MEDIA_ENTRY.provider && media.providerAssetId === FALLBACK_MEDIA_ENTRY.providerAssetId) {
    return { ...FALLBACK_MEDIA_ENTRY };
  }
  // Stock clips are always on offer; rebuilt from the catalogue, never from
  // the client's copy.
  if (media.provider === STOCK_MEDIA_PROVIDER) return stockMediaEntry(media.providerAssetId);
  const known = allowedMedia.get(mediaSelectionKey(media));
  return known ? { ...known } : null;
}

export function toPublicVoiceOption(value: unknown): VoiceOption | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const label = typeof raw.label === "string" ? raw.label.trim() : id;
  const tone = typeof raw.tone === "string" ? raw.tone.trim() : "";
  if (!id || !label) return null;
  return {
    id,
    label,
    tone,
    source: typeof raw.source === "string" ? raw.source : undefined,
    available: Boolean(raw.available),
    placeholder: Boolean(raw.placeholder),
    availabilityReason: typeof raw.availabilityReason === "string" ? raw.availabilityReason : undefined,
  };
}
