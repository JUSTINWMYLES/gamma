/**
 * Where synthesised speech clips live until the TV plays them.
 *
 * Always in this process's memory (a byte-bounded LRU). The TV fetches each
 * clip from the server hosting its room (per-pod routing), so memory alone is
 * enough: no bucket is needed.
 *
 * Optionally also in an S3-compatible bucket (Cloudflare R2, SeaweedFS,
 * MinIO), set with TTS_OBJECT_STORE_*. Then a clip outlives a restart (voice
 * previews are never paid for twice) and any server can serve any clip.
 *
 * Object keys: `<prefix>/rooms/<id>.mp3` for game clips (deleted when the
 * room's game ends; give the bucket a 1-day lifecycle rule on that prefix as
 * the backstop for crashes) and `<prefix>/previews/<id>.mp3` for voice
 * previews (kept).
 */
import { Client as MinioClient } from "minio";
import {
  isKnownObjectStoreErrorCode,
  metadataValue,
  parseBoolean,
  parseEndpoint,
  readEnvString,
  streamToBuffer,
} from "../utils/objectStore";
import { MAX_ENGINE_AUDIO_BYTES } from "./engines";
import { mp3DurationMs } from "./mp3";

export interface StoredClip {
  bytes: Buffer;
  mimeType: string;
  durationMs?: number;
}

/** Preview clip ids start with this; everything else is a room clip. */
export const PREVIEW_CLIP_PREFIX = "pv-";

// ── Memory ──────────────────────────────────────────────────────────────────

interface MemoryEntry {
  clip: StoredClip;
  expiresAt: number;
}

/** Byte-bounded LRU with per-entry expiry. */
export class MemoryClips {
  private entries = new Map<string, MemoryEntry>();
  private bytes = 0;

  constructor(
    readonly maxBytes: number,
    private readonly now: () => number = Date.now,
  ) {}

  get usedBytes(): number {
    return this.bytes;
  }

  get(id: string): StoredClip | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    if (entry.expiresAt <= this.now()) {
      this.delete(id);
      return null;
    }
    // Refresh recency.
    this.entries.delete(id);
    this.entries.set(id, entry);
    return entry.clip;
  }

  set(id: string, clip: StoredClip, ttlMs: number): void {
    if (clip.bytes.byteLength > this.maxBytes) return;
    this.delete(id);
    this.entries.set(id, { clip, expiresAt: this.now() + ttlMs });
    this.bytes += clip.bytes.byteLength;
    for (const [oldestId] of this.entries) {
      if (this.bytes <= this.maxBytes) break;
      this.delete(oldestId);
    }
  }

  delete(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    this.bytes -= entry.clip.bytes.byteLength;
  }
}

// ── Bucket ──────────────────────────────────────────────────────────────────

export interface BucketConfig {
  endPoint: string;
  port: number;
  useSSL: boolean;
  accessKey: string;
  secretKey: string;
  bucket: string;
  prefix: string;
  region?: string;
}

export function parseTTSBucketConfig(env: NodeJS.ProcessEnv = process.env): BucketConfig | null {
  const endpoint = readEnvString(env, "TTS_OBJECT_STORE_ENDPOINT");
  if (!endpoint) return null;
  const parsed = parseEndpoint(endpoint, parseBoolean(readEnvString(env, "TTS_OBJECT_STORE_USE_SSL"), false));
  const accessKey = readEnvString(env, "TTS_OBJECT_STORE_ACCESS_KEY");
  const secretKey = readEnvString(env, "TTS_OBJECT_STORE_SECRET_KEY");
  if (!parsed || !accessKey || !secretKey) {
    console.warn(
      "[tts] TTS_OBJECT_STORE_ENDPOINT is set but the endpoint is invalid or the access/secret key is missing — keeping speech clips in memory only",
    );
    return null;
  }
  const prefix = (readEnvString(env, "TTS_OBJECT_STORE_PREFIX") ?? "tts").replace(/^\/+|\/+$/g, "") || "tts";
  return {
    ...parsed,
    accessKey,
    secretKey,
    bucket: readEnvString(env, "TTS_OBJECT_STORE_BUCKET") ?? "gamma-tts-clips",
    prefix,
    region: readEnvString(env, "TTS_OBJECT_STORE_REGION") ?? undefined,
  };
}

/** The bucket operations the store needs (a seam for tests). */
export interface ClipBucket {
  readonly description: string;
  put(id: string, clip: StoredClip): Promise<void>;
  get(id: string): Promise<StoredClip | null>;
  /** Duration of a stored clip, or null when it is not stored. */
  stat(id: string): Promise<{ durationMs?: number } | null>;
  remove(id: string): Promise<void>;
}

export class S3ClipBucket implements ClipBucket {
  readonly description: string;
  private readonly client: MinioClient;
  private bucketChecked: Promise<void> | null = null;

  constructor(private readonly config: BucketConfig) {
    this.client = new MinioClient({
      endPoint: config.endPoint,
      port: config.port,
      useSSL: config.useSSL,
      accessKey: config.accessKey,
      secretKey: config.secretKey,
      ...(config.region ? { region: config.region } : {}),
    });
    this.description = `bucket ${config.bucket}/${config.prefix}`;
  }

  private key(id: string): string {
    const folder = id.startsWith(PREVIEW_CLIP_PREFIX) ? "previews" : "rooms";
    return `${this.config.prefix}/${folder}/${id}.mp3`;
  }

