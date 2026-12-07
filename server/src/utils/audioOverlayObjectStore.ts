import { randomUUID } from "node:crypto";
import { Client as MinioClient } from "minio";

const DEFAULT_BUCKET = "gamma-audio-overlay-clips";
const DEFAULT_PREFIX = "audio-overlay-clips";
const DEFAULT_CACHE_CONTROL = "private, max-age=300";
const CLIP_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,127})$/;

/**
 * Hard cap on a stored clip's byte length (S22). Callers cap their inbound
 * payload (~2.8 MB) today, but the store itself must enforce its own bound so
 * a future caller cannot push unbounded bytes into object storage.
 */
const MAX_CLIP_BYTES = 3 * 1024 * 1024;

/** Allowed audio MIME types for stored clips (S22). Rejects arbitrary strings. */
const ALLOWED_AUDIO_CONTENT_TYPES = new Set([
  "audio/webm",
  "audio/ogg",
  "audio/mp4",
  "audio/mpeg",
  "audio/wav",
  "audio/x-wav",
  "audio/wave",
  "audio/aac",
  "audio/flac",
]);

export interface AudioOverlayObjectStoreConfig {
  endpoint: string;
  useSSL: boolean;
  accessKey: string;
  secretKey: string;
  bucket: string;
  prefix: string;
}

export type AudioOverlayClipFetchResult =
  | {
      ok: true;
      status: number;
      bytes: Buffer;
      contentType: string;
      cacheControl?: string;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

interface ParsedEndpoint {
  endPoint: string;
  port: number;
  useSSL: boolean;
}

function readEnvString(env: NodeJS.ProcessEnv, name: string): string | null {
  const value = env[name]?.trim();
  return value ? value : null;
}

function parseBoolean(value: string | null, fallback: boolean): boolean {
  if (!value) return fallback;
  return /^(1|true|yes|on)$/i.test(value);
}

/**
 * Parse a duration string ("ms"|"s"|"m"|"h", default seconds) into ms.
 * Used by the T14 sweep config (TTL + interval). Falls back on parse error.
 */
function parseDurationMs(value: string | null, fallbackMs: number): number {
  if (!value) return fallbackMs;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h)?\s*$/i.exec(value);
  if (!match) return fallbackMs;
  const amount = Number(match[1]);
  const unit = (match[2] || "s").toLowerCase();
  const scale =
    unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  return Math.max(1, Math.round(amount * scale));
}

function readEnvInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizePrefix(value: string | null): string {
  if (!value) return DEFAULT_PREFIX;
  return value.replace(/^\/+/, "").replace(/\/+$/, "") || DEFAULT_PREFIX;
}

function parseEndpoint(endpoint: string, useSSL: boolean): ParsedEndpoint | null {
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

function isKnownObjectStoreErrorCode(error: unknown, ...codes: string[]): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && codes.includes(code);
}

function metadataValue(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!metadata) return undefined;

  const raw = metadata[key] ?? metadata[key.toLowerCase()] ?? metadata[key.toUpperCase()];
  if (typeof raw === "string" && raw.trim()) return raw;
  if (Array.isArray(raw)) {
    const first = raw.find((value) => typeof value === "string" && value.trim());
    return typeof first === "string" ? first : undefined;
  }
  return undefined;
}

/** GX-10 / SRV-11: clips are short recordings; anything bigger is refused. */
export const MAX_AUDIO_OVERLAY_CLIP_BYTES = 10 * 1024 * 1024;
const CLIP_READ_TIMEOUT_MS = 15_000;

/**
 * Read an object stream fully, bounded in size and time. A stalled or
 * oversized upstream rejects (and the stream is destroyed) instead of hanging
 * the request or buffering unbounded memory.
 */
