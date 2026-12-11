/**
 * Helpers shared by the S3-compatible object stores (Audio Overlay clips and
 * News Broadcast speech clips): env parsing, endpoint parsing, error codes and
 * a bounded stream reader. Works with SeaweedFS, MinIO and Cloudflare R2.
 */

export interface ParsedEndpoint {
  endPoint: string;
  port: number;
  useSSL: boolean;
}

/** Default bound on one object read (bytes) and its time budget. */
export const DEFAULT_OBJECT_READ_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_OBJECT_READ_TIMEOUT_MS = 15_000;

export function readEnvString(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

export function parseBoolean(value: string | null, fallback: boolean): boolean {
  if (!value) return fallback;
  return /^(1|true|yes|on)$/i.test(value);
}

/**
 * Parse a duration string ("ms"|"s"|"m"|"h", default seconds) into ms.
 * Used by the T14 sweep config (TTL + interval). Falls back on parse error.
 */
export function parseDurationMs(value: string | null, fallbackMs: number): number {
  if (!value) return fallbackMs;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(value);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = (match[2] || "s").toLowerCase();
  const scale =
    unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  return Math.max(1, Math.round(amount * scale));
}

export function readEnvInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseEndpoint(endpoint: string, useSSL: boolean): ParsedEndpoint | null {
  const candidate = endpoint.includes("://")
    ? endpoint
    : `${useSSL ? "https" : "http"}://${endpoint}`;

  try {
    const parsed = new URL(candidate);
    if (!parsed.hostname) return null;

    const resolvedUseSSL = parsed.protocol === "https:";
    const resolvedPort = parsed.port
      ? Number(parsed.port)
      : resolvedUseSSL
        ? 443
        : 80;

    if (!Number.isInteger(resolvedPort) || resolvedPort <= 0) {
      return null;
    }

    return {
      endPoint: parsed.hostname,
      port: resolvedPort,
      useSSL: resolvedUseSSL,
    };
  } catch {
    return null;
  }
}

export function isKnownObjectStoreErrorCode(error: unknown, ...codes: string[]): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

export function metadataValue(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!metadata) return undefined;

  const raw = metadata[key] ?? metadata[key.toLowerCase()] ?? metadata[key.toUpperCase()];
  if (typeof raw === "string" && raw.trim()) return raw;
  if (Array.isArray(raw)) {
    const first = raw.find((value) => typeof value === "string" && value.trim());
    return typeof first === "string" ? first : undefined;
  }
  return undefined;
}

/**
 * Read an object stream fully, bounded in size and time. A stalled or
 * oversized upstream rejects (and the stream is destroyed) instead of hanging
 * the request or buffering unbounded memory.
 */
export async function streamToBuffer(
  stream: NodeJS.ReadableStream,
  maxBytes = DEFAULT_OBJECT_READ_MAX_BYTES,
  timeoutMs = DEFAULT_OBJECT_READ_TIMEOUT_MS,
): Promise<Buffer> {
  const destroy = (): void => {
    (stream as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      destroy();
      reject(new Error("object read timed out"));
    }, timeoutMs);
  });
  const read = (async () => {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        destroy();
        throw new Error("object exceeds size limit");
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  })();
  try {
    return await Promise.race([read, timeout]);
  } finally {
    clearTimeout(timer);
    read.catch(() => {});
  }
}
