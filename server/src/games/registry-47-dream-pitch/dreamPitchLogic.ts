/**
 * server/src/games/registry-47-dream-pitch/dreamPitchLogic.ts
 *
 * Pure helpers, constants, validation, category pool, and scoring for
 * Dream Pitch (`registry-47-dream-pitch`).
 *
 * Reuses existing Gamma tooling:
 *  - Location validation & stock locations from `registry-46-street-match/streetMatchLogic`
 *  - Media normalization & stock clips from `registry-45-news-broadcast/newsBroadcastLogic`
 *    and `registry-26-audio-overlay/stockClips`
 */

import { seededShuffle } from "../../utils/rng";
import {
  STOCK_LOCATIONS,
  pickFallbackStockSpot,
  validateSpotInput,
  type StreetSpot,
} from "../registry-46-street-match/streetMatchLogic";
import {
  FALLBACK_MEDIA_ENTRY,
  normalizeMediaEntry,
  resolveAllowedMedia,
  stockMediaCatalogue,
  type NormalizedMediaEntry,
} from "../registry-45-news-broadcast/newsBroadcastLogic";

// ── Constants ────────────────────────────────────────────────────────────────

export const MIN_PLAYERS = 3;
export const MAX_PLAYERS = 10;

export const CATEGORY_MIN_LEN = 3;
export const CATEGORY_MAX_LEN = 60;
export const MAX_OUTFIT_DESIGN_LENGTH = 20_000;

export const CATEGORY_PHASE_MS = 40_000;
export const CATEGORY_REVEAL_MS = 2_800;
export const BUILD_MIN_SECS = 90;
export const BUILD_MAX_SECS = 300;
export const BUILD_DEFAULT_SECS = 180;
export const PITCH_MAX_DURATION_MS = 90_000;
export const VOTING_DURATION_MS = 35_000;
export const RESULTS_DISPLAY_MS = 8_000;

export const PARTICIPATION_POINTS = 25;
export const VOTE_RECEIVED_POINTS = 50;
export const WINNER_BONUS = 100;

export const PITCH_STEPS = ["location", "activity", "outfit", "recap"] as const;
export type PitchStep = (typeof PITCH_STEPS)[number];

export const REACTION_KINDS = ["clap", "fire", "laugh", "mindblown"] as const;
export type ReactionKind = (typeof REACTION_KINDS)[number];
export const REACTION_COOLDOWN_MS = 800;

// ── Curated Event Categories ─────────────────────────────────────────────────

export const EVENT_CATEGORIES: readonly string[] = [
  "Ideal First Date",
  "Best Vacation Ever",
  "Ultimate Birthday Party",
  "Dream Wedding",
  "Best Weekend Getaway",
  "Wildest Bachelor / Bachelorette Party",
  "Perfect Sunday Afternoon",
  "Unforgettable Road Trip",
  "Greatest New Year's Eve",
  "Best Girls' / Guys' Night Out",
  "Ultimate Music Festival Weekend",
  "Dream Retirement Party",
  "Best Rainy Day Plan",
  "Most Chaotic Family Reunion",
  "Ideal Anniversary Celebration",
  "Ultimate Summer Bucket-List Day",
  "Best Halloween Night",
  "Dream Lottery-Winner Day",
  "Ultimate Group Hangout",
  "Best Spontaneous Adventure",
];

// ── Wire / State Types ───────────────────────────────────────────────────────

export interface PitchDraft {
  spot?: StreetSpot;
  media?: NormalizedMediaEntry;
  outfitDesign?: string;
}

export type PitchAutoFillPart = "location" | "activity" | "outfit";

export interface PitchEntry {
  playerId: string;
  playerName: string;
  spot: StreetSpot;
  media: NormalizedMediaEntry;
  outfitDesign: string;
  submittedAt: number;
  autoFilledParts: PitchAutoFillPart[];
}

export interface PitchVoteResult extends PitchEntry {
  voteCount: number;
  voters: { playerId: string; playerName: string }[];
  roundPoints: number;
  isWinner: boolean;
}