  /**
   * Create the bucket if it is missing. Best effort: a key scoped to one
   * bucket (the usual R2 token) may not be allowed to check, and the bucket
   * then has to exist already.
   */
  private ensureBucket(): Promise<void> {
    this.bucketChecked ??= (async () => {
      try {
        if (await this.client.bucketExists(this.config.bucket)) return;
        await this.client.makeBucket(this.config.bucket, this.config.region ?? "");
      } catch (error) {
        if (!isKnownObjectStoreErrorCode(error, "BucketAlreadyExists", "BucketAlreadyOwnedByYou")) {
          console.warn(`[tts] could not check or create bucket ${this.config.bucket}; assuming it exists:`, error);
        }
      }
    })();
    return this.bucketChecked;
  }

  async put(id: string, clip: StoredClip): Promise<void> {
    await this.ensureBucket();
    const meta: Record<string, string> = { "Content-Type": clip.mimeType, "Cache-Control": "private, max-age=3600" };
    if (clip.durationMs !== undefined) meta["X-Amz-Meta-Duration-Ms"] = String(clip.durationMs);
    await this.client.putObject(this.config.bucket, this.key(id), clip.bytes, clip.bytes.byteLength, meta);
  }

  async get(id: string): Promise<StoredClip | null> {
    try {
      const stat = await this.client.statObject(this.config.bucket, this.key(id));
      if (typeof stat.size === "number" && stat.size > MAX_ENGINE_AUDIO_BYTES) return null;
      const stream = await this.client.getObject(this.config.bucket, this.key(id));
      const bytes = await streamToBuffer(stream, MAX_ENGINE_AUDIO_BYTES);
      const meta = stat.metaData as Record<string, unknown> | undefined;
      return {
        bytes,
        mimeType: metadataValue(meta, "content-type") ?? "audio/mpeg",
        durationMs: Number(metadataValue(meta, "duration-ms")) || mp3DurationMs(bytes),
      };
    } catch (error) {
      if (isKnownObjectStoreErrorCode(error, "NotFound", "NoSuchKey", "NoSuchBucket")) return null;
      throw error;
    }
  }

  async stat(id: string): Promise<{ durationMs?: number } | null> {
    try {
      const stat = await this.client.statObject(this.config.bucket, this.key(id));
      const duration = Number(metadataValue(stat.metaData as Record<string, unknown> | undefined, "duration-ms"));
      return { durationMs: Number.isFinite(duration) && duration > 0 ? duration : undefined };
    } catch (error) {
      if (isKnownObjectStoreErrorCode(error, "NotFound", "NoSuchKey", "NoSuchBucket")) return null;
      throw error;
    }
  }

  async remove(id: string): Promise<void> {
    try {
      await this.client.removeObject(this.config.bucket, this.key(id));
    } catch (error) {
      if (!isKnownObjectStoreErrorCode(error, "NotFound", "NoSuchKey", "NoSuchBucket")) throw error;
    }
  }
}

// ── Store ───────────────────────────────────────────────────────────────────

/** Memory first, bucket second. Bucket errors are logged, never thrown. */
export class ClipStore {
  constructor(
    readonly memory: MemoryClips,
    readonly bucket: ClipBucket | null = null,
  ) {}

  describe(): string {
    const mb = Math.round(this.memory.maxBytes / (1024 * 1024));
    return `memory (${mb} MB)${this.bucket ? ` + ${this.bucket.description}` : ""}`;
  }

  /**
   * Store a clip. With `inMemory: false` (and a bucket) it goes to the bucket
   * only, to be pulled into memory by `warm` when it is about to be played;
   * if the bucket write fails it is kept in memory instead, never lost.
   */
  async put(id: string, clip: StoredClip, memoryTtlMs: number, opts: { inMemory?: boolean } = {}): Promise<void> {
    const inMemory = opts.inMemory ?? true;
    if (inMemory || !this.bucket) this.memory.set(id, clip, memoryTtlMs);
    if (!this.bucket) return;
    try {
      await this.bucket.put(id, clip);
    } catch (error) {
      console.warn(`[tts] storing clip ${id} in the bucket failed (memory copy kept):`, error);
      if (!inMemory) this.memory.set(id, clip, memoryTtlMs);
    }
  }

  /** Pull a bucket-only clip into memory ahead of playback. Never throws. */
  async warm(id: string, memoryTtlMs: number): Promise<void> {
    if (!this.bucket || this.memory.get(id)) return;
    await this.get(id, memoryTtlMs);
  }

  async get(id: string, memoryTtlMs: number): Promise<StoredClip | null> {
    const cached = this.memory.get(id);
    if (cached || !this.bucket) return cached;
    try {
      const stored = await this.bucket.get(id);
      if (stored) this.memory.set(id, stored, memoryTtlMs);
      return stored;
    } catch (error) {
      console.warn(`[tts] reading clip ${id} from the bucket failed:`, error);
      return null;
    }
  }

  /** A stored clip's duration (dedup check), or null when there is none. */
  async has(id: string): Promise<{ durationMs?: number } | null> {
    const cached = this.memory.get(id);
    if (cached) return { durationMs: cached.durationMs };
    if (!this.bucket) return null;
    try {
      return await this.bucket.stat(id);
    } catch (error) {
      console.warn(`[tts] checking clip ${id} in the bucket failed:`, error);
      return null;
    }
  }

  async delete(ids: readonly string[]): Promise<void> {
    for (const id of ids) this.memory.delete(id);
    const bucket = this.bucket;
    if (!bucket) return;
    await Promise.all(
      ids.map((id) =>
        bucket.remove(id).catch((error: unknown) => {
          console.warn(`[tts] deleting clip ${id} from the bucket failed:`, error);
        }),
      ),
    );
  }
}

export function clipStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ClipStore {
  const mb = Number(env.TTS_MEMORY_CACHE_MB);
  const maxBytes = (Number.isFinite(mb) && mb > 0 ? mb : 32) * 1024 * 1024;
  const config = parseTTSBucketConfig(env);
  return new ClipStore(new MemoryClips(maxBytes), config ? new S3ClipBucket(config) : null);
}