async function streamToBuffer(
  stream: NodeJS.ReadableStream,
  maxBytes = MAX_AUDIO_OVERLAY_CLIP_BYTES,
  timeoutMs = CLIP_READ_TIMEOUT_MS,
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

export function sanitizeAudioOverlayClipId(value: string): string | null {
  const trimmed = value.trim();
  return CLIP_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export function buildAudioOverlayClipProxyPath(clipId: string): string {
  return `/api/audio-overlay/clips/${encodeURIComponent(clipId)}`;
}

let warnedDevCredentials = false;

export function parseAudioOverlayObjectStoreConfig(
  env: NodeJS.ProcessEnv = process.env,
): AudioOverlayObjectStoreConfig | null {
  const endpoint = readEnvString(env, "AUDIO_OVERLAY_OBJECT_STORE_ENDPOINT");
  if (!endpoint) return null;

  const useSSL = parseBoolean(
    readEnvString(env, "AUDIO_OVERLAY_OBJECT_STORE_USE_SSL"),
    false,
  );
  const parsedEndpoint = parseEndpoint(endpoint, useSSL);
  if (!parsedEndpoint) return null;

  // SRV-25: the gamma/gammalocal fallback is the docker-compose dev pair.
  // Say so loudly if a production deployment is silently running on it.
  const hasCredentials =
    !!readEnvString(env, "AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY") &&
    !!readEnvString(env, "AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY");
  if (!hasCredentials && env.NODE_ENV === "production" && !warnedDevCredentials) {
    warnedDevCredentials = true;
    console.warn(
      "[audioOverlayObjectStore] AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY/SECRET_KEY are not set — " +
        "falling back to the local development credentials. Set real credentials in production.",
    );
  }

  return {
    endpoint: `${parsedEndpoint.endPoint}:${parsedEndpoint.port}`,
    useSSL: parsedEndpoint.useSSL,
    accessKey: readEnvString(env, "AUDIO_OVERLAY_OBJECT_STORE_ACCESS_KEY") ?? "gamma",
    secretKey: readEnvString(env, "AUDIO_OVERLAY_OBJECT_STORE_SECRET_KEY") ?? "gammalocal",
    bucket: readEnvString(env, "AUDIO_OVERLAY_OBJECT_STORE_BUCKET") ?? DEFAULT_BUCKET,
    prefix: normalizePrefix(readEnvString(env, "AUDIO_OVERLAY_OBJECT_STORE_PREFIX")),
  };
}

class AudioOverlayObjectStore {
  private readonly config = parseAudioOverlayObjectStoreConfig();
  private readonly endpoint = this.config
    ? parseEndpoint(this.config.endpoint, this.config.useSSL)
    : null;
  private readonly client = this.config && this.endpoint
    ? new MinioClient({
        endPoint: this.endpoint.endPoint,
        port: this.endpoint.port,
        useSSL: this.endpoint.useSSL,
        accessKey: this.config.accessKey,
        secretKey: this.config.secretKey,
      })
    : null;
  private bucketReadyPromise: Promise<void> | null = null;

  isEnabled(): boolean {
    return this.config !== null && this.endpoint !== null && this.client !== null;
  }

  private objectKey(clipId: string): string {
    const prefix = this.config?.prefix ?? DEFAULT_PREFIX;
    return `${prefix}/${clipId}.webm`;
  }

  private async ensureBucket(): Promise<void> {
    if (!this.client || !this.config) return;
    const client = this.client;
    const config = this.config;
    if (this.bucketReadyPromise) {
      await this.bucketReadyPromise;
      return;
    }

    this.bucketReadyPromise = (async () => {
      const exists = await client.bucketExists(config.bucket);
      if (exists) return;

      try {
        await client.makeBucket(config.bucket);
      } catch (error) {
        if (
          !isKnownObjectStoreErrorCode(
            error,
            "BucketAlreadyExists",
            "BucketAlreadyOwnedByYou",
          )
        ) {
          throw error;
        }
      }
    })().catch((error) => {
      this.bucketReadyPromise = null;
      throw error;
    });

    await this.bucketReadyPromise;
  }

  async storeClip(bytes: Buffer, contentType: string = "audio/webm"): Promise<{ clipId: string } | null> {
    if (!this.client || !this.config) return null;

    // S22: the store enforces its own size + content-type bound rather than
    // trusting the caller. Reject oversized payloads and non-audio MIME types
    // before they reach object storage.
    if (!Buffer.isBuffer(bytes) || bytes.byteLength <= 0) {
      console.warn("[audioOverlayObjectStore] storeClip rejected — empty/non-buffer payload");
      return null;
    }
    if (bytes.byteLength > MAX_CLIP_BYTES) {
      console.warn(`[audioOverlayObjectStore] storeClip rejected — ${bytes.byteLength} > MAX_CLIP_BYTES`);
      return null;
    }
    const safeContentType = ALLOWED_AUDIO_CONTENT_TYPES.has(contentType)
      ? contentType
      : "audio/webm";

    await this.ensureBucket();

    const clipId = randomUUID();
    await this.client.putObject(
      this.config.bucket,
      this.objectKey(clipId),
      bytes,
      bytes.byteLength,
      {
        "Content-Type": safeContentType,
        "Cache-Control": DEFAULT_CACHE_CONTROL,
      },
    );

    return { clipId };
  }

  async fetchClip(clipId: string): Promise<AudioOverlayClipFetchResult | null> {
    if (!this.client || !this.config) return null;

    try {
      const objectKey = this.objectKey(clipId);
      const stat = await this.client.statObject(this.config.bucket, objectKey);
      if (typeof stat.size === "number" && stat.size > MAX_AUDIO_OVERLAY_CLIP_BYTES) {
        return { ok: false, status: 413, error: "Audio clip too large" };
      }
      const stream = await this.client.getObject(this.config.bucket, objectKey);
      return {
        ok: true,
        status: 200,
        bytes: await streamToBuffer(stream),
        contentType: metadataValue(stat.metaData as Record<string, unknown> | undefined, "content-type") ?? "audio/webm",
        cacheControl: metadataValue(stat.metaData as Record<string, unknown> | undefined, "cache-control"),
      };
    } catch (error) {
      if (isKnownObjectStoreErrorCode(error, "NotFound", "NoSuchKey", "NoSuchBucket")) {
        return {
          ok: false,
          status: 404,
          error: "Audio clip not found",
        };
      }

      console.warn("[AudioOverlay] Object store fetch failed:", error);
      return {
        ok: false,
        status: 502,
        error: "Failed to reach audio clip storage",
      };
    }
  }

  async deleteClips(clipIds: string[]): Promise<void> {
    if (!this.client || !this.config || clipIds.length === 0) return;
    const client = this.client;
    const bucket = this.config.bucket;

    await Promise.all(
      [...new Set(clipIds)]
        .map((clipId) => sanitizeAudioOverlayClipId(clipId))
        .filter((clipId): clipId is string => Boolean(clipId))
        .map(async (clipId) => {
          try {
            await client.removeObject(bucket, this.objectKey(clipId));
          } catch (error) {
            if (isKnownObjectStoreErrorCode(error, "NotFound", "NoSuchKey", "NoSuchBucket")) {
              return;
            }

            console.warn(`[AudioOverlay] Failed to delete clip ${clipId}:`, error);
          }
        }),
    );
  }

  /**
   * T14: best-effort scheduled sweep that lists objects under the audio-overlay
   * prefix and deletes those older than the configured TTL. This is the app-side
   * backstop for crash-orphaned clips; the R2 bucket lifecycle rule (Layer 3) is
   * the authoritative guarantee. Kept Class-A-light: run infrequently and cap
   * deletes per run. Returns the number of objects deleted.
   */
  async sweepExpiredClips(): Promise<number> {
    if (!this.client || !this.config) return 0;
    const client = this.client;
    const bucket = this.config.bucket;
    const prefix = this.config.prefix ?? DEFAULT_PREFIX;
    const ttlMs = parseDurationMs(
      readEnvString(process.env, "AUDIO_OVERLAY_CLIP_TTL"),
      24 * 60 * 60 * 1000,
    );
    const maxPerRun = readEnvInt(process.env, "AUDIO_OVERLAY_SWEEP_MAX_PER_RUN", 200);
    const cutoff = Date.now() - ttlMs;

    const candidates: { name: string; lastModified: Date }[] = [];
    const listStream = client.listObjects(bucket, prefix, true);
    await new Promise<void>((resolve, reject) => {
      listStream.on("data", (obj) => {
        if (!obj || typeof obj.name !== "string") return;
        const lastModified = obj.lastModified instanceof Date ? obj.lastModified : null;
        if (lastModified && lastModified.getTime() < cutoff) {
          candidates.push({ name: obj.name, lastModified });
        }
      });
      listStream.on("end", resolve);
      listStream.on("error", reject);
    }).catch((error) => {
      console.warn("[audioOverlayObjectStore] sweep list failed:", error);
      return;
    });

    let deleted = 0;
    for (const candidate of candidates) {
      if (deleted >= maxPerRun) break;
      try {
        await client.removeObject(bucket, candidate.name);
        deleted++;
      } catch (error) {
        if (isKnownObjectStoreErrorCode(error, "NotFound", "NoSuchKey", "NoSuchBucket")) {
          continue;
        }
        console.warn(`[audioOverlayObjectStore] sweep delete failed for ${candidate.name}:`, error);
      }
    }
    return deleted;
  }
}

const audioOverlayObjectStore = new AudioOverlayObjectStore();

export function isAudioOverlayObjectStoreEnabled(): boolean {
  return audioOverlayObjectStore.isEnabled();
}

export async function storeAudioOverlayClip(
  bytes: Buffer,
  contentType: string = "audio/webm",
): Promise<{ clipId: string } | null> {
  return audioOverlayObjectStore.storeClip(bytes, contentType);
}

export async function fetchAudioOverlayClip(
  clipId: string,
): Promise<AudioOverlayClipFetchResult | null> {
  return audioOverlayObjectStore.fetchClip(clipId);
}

export async function deleteAudioOverlayClips(clipIds: string[]): Promise<void> {
  await audioOverlayObjectStore.deleteClips(clipIds);
}

/**
 * T14: start the best-effort audio-overlay clip sweep on an interval. Opt-in:
 * only starts when AUDIO_OVERLAY_SWEEP_ENABLED is truthy (default false) and the
 * object store is configured. Runs infrequently (AUDIO_OVERLAY_SWEEP_INTERVAL,
 * default 1h) and caps deletes per run (AUDIO_OVERLAY_SWEEP_MAX_PER_RUN, default
 * 200) to stay within R2 Class A/B list budgets. Returns a handle to stop the
 * sweep, or null if it was not started.
 */
export function startAudioOverlaySweep(): { stop: () => void } | null {
  const enabled = parseBoolean(
    readEnvString(process.env, "AUDIO_OVERLAY_SWEEP_ENABLED"),
    false,
  );
  if (!enabled || !audioOverlayObjectStore.isEnabled()) return null;

  const intervalMs = parseDurationMs(
    readEnvString(process.env, "AUDIO_OVERLAY_SWEEP_INTERVAL"),
    60 * 60 * 1000,
  );

  const run = async () => {
    try {
      const deleted = await audioOverlayObjectStore.sweepExpiredClips();
      if (deleted > 0) {
        console.log(`[audioOverlayObjectStore] sweep deleted ${deleted} expired clip(s)`);
      }
    } catch (error) {
      console.warn("[audioOverlayObjectStore] sweep run failed:", error);
    }
  };

  const timer = setInterval(() => {
    void run();
  }, intervalMs);
  // Don't keep the process alive solely for the sweep timer.
  if (typeof timer.unref === "function") timer.unref();

  return {
    stop: () => clearInterval(timer),
  };
}