// ── Time Clamping ────────────────────────────────────────────────────────────

export function clampBuildSecs(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return BUILD_DEFAULT_SECS;
  return Math.max(BUILD_MIN_SECS, Math.min(BUILD_MAX_SECS, Math.round(raw)));
}

// ── Category Helpers ─────────────────────────────────────────────────────────

export function sanitizeCategoryText(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, CATEGORY_MAX_LEN);
}

export function isValidCategory(text: string): boolean {
  return text.length >= CATEGORY_MIN_LEN && text.length <= CATEGORY_MAX_LEN;
}

/**
 * Pick `count` category suggestions, avoiding categories already played in
 * earlier rounds of this game whenever possible.
 */
export function pickCategorySuggestions(
  count: number,
  seed: number,
  usedCategories: ReadonlySet<string>,
): string[] {
  const usedLower = new Set([...usedCategories].map((c) => c.trim().toLowerCase()));
  const fresh = EVENT_CATEGORIES.filter((c) => !usedLower.has(c.toLowerCase()));
  const pool = fresh.length >= count ? fresh : [...fresh, ...EVENT_CATEGORIES];
  const shuffled = seededShuffle(pool, seed);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of shuffled) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= count) break;
  }
  return out;
}

/**
 * Choose the next category chooser from active players so everyone gets a turn
 * before anyone repeats.
 */
export function pickNextCategoryChooser(
  activePlayerIds: readonly string[],
  alreadyChosenIds: ReadonlySet<string>,
  seed: number,
): { chooserId: string; resetHistory: boolean } | null {
  if (activePlayerIds.length === 0) return null;
  const fresh = activePlayerIds.filter((id) => !alreadyChosenIds.has(id));
  const resetHistory = fresh.length === 0;
  const pool = resetHistory ? [...activePlayerIds] : fresh;
  const shuffled = seededShuffle(pool, seed);
  return { chooserId: shuffled[0], resetHistory };
}

// ── Outfit Drawing Validation ────────────────────────────────────────────────

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

/**
 * Validate a serialized IconDesign JSON string (either compact v2 or full v1).
 * Ensures well-formed JSON, bounded length, and optionally checks that the
 * player actually drew at least one visible stroke, sticker, or text mark.
 */
export function validateOutfitDesign(
  raw: unknown,
  requireVisibleContent: boolean,
): { ok: true; design: string } | { ok: false; reason: string } {
  if (typeof raw !== "string") {
    return { ok: false, reason: "Draw your outfit before locking in." };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, reason: "Draw your outfit before locking in." };
  }
  if (trimmed.length > MAX_OUTFIT_DESIGN_LENGTH) {
    return { ok: false, reason: "Outfit drawing is too large — simplify a few strokes." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { ok: false, reason: "Invalid outfit drawing data." };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: "Invalid outfit drawing data." };
  }

  const obj = parsed as Record<string, unknown>;

  // Compact v2 format: { v: 2, b: "#hex", s: [[color, size, points], ...], k?: [...], t?: [...] }
  const isCompact = obj.v === 2 || "s" in obj || "b" in obj;
  if (isCompact) {
    if (typeof obj.b === "string" && !HEX_COLOR_RE.test(obj.b)) {
      return { ok: false, reason: "Invalid drawing background color." };
    }
    const strokes = Array.isArray(obj.s) ? obj.s : [];
    const stickers = Array.isArray(obj.k) ? obj.k : [];
    const hasText = Array.isArray(obj.t) && typeof obj.t[0] === "string" && obj.t[0].trim().length > 0;
    const hasVisible = strokes.length > 0 || stickers.length > 0 || hasText;
    if (requireVisibleContent && !hasVisible) {
      return { ok: false, reason: "Draw at least one stroke on your outfit canvas." };
    }
    return { ok: true, design: trimmed };
  }

  // Legacy v1 format: { version: 1, bgColor, strokes, stickers, text }
  const strokes = Array.isArray(obj.strokes) ? obj.strokes : [];
  const stickers = Array.isArray(obj.stickers) ? obj.stickers : [];
  const textObj = obj.text && typeof obj.text === "object" ? (obj.text as Record<string, unknown>) : null;
  const hasText = Boolean(textObj && typeof textObj.value === "string" && textObj.value.trim().length > 0);
  const hasVisible = strokes.length > 0 || stickers.length > 0 || hasText;
  if (requireVisibleContent && !hasVisible) {
    return { ok: false, reason: "Draw at least one stroke on your outfit canvas." };
  }
  return { ok: true, design: trimmed };
}

