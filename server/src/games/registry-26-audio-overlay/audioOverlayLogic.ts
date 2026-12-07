/**
 * server/src/games/registry-26-audio-overlay/audioOverlayLogic.ts
 *
 * Pure helpers for Audio Overlay: untrusted-input sanitising (GIF labels and
 * URLs, G26-3), recorded-audio container detection (G26-4) and session-id
 * remapping for cached round payloads (GX-08). Kept free of Room/Client
 * dependencies so they can be unit tested directly.
 */

/** Max characters of a GIF label we store / rebroadcast. */
export const MAX_GIF_LABEL_LENGTH = 80;
/** Max length of a GIF URL we accept from the GIF API. */
export const MAX_GIF_URL_LENGTH = 2048;
/** Fallback label for GIFs with no usable title. */
export const DEFAULT_GIF_LABEL = "GIF";

/** Audio containers the TV can be told to play (G26-4). */
export const AUDIO_MIME_ALLOWLIST: ReadonlySet<string> = new Set([
  "audio/webm",
  "audio/mp4",
  "audio/aac",
  "audio/mpeg",
  "audio/ogg",
]);

/** Common aliases browsers report for the allowlisted containers. */
const AUDIO_MIME_ALIASES: Record<string, string> = {
  "audio/m4a": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/mp4a-latm": "audio/mp4",
  "video/mp4": "audio/mp4",
  "video/webm": "audio/webm",
  "audio/mp3": "audio/mpeg",
  "audio/x-aac": "audio/aac",
  "audio/opus": "audio/ogg",
};

/** Used when neither the bytes nor the declared type identify the container. */
export const DEFAULT_AUDIO_MIME_TYPE = "audio/webm";

/**
 * Normalise a GIF title from the GIF API into a short single-line label.
 * Strips control characters, collapses whitespace and clamps the length.
 */
export function sanitizeGifLabel(value: unknown): string {
  if (typeof value !== "string") return DEFAULT_GIF_LABEL;
  // eslint-disable-next-line no-control-regex
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return DEFAULT_GIF_LABEL;
  return [...cleaned].slice(0, MAX_GIF_LABEL_LENGTH).join("");
}

/** Only absolute https URLs of sane length are rendered as `<img src>`. */
export function isSafeGifUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.length > MAX_GIF_URL_LENGTH) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Normalise a client-declared recording MIME type (e.g.
 * `audio/webm;codecs=opus`) to an allowlisted base container, or null when
 * the declared value is missing / not an audio container we accept.
 */
export function normalizeDeclaredAudioMimeType(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 128) return null;
  const base = value.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!base) return null;
  const aliased = AUDIO_MIME_ALIASES[base] ?? base;
  return AUDIO_MIME_ALLOWLIST.has(aliased) ? aliased : null;
}

/** Identify the audio container from its leading bytes (magic numbers). */
export function sniffAudioMimeType(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;
  // EBML header → Matroska/WebM.
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return "audio/webm";
  }
  const ascii = (start: number, end: number) =>
    String.fromCharCode(...bytes.subarray(start, Math.min(end, bytes.length)));
  // ISO BMFF (`....ftyp`) → MP4/M4A (iOS MediaRecorder).
  if (bytes.length >= 8 && ascii(4, 8) === "ftyp") return "audio/mp4";
  if (ascii(0, 4) === "OggS") return "audio/ogg";
  if (ascii(0, 3) === "ID3") return "audio/mpeg";
  if (bytes[0] === 0xff) {
    // ADTS AAC: 12-bit sync, layer bits always 00.
    if ((bytes[1] & 0xf6) === 0xf0) return "audio/aac";
    // MPEG audio frame sync (11 bits) with a non-reserved layer.
    if ((bytes[1] & 0xe0) === 0xe0 && (bytes[1] & 0x06) !== 0) return "audio/mpeg";
  }
  return null;
}

/**
 * G26-4: pick the MIME type the TV should use to play a recording. The bytes
 * are ground truth when recognisable; otherwise the declared (allowlisted)
 * type; otherwise WebM, the historical default.
 */
export function resolveRecordingMimeType(declared: unknown, bytes: Uint8Array): string {
  return sniffAudioMimeType(bytes) ?? normalizeDeclaredAudioMimeType(declared) ?? DEFAULT_AUDIO_MIME_TYPE;
}

/**
 * GX-08: return a copy of a JSON-like payload with every occurrence of
 * `oldId` (as a string value or an object key) replaced by `newId`. Used to
 * keep cached round broadcasts (chooser / recorder / voter ids, score maps)
 * valid after a player reconnects with a new session id.
 */
export function remapSessionId<T>(value: T, oldId: string, newId: string): T {
  return remap(value, oldId, newId) as T;
}

function remap(value: unknown, oldId: string, newId: string): unknown {
  if (value === oldId) return newId;
  if (Array.isArray(value)) return value.map((entry) => remap(entry, oldId, newId));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[key === oldId ? newId : key] = remap(entry, oldId, newId);
    }
    return out;
  }
  return value;
}
