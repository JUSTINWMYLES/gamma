import type { NormalizedMediaEntry } from "./newsBroadcastLogic";

const KLIPY_API_BASE = "https://api.klipy.com/api/v1";
const KLIPY_PER_PAGE = 12;
const KLIPY_FETCH_TIMEOUT_MS = 5_000;

// M27: server-side cache for Klipy searches — a room's players all type the
// same debounced queries, and every keystroke used to hit the API fresh.
// Bounded LRU with a TTL so results don't go stale but repeated queries are
// served from memory.
interface MediaCacheEntry {
  entries: NormalizedMediaEntry[];
  fetchedAt: number;
}
const mediaCache = new Map<string, MediaCacheEntry>();
const MEDIA_CACHE_TTL_MS = 10 * 60_000; // 10 minutes
const MEDIA_CACHE_MAX = 100;

interface KlipyMediaVariant {
  url?: string;
}

interface KlipyFileSet {
  gif?: KlipyMediaVariant;
  webp?: KlipyMediaVariant;
  jpg?: KlipyMediaVariant;
  mp4?: KlipyMediaVariant;
  webm?: KlipyMediaVariant;
}

interface KlipyGifItem {
  id?: number;
  slug?: string;
  title?: string;
  width?: number;
  height?: number;
  duration?: number;
  file?: {
    sm?: KlipyFileSet;
    md?: KlipyFileSet;
    hd?: KlipyFileSet;
  };
}

interface KlipySearchResponse {
  result?: boolean;
  errors?: { message?: string[] };
  data?: {
    data?: KlipyGifItem[];
  };
}

function buildMediaEntry(item: KlipyGifItem): NormalizedMediaEntry | null {
  const previewUrl =
    item.file?.sm?.webp?.url ??
    item.file?.sm?.gif?.url ??
    item.file?.md?.webp?.url ??
    item.file?.md?.gif?.url ??
    item.file?.hd?.jpg?.url ??
    "";

  const playbackUrl =
    item.file?.md?.mp4?.url ??
    item.file?.md?.webm?.url ??
    item.file?.sm?.mp4?.url ??
    item.file?.sm?.webm?.url ??
    item.file?.sm?.gif?.url ??
    item.file?.md?.gif?.url ??
    "";

  const fallbackImageUrl =
    item.file?.hd?.jpg?.url ??
    item.file?.md?.jpg?.url ??
    item.file?.sm?.jpg?.url ??
    previewUrl;

  if (!previewUrl && !playbackUrl && !fallbackImageUrl) return null;

  const mimeType = playbackUrl.endsWith(".mp4")
    ? "video/mp4"
    : playbackUrl.endsWith(".webm")
    ? "video/webm"
    : playbackUrl.endsWith(".gif")
    ? "image/gif"
    : fallbackImageUrl.endsWith(".jpg") || fallbackImageUrl.endsWith(".jpeg")
    ? "image/jpeg"
    : "image/webp";

  const providerAssetId = String(item.id ?? item.slug ?? playbackUrl ?? previewUrl);
  return {
    provider: "klipy",
    providerAssetId,
    label: item.title?.trim() || "Media",
    previewUrl,
    playbackUrl,
    fallbackImageUrl,
    mimeType,
    width: item.width,
    height: item.height,
    durationMs: typeof item.duration === "number" ? Math.round(item.duration * 1000) : undefined,
  };
}

/** True when GIF search can run (a `KLIPY_API_KEY` is set). Without it the
 * visual stage searches the built-in stock clips instead. */
export function isKlipyConfigured(): boolean {
  return Boolean(process.env.KLIPY_API_KEY?.trim());
}

let warnedMissingKey = false;

export async function fetchKlipyMedia(query: string): Promise<NormalizedMediaEntry[]> {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return [];

  // M27: serve repeated debounced queries from the bounded cache.
  const cached = mediaCache.get(normalizedQuery);
  if (cached && Date.now() - cached.fetchedAt < MEDIA_CACHE_TTL_MS) {
    return cached.entries;
  }

  const apiKey = process.env.KLIPY_API_KEY?.trim();
  if (!apiKey) {
    // Perf: once per process, not once per search keystroke.
    if (!warnedMissingKey) {
      warnedMissingKey = true;
      console.warn("[NewsBroadcast] KLIPY_API_KEY is not set — cannot search media");
    }
    return [];
  }

  try {
    const url =
      `${KLIPY_API_BASE}/${encodeURIComponent(apiKey)}/gifs/search` +
      `?q=${encodeURIComponent(query)}` +
      `&per_page=${KLIPY_PER_PAGE}` +
      `&customer_id=gamma-game`;

    // GX-10: keep the abort timer armed until the body has been read, so a
    // stalled body can't hang the caller (it used to be cleared right after
    // the headers arrived).
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), KLIPY_FETCH_TIMEOUT_MS);
    let text: string;
    try {
      const res = await fetch(url, { signal: controller.signal });
      if (!res.ok || res.status === 204) return [];
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }
    if (!text.trim()) return [];
    const json = JSON.parse(text) as KlipySearchResponse;
    if (json.result === false) return [];
    const items = json.data?.data;
    if (!items || !Array.isArray(items)) return [];

    const result = items.map(buildMediaEntry).filter((entry): entry is NormalizedMediaEntry => entry !== null);

    // M27: store in the bounded cache (evict oldest when full).
    if (mediaCache.size >= MEDIA_CACHE_MAX) {
      const oldestKey = mediaCache.keys().next().value;
      if (oldestKey !== undefined) mediaCache.delete(oldestKey);
    }
    mediaCache.set(normalizedQuery, { entries: result, fetchedAt: Date.now() });
    return result;
  } catch (error) {
    console.warn(`[NewsBroadcast] Klipy media fetch failed for query ${query}:`, error);
    return [];
  }
}