/**
 * Simple valid compact IconDesign used when a player times out without drawing
 * an outfit (draws a minimalist t-shirt silhouette so the card is never blank).
 */
export const FALLBACK_OUTFIT_DESIGN = JSON.stringify({
  version: 1,
  bgColor: "#1e293b",
  strokes: [
    {
      color: "#f8fafc",
      size: 6,
      points: [
        { x: 35, y: 24 },
        { x: 20, y: 38 },
        { x: 28, y: 46 },
        { x: 34, y: 40 },
        { x: 34, y: 78 },
        { x: 66, y: 78 },
        { x: 66, y: 40 },
        { x: 72, y: 46 },
        { x: 80, y: 38 },
        { x: 65, y: 24 },
        { x: 56, y: 30 },
        { x: 44, y: 30 },
        { x: 35, y: 24 },
      ],
    },
  ],
  stickers: [],
  text: null,
});

// ── Pitch Submission Validation & Fallback ───────────────────────────────────

export function validatePitchParts(
  raw: { spot?: unknown; media?: unknown; outfitDesign?: unknown },
  allowMapillary: boolean,
  allowedMedia: ReadonlyMap<string, NormalizedMediaEntry>,
):
  | { ok: true; spot: StreetSpot; media: NormalizedMediaEntry; outfitDesign: string }
  | { ok: false; reason: string } {
  const spotRes = validateSpotInput(raw.spot, allowMapillary);
  if (!spotRes.ok) {
    return { ok: false, reason: `Location: ${spotRes.reason}` };
  }

  const normalizedMedia = normalizeMediaEntry(raw.media);
  const resolvedMedia = normalizedMedia ? resolveAllowedMedia(normalizedMedia, allowedMedia) : null;
  if (!resolvedMedia) {
    return { ok: false, reason: "Activity: Pick a GIF or clip for your activity." };
  }

  const outfitRes = validateOutfitDesign(raw.outfitDesign, true);
  if (!outfitRes.ok) {
    return { ok: false, reason: `Outfit: ${outfitRes.reason}` };
  }

  return {
    ok: true,
    spot: spotRes.spot,
    media: resolvedMedia,
    outfitDesign: outfitRes.design,
  };
}

export function pickFallbackMedia(
  rng: () => number,
  usedAssetIds: ReadonlySet<string>,
): NormalizedMediaEntry {
  const catalogue = stockMediaCatalogue();
  if (catalogue.length === 0) return { ...FALLBACK_MEDIA_ENTRY };
  const unused = catalogue.filter((m) => !usedAssetIds.has(m.providerAssetId));
  const pool = unused.length > 0 ? unused : catalogue;
  return { ...pool[Math.floor(rng() * pool.length)] };
}

/**
 * Fill any missing parts from a player's draft so timed-out players still get
 * a complete, presentable 3-part pitch.
 */
