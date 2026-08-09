/**
 * Shared MediaRecorder helpers (mobile-app-design §8.1).
 *
 * iOS WKWebView only supports `audio/mp4`; desktop browsers support
 * `audio/webm`. Pick the first supported mime type so recording works on
 * every device, and surface a readable error when nothing is supported.
 *
 * The chosen mime type is returned so callers can (a) tag the Blob and
 * (b) send it to the server, which uses it to pick a container parser
 * (registry-06 §8.2).
 */

export const RECORDER_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4;codecs=mp4a.40.2",
  "audio/mp4",
  "audio/m4a",
] as const;

export type RecorderMimeType = (typeof RECORDER_MIME_TYPES)[number];

/** First mime type the current engine supports, or undefined if none. */
export function pickRecorderMimeType(): RecorderMimeType | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  return RECORDER_MIME_TYPES.find((m) => MediaRecorder.isTypeSupported(m));
}

/**
 * Create a MediaRecorder for `stream`, preferring a supported mime type.
 * Falls back to the engine default if every candidate is rejected or the
 * constructor throws (some engines report a type as supported but still
 * throw on construction).
 */
export function createMediaRecorder(stream: MediaStream): MediaRecorder {
  const mimeType = pickRecorderMimeType();
  try {
    return mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream);
  } catch {
    return new MediaRecorder(stream);
  }
}

/** Human-readable label for the picked type (used in error messages). */
export function describeRecorderMimeType(mimeType: string | undefined): string {
  if (!mimeType) return "default";
  return mimeType;
}
