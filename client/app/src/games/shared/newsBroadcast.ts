/**
 * newsBroadcast.ts — News Broadcast helpers shared by the phone
 * (`player/NewsBroadcast.svelte`) and the TV (`viewer/NewsBroadcastTV.svelte`):
 * the wire types, media helpers (GIFs, the stock frame and the built-in
 * stock clips) and the read-out pacing the TV uses for its lower third and
 * captions. Pure TypeScript, unit-tested in `newsBroadcast.test.ts`.
 */

export interface MediaEntry {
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

/** Parts of a segment the newsroom can file for a producer at a deadline. */
export type SegmentPart = "script" | "visual" | "logo";

/** Who wrote the headline and what the newsroom filled in (server `_creditsFor`). */
export interface SegmentCredits {
  headlineAuthorId?: string | null;
  headlineAuthorName?: string | null;
  /** The headline's author wrote nothing: it came off the newsroom wire. */
  headlineFromWire?: boolean;
  /** Filed from the producer's unsubmitted draft at the deadline. */
  autoFiled?: SegmentPart[];
  /** Left empty by the producer: a newsroom stand-in aired. */
  standIns?: SegmentPart[];
}

/** The stock frame ("Technical Difficulties"), always selectable. */
export const FALLBACK_MEDIA: MediaEntry = {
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

/** Server `STOCK_MEDIA_PROVIDER`: the asset id is a stock clip id (`stock:…`). */
export const STOCK_MEDIA_PROVIDER = "gamma_stock";

export function isStockClipMedia(media: MediaEntry | null | undefined): boolean {
  return media?.provider === STOCK_MEDIA_PROVIDER && media.providerAssetId.startsWith("stock:");
}

export function isStockFrame(media: MediaEntry | null | undefined): boolean {
  return media?.provider === FALLBACK_MEDIA.provider && media.providerAssetId === FALLBACK_MEDIA.providerAssetId;
}

export function isVideoMedia(media: MediaEntry | null | undefined): boolean {
  return (media?.mimeType ?? "").startsWith("video/");
}

export function sameMedia(a: MediaEntry | null | undefined, b: MediaEntry | null | undefined): boolean {
  return Boolean(a && b && a.provider === b.provider && a.providerAssetId === b.providerAssetId);
}

/**
 * The URL to draw a (non stock clip) media entry with. "thumb" is for grids
 * of many results: the small still/animated preview, never the mp4, so a
 * phone isn't decoding a dozen videos at once.
 */
export function mediaUrl(media: MediaEntry | null | undefined, variant: "thumb" | "full" = "full"): string {
  const m = media ?? FALLBACK_MEDIA;
  if (variant === "thumb") {
    return m.previewUrl || m.fallbackImageUrl || (isVideoMedia(m) ? "" : m.playbackUrl) || FALLBACK_MEDIA.previewUrl;
  }
  if (isVideoMedia(m)) return m.playbackUrl || m.previewUrl || m.fallbackImageUrl || FALLBACK_MEDIA.previewUrl;
  return m.fallbackImageUrl || m.previewUrl || m.playbackUrl || FALLBACK_MEDIA.previewUrl;
}

export function splitWords(text: string | null | undefined): string[] {
  return (text ?? "").split(/\s+/).filter(Boolean);
}

/**
 * What the anchor reads: the server's `spokenText` (headline, a beat, then
 * the script), or the two joined when an older payload lacks it.
 */
export function spokenWords(entry: { spokenText?: string; assignedHeadline: string; script: string }): string[] {
  const spoken = splitWords(entry.spokenText);
  return spoken.length > 0 ? spoken : [...splitWords(entry.assignedHeadline), ...splitWords(entry.script)];
}

/** Words read so far, for a read-out `progress` from 0 to 1. */
export function wordsReadAt(progress: number, totalWords: number): number {
  if (totalWords <= 0 || !Number.isFinite(progress)) return 0;
  const p = Math.min(1, Math.max(0, progress));
  return Math.min(totalWords, Math.ceil(p * totalWords));
}

/** A captions-only read-out starts after the lower third settles... */
export const CAPTION_LEAD_MS = 600;
/** ...and finishes a little before the segment ends, so the last words sit. */
export const CAPTION_TAIL_FRACTION = 0.9;

/** Read-out progress of a captions-only segment `elapsedMs` into `durationMs`. */
export function captionsProgress(elapsedMs: number, durationMs: number): number {
  const span = durationMs * CAPTION_TAIL_FRACTION - CAPTION_LEAD_MS;
  if (!(span > 0)) return elapsedMs > 0 ? 1 : 0;
  return Math.min(1, Math.max(0, (elapsedMs - CAPTION_LEAD_MS) / span));
}

/** Read-out progress from the TTS audio element, or null when it can't tell. */
export function audioProgress(currentTime: number, duration: number): number | null {
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) return null;
  return Math.min(1, Math.max(0, currentTime / duration));
}

const PART_LABELS: Record<SegmentPart, string> = { script: "script", visual: "visual", logo: "logo" };

/** "script and visual" for a list of parts. */
export function describeParts(parts: readonly SegmentPart[] | null | undefined): string {
  const labels = (parts ?? []).map((part) => PART_LABELS[part] ?? part);
  if (labels.length <= 1) return labels[0] ?? "";
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}
