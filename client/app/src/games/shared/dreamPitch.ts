/**
 * client/app/src/games/shared/dreamPitch.ts
 *
 * Shared wire types, step metadata, and pure helpers for Dream Pitch
 * (`registry-47-dream-pitch`) used by both phone (`player/DreamPitch.svelte`)
 * and TV (`viewer/DreamPitchTV.svelte`).
 */

import type { MediaEntry } from "./newsBroadcast";
import type { StreetSpot } from "./streetMatch";

export type PitchStep = "location" | "activity" | "outfit" | "recap";

export const PITCH_STEPS: readonly PitchStep[] = ["location", "activity", "outfit", "recap"];

export type PitchAutoFillPart = "location" | "activity" | "outfit";

export type ReactionKind = "clap" | "fire" | "laugh" | "mindblown";

export interface ReactionMeta {
  kind: ReactionKind;
  emoji: string;
  label: string;
}

export const PITCH_REACTIONS: readonly ReactionMeta[] = [
  { kind: "clap", emoji: "👏", label: "Applause" },
  { kind: "fire", emoji: "🔥", label: "Fire" },
  { kind: "laugh", emoji: "😂", label: "Hilarious" },
  { kind: "mindblown", emoji: "🤯", label: "Genius" },
];

export interface PitchDraft {
  spot?: StreetSpot;
  media?: MediaEntry;
  outfitDesign?: string;
}

export interface PitchEntry {
  playerId: string;
  playerName: string;
  spot: StreetSpot;
  media: MediaEntry;
  outfitDesign: string;
  submittedAt: number;
  autoFilledParts?: PitchAutoFillPart[];
}

export interface PitchVoteResult extends PitchEntry {
  voteCount: number;
  voters: { playerId: string; playerName: string }[];
  roundPoints: number;
  isWinner: boolean;
}

export interface PitchStandingsEntry {
  playerId: string;
  playerName: string;
  roundPoints: number;
  total: number;
  rank: number;
}

export interface PitchReactionEvent {
  id: string;
  senderId: string;
  senderName: string;
  kind: ReactionKind;
  pitchIndex: number;
}

export const STEP_META: Record<PitchStep, { num: number; title: string; subtitle: string; badge: string }> = {
  location: {
    num: 1,
    title: "The Location",
    subtitle: "Where is this happening?",
    badge: "Part 1 of 3 • Location",
  },
  activity: {
    num: 2,
    title: "The Activity",
    subtitle: "What's the main event?",
    badge: "Part 2 of 3 • Activity",
  },
  outfit: {
    num: 3,
    title: "The Outfit",
    subtitle: "What's the dress code?",
    badge: "Part 3 of 3 • Outfit",
  },
  recap: {
    num: 4,
    title: "The Full Pitch",
    subtitle: "Bring it all home!",
    badge: "Closing Summary",
  },
};

export const ACTIVITY_QUICK_QUERIES: readonly string[] = [
  "dance",
  "party",
  "rocket",
  "sports",
  "cat",
  "car",
  "villain",
  "beach",
];

export function reactionEmoji(kind: ReactionKind | string): string {
  const found = PITCH_REACTIONS.find((r) => r.kind === kind);
  return found?.emoji ?? "👏";
}

export function formatPitchTimer(secs: number): string {
  const clamped = Math.max(0, Math.ceil(secs));
  const m = Math.floor(clamped / 60);
  const s = clamped % 60;
  return m > 0 ? `${m}:${String(s).padStart(2, "0")}` : `${s}s`;
}

export function pitchCompletionCount(parts: {
  hasSpot: boolean;
  hasMedia: boolean;
  hasOutfit: boolean;
}): number {
  return Number(parts.hasSpot) + Number(parts.hasMedia) + Number(parts.hasOutfit);
}