export function buildFallbackPitch(
  playerId: string,
  playerName: string,
  draft: PitchDraft | undefined,
  rng: () => number,
  usedStockSpotIds: Set<string>,
  usedStockMediaIds: Set<string>,
  submittedAt: number,
): PitchEntry {
  const autoFilledParts: PitchAutoFillPart[] = [];

  let spot = draft?.spot;
  if (!spot) {
    spot = pickFallbackStockSpot(rng, usedStockSpotIds);
    usedStockSpotIds.add(spot.imageId);
    autoFilledParts.push("location");
  }

  let media = draft?.media;
  if (!media) {
    media = pickFallbackMedia(rng, usedStockMediaIds);
    usedStockMediaIds.add(media.providerAssetId);
    autoFilledParts.push("activity");
  }

  let outfitDesign = draft?.outfitDesign;
  if (!outfitDesign || !validateOutfitDesign(outfitDesign, true).ok) {
    outfitDesign = FALLBACK_OUTFIT_DESIGN;
    autoFilledParts.push("outfit");
  }

  return {
    playerId,
    playerName,
    spot,
    media,
    outfitDesign,
    submittedAt,
    autoFilledParts,
  };
}

// ── Pitch Step Navigation ────────────────────────────────────────────────────

export function clampPitchStepIndex(index: number): number {
  if (!Number.isFinite(index)) return 0;
  return Math.max(0, Math.min(PITCH_STEPS.length - 1, Math.trunc(index)));
}

export function isReactionKind(value: unknown): value is ReactionKind {
  return typeof value === "string" && (REACTION_KINDS as readonly string[]).includes(value);
}

// ── Voting & Scoring ─────────────────────────────────────────────────────────

/**
 * Tally votes after all pitches have been presented.
 * Self-votes are ignored even if somehow present.
 * Scoring:
 *  - +25 participation for pitching
 *  - +50 per vote received
 *  - +100 winner bonus for highest vote-getter(s) when at least 1 vote was cast
 */
export function tallyPitchVotes(
  pitches: readonly PitchEntry[],
  votes: ReadonlyMap<string, string>,
  playerNames: ReadonlyMap<string, string>,
): { results: PitchVoteResult[]; roundPoints: Record<string, number>; winnerIds: string[] } {
  const votersByTarget = new Map<string, { playerId: string; playerName: string }[]>();
  for (const pitch of pitches) {
    votersByTarget.set(pitch.playerId, []);
  }

  for (const [voterId, targetId] of votes.entries()) {
    if (voterId === targetId) continue;
    const bucket = votersByTarget.get(targetId);
    if (!bucket) continue;
    bucket.push({
      playerId: voterId,
      playerName: playerNames.get(voterId) ?? "Player",
    });
  }

  let highestVotes = 0;
  for (const bucket of votersByTarget.values()) {
    if (bucket.length > highestVotes) highestVotes = bucket.length;
  }

  const roundPoints: Record<string, number> = {};
  for (const id of playerNames.keys()) {
    roundPoints[id] = 0;
  }

  const winnerIds: string[] = [];
  const results: PitchVoteResult[] = pitches.map((pitch) => {
    const voters = votersByTarget.get(pitch.playerId) ?? [];
    const voteCount = voters.length;
    const isWinner = highestVotes > 0 && voteCount === highestVotes;
    if (isWinner) winnerIds.push(pitch.playerId);

    const pts =
      PARTICIPATION_POINTS +
      voteCount * VOTE_RECEIVED_POINTS +
      (isWinner ? WINNER_BONUS : 0);

    roundPoints[pitch.playerId] = pts;

    return {
      ...pitch,
      playerName: playerNames.get(pitch.playerId) ?? pitch.playerName,
      voteCount,
      voters,
      roundPoints: pts,
      isWinner,
    };
  });

  results.sort((a, b) => {
    if (b.voteCount !== a.voteCount) return b.voteCount - a.voteCount;
    return a.submittedAt - b.submittedAt;
  });

  return { results, roundPoints, winnerIds };
}

export function buildStockLocationsPayload() {
  return STOCK_LOCATIONS.map((loc) => ({
    id: loc.id,
    placeLabel: loc.placeLabel,
    caption: loc.caption,
    lat: loc.lat,
    lng: loc.lng,
    scene: loc.scene,
    tags: [...loc.tags],
    steps: loc.steps.map((s) => ({ ...s })),
  }));
}
