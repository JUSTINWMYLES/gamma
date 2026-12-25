/**
 * News Broadcast text-to-speech, inside the game server (ADR-010).
 *
 * A room asks for a clip with `createTTSJob`; the job is queued by priority,
 * read by the configured cloud engine (Azure or Google, `TTS_ENGINE`), and the
 * MP3 kept in the clip store, from which the TV fetches it at
 * `/api/tts/audio/:id`. The game polls `getTTSJob` for the status, exactly as
 * it polled the old TTS API, so a slow, throttled or broken engine only ever
 * turns a segment into captions.
 *
 * The game promotes a room's jobs as the broadcast advances ("next" when the
 * segment before goes on air, "blocker" for the one on air) and releases each
 * clip once it has aired. How "background" jobs (the rest) are handled
 * depends on where clips can wait:
 *
 *  - With a bucket (TTS_OBJECT_STORE_*): made at once, after the window's
 *    jobs, and kept in the bucket only; promotion pulls a clip into memory
 *    just before it airs. Each clip has minutes to ride out a slow or failing
 *    engine, and memory still holds about two clips per room. A room that
 *    ends early has paid for segments that did not air.
 *  - Memory only: just in time. A background job is held, not synthesised,
 *    until it is promoted, so a room holds at most about two clips, a room
 *    that ends early pays only for what aired, and requests are spread over
 *    the broadcast. Each clip then has the length of the segment before it
 *    (plus the game's "Stand by" hold) to be made.
 *
 * Guards, all per process:
 *  - dedup: a job id is a hash of engine, voice, room and text, so a retried
 *    or repeated request reuses the job (and a stored clip) instead of paying
 *    for the characters again;
 *  - at most `TTS_MAX_CONCURRENT` syntheses at once (default 4) and, if set,
 *    `TTS_REQUESTS_PER_MINUTE` (Azure's free F0 tier allows 20);
 *  - retries with backoff, honouring Retry-After, within a job deadline;
 *  - a bad key switches the engine off for a cooldown (rooms go captions-only
 *    at once instead of waiting on doomed jobs); repeated outages open a
 *    short circuit breaker;
 *  - `TTS_DAILY_CHAR_LIMIT` caps characters sent per UTC day (a cost backstop;
 *    set provider-side quotas and budget alerts as well).
 */
import { createHash } from "node:crypto";
import { publicAddressFromEnv } from "../drain";
import type { VoiceOption } from "../games/registry-45-news-broadcast/newsBroadcastLogic";
import { ClipStore, clipStoreFromEnv, MemoryClips, PREVIEW_CLIP_PREFIX } from "./clipStore";
import { engineFromEnv, type TTSEngine } from "./engines";
import { mp3DurationMs } from "./mp3";
import { engineVoiceFor, voiceOptions, type EngineVoice } from "./voices";

export type TTSJobPriority = "blocker" | "next" | "background";
export type TTSJobStatus = "queued" | "processing" | "ready" | "failed_final" | "unavailable";

export interface TTSJob {
  id: string;
  status: TTSJobStatus;
  voicePresetId: string;
  mimeType?: string;
  durationMs?: number;
}

export interface CreateTTSJobRequest {
  roomId: string;
  roundId: string;
  playerId: string;
  locale: string;
  voicePresetId: string;
  text: string;
  priority: TTSJobPriority;
  estimatedSpeechMs: number;
  /** Kept for callers; the job id itself is the idempotency key. */
  idempotencyKey?: string;
}

export type TTSArtifactFetchResult =
  | { ok: true; status: number; bytes: Buffer; contentType: string; cacheControl?: string }
  | { ok: false; status: number; error: string };

/** The room id of voice-preview jobs: never a Colyseus room, never torn down. */
export const VOICE_PREVIEW_ROOM_ID = "gamma-voice-previews";
const DEFAULT_VOICE_PRESET_ID = "anchor_classic_a";
const PRIORITIES: readonly TTSJobPriority[] = ["blocker", "next", "background"];
const TERMINAL = new Set<TTSJobStatus>(["ready", "failed_final", "unavailable"]);

export interface TTSServiceOptions {
  engine: TTSEngine | null;
  store: ClipStore;
  maxConcurrent?: number;
  /** 0 = no limit. */
  requestsPerMinute?: number;
  /** 0 = no limit. */
  dailyCharLimit?: number;
  maxTextChars?: number;
  /** Whole budget for one job, queue wait excluded. */
  jobDeadlineMs?: number;
  attemptTimeoutMs?: number;
  maxAttempts?: number;
  /** Backoff before attempt 2, 3, … (the last value repeats). */
  retryDelaysMs?: readonly number[];
  maxRetryAfterMs?: number;
  authCooldownMs?: number;
  circuitThreshold?: number;
  circuitCooldownMs?: number;
  /** Finished jobs are forgotten after this. */
  retentionMs?: number;
  /** A clip nobody released leaves memory after this (backstop; LRU-bounded too). */
  clipTtlMs?: number;
  /** A queued "next"/"blocker" job not started by then fails (the room has moved on). */
  queueTimeoutMs?: number;
  /**
   * Synthesise "background" jobs at once instead of holding them until they
   * are promoted. Default: on when the store has a bucket for them to wait in.
   */
  eagerBackground?: boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

interface Job extends TTSJob {
  roomId: string;
  text: string;
  voice: EngineVoice;
  priority: TTSJobPriority;
  queuedAt: number;
  finishedAt?: number;
  /** Why the job failed (logs and tests; never sent to clients). */
  error?: string;
  waiters: Array<() => void>;
}

const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });

export class TTSService {
  readonly engine: TTSEngine | null;
  readonly store: ClipStore;
  private readonly opts: Required<Omit<TTSServiceOptions, "engine" | "store">>;
  private jobs = new Map<string, Job>();
  private queues: Record<TTSJobPriority, Job[]> = { blocker: [], next: [], background: [] };
  private active = 0;
  private requestTimes: number[] = [];
  private pumpTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private engineDownUntil = 0;
  private engineDownReason = "";
  private consecutiveFailures = 0;
  private budgetDay = "";
  private charsToday = 0;
  private lastWarnAt = new Map<string, number>();

  constructor(options: TTSServiceOptions) {
    this.engine = options.engine;
    this.store = options.store;
    this.opts = {
      maxConcurrent: options.maxConcurrent ?? 4,
      requestsPerMinute: options.requestsPerMinute ?? 0,
      dailyCharLimit: options.dailyCharLimit ?? 0,
      maxTextChars: options.maxTextChars ?? 600,
      jobDeadlineMs: options.jobDeadlineMs ?? 120_000,
      attemptTimeoutMs: options.attemptTimeoutMs ?? 15_000,
      maxAttempts: options.maxAttempts ?? 5,
      retryDelaysMs: options.retryDelaysMs ?? [1_000, 3_000, 8_000],
      maxRetryAfterMs: options.maxRetryAfterMs ?? 30_000,
      authCooldownMs: options.authCooldownMs ?? 5 * 60_000,
      circuitThreshold: options.circuitThreshold ?? 5,
      circuitCooldownMs: options.circuitCooldownMs ?? 30_000,
      retentionMs: options.retentionMs ?? 2 * 60 * 60_000,
      clipTtlMs: options.clipTtlMs ?? 30 * 60_000,
      queueTimeoutMs: options.queueTimeoutMs ?? 5 * 60_000,
      eagerBackground: options.eagerBackground ?? options.store.bucket !== null,
      now: options.now ?? Date.now,
      sleep: options.sleep ?? defaultSleep,
    };
  }

  static fromEnv(env: NodeJS.ProcessEnv = process.env): TTSService {
    const { engine, problem } = engineFromEnv(env);
    if (problem) console.warn(`[tts] ${problem} — News Broadcast will use captions only`);
    const int = (name: string, fallback: number) => {
      const value = Number(env[name]);
      return Number.isInteger(value) && value >= 0 ? value : fallback;
    };
    const service = new TTSService({
      engine,
      // No engine, no clips: ignore TTS_OBJECT_STORE_* (Compose always sets it).
      store: engine ? clipStoreFromEnv(env) : new ClipStore(new MemoryClips(1)),
      maxConcurrent: Math.max(1, int("TTS_MAX_CONCURRENT", 4)),
      requestsPerMinute: int("TTS_REQUESTS_PER_MINUTE", 0),
      dailyCharLimit: int("TTS_DAILY_CHAR_LIMIT", 0),
    });
    if (engine) service.startSweep();
    return service;
  }

  // ── State ────────────────────────────────────────────────────────────────

  /** An engine is configured and not switched off by a key failure. */
  isEnabled(): boolean {
    return this.engine !== null && !this.engineDown();
  }

  describe(): string {
    if (!this.engine) return "off — News Broadcast reads captions only";
    const limits = [`${this.opts.maxConcurrent} at a time`];
    if (this.opts.requestsPerMinute > 0) limits.push(`${this.opts.requestsPerMinute}/min`);
    if (this.opts.dailyCharLimit > 0) limits.push(`${this.opts.dailyCharLimit} chars/day`);
    return `${this.engine.description}, clips in ${this.store.describe()}, ${limits.join(", ")}`;
  }

  voices(): VoiceOption[] {
    return voiceOptions();
  }

  private engineDown(): boolean {
    return this.opts.now() < this.engineDownUntil;
  }

  // ── Jobs ─────────────────────────────────────────────────────────────────

  jobIdFor(roomId: string, voice: EngineVoice, text: string): string {
    const hash = createHash("sha256")
      .update(JSON.stringify([this.engine?.name ?? "", voice, roomId, text]))
      .digest("hex")
      .slice(0, 40);
    return `${roomId === VOICE_PREVIEW_ROOM_ID ? PREVIEW_CLIP_PREFIX : "rm-"}${hash}`;
  }

  async createJob(req: CreateTTSJobRequest): Promise<TTSJob | null> {
    const engine = this.engine;
    const text = typeof req.text === "string" ? req.text.trim() : "";
    if (!engine || !text || !req.roomId) return null;
    const voicePresetId = engineVoiceFor(engine.name, req.voicePresetId) ? req.voicePresetId : DEFAULT_VOICE_PRESET_ID;
    const voice = engineVoiceFor(engine.name, voicePresetId)!;
    const id = this.jobIdFor(req.roomId, voice, text);
    const priority = PRIORITIES.includes(req.priority) ? req.priority : "background";

    const existing = this.jobs.get(id);
    if (existing && existing.status !== "failed_final" && existing.status !== "unavailable") {
      if (existing.status === "queued") this.reprioritize(existing, priority);
      return this.snapshot(existing);
    }
    if (existing) this.forget(existing);

    const job: Job = {
      id,
      status: "queued",
      voicePresetId,
      roomId: req.roomId,
      text,
      voice,
      priority,
      queuedAt: this.opts.now(),
      waiters: [],
    };
    this.jobs.set(id, job);
    this.evictOverflow();

    if (text.length > this.opts.maxTextChars) {
      this.finish(job, "failed_final", `text is ${text.length} characters (limit ${this.opts.maxTextChars})`);
      return this.snapshot(job);
    }
    if (this.engineDown()) {
      this.finish(job, "unavailable");
      return this.snapshot(job);
    }

    // A clip already stored (bucket, or memory after a reset) costs nothing.
    const stored = await this.store.has(id);
    if (this.jobs.get(id) !== job) return this.snapshot(job);
    if (stored) {
      job.durationMs = stored.durationMs;
      job.mimeType = "audio/mpeg";
      this.finish(job, "ready");
      return this.snapshot(job);
    }

    this.queues[priority].push(job);
    this.pump();
    return this.snapshot(job);
  }

  getJob(id: string): TTSJob | null {
    const job = this.jobs.get(id);
    return job ? this.snapshot(job) : null;
  }

  updatePriority(id: string, priority: TTSJobPriority): TTSJob | null {
    const job = this.jobs.get(id);
    if (!job || !PRIORITIES.includes(priority)) return null;
    if (job.status === "queued") this.reprioritize(job, priority);
    else job.priority = priority;
    // About to air: a clip made ahead into the bucket comes into memory now,
    // so the TV's fetch does not wait on the bucket.
    if (job.status === "ready" && priority !== "background") {
      void this.store.warm(id, this.opts.clipTtlMs);
    }
    return this.snapshot(job);
  }

  /** Resolve when the job is finished (or forgotten), or at the deadline. */
  waitForJob(id: string, timeoutMs: number): Promise<TTSJob | null> {
    const job = this.jobs.get(id);
    if (!job || TERMINAL.has(job.status)) return Promise.resolve(job ? this.snapshot(job) : null);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve(this.getJob(id));
      };
      const timer = setTimeout(() => {
        job.waiters = job.waiters.filter((waiter) => waiter !== done);
        resolve(this.getJob(id));
      }, Math.max(0, timeoutMs));
      timer.unref?.();
      job.waiters.push(done);
    });
  }

  /** The room's game is over: drop its jobs (queued ones never run) and clips. */
  /** One clip has aired: forget the job and free the clip (previews are kept). */
  async releaseJob(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (job?.roomId === VOICE_PREVIEW_ROOM_ID || id.startsWith(PREVIEW_CLIP_PREFIX)) return;
    if (job) this.forget(job);
    await this.store.delete([id]);
  }

  async deleteRoomArtifacts(roomId: string): Promise<void> {
    if (roomId === VOICE_PREVIEW_ROOM_ID) return;
    const ids: string[] = [];
    for (const job of [...this.jobs.values()]) {
      if (job.roomId !== roomId) continue;
      ids.push(job.id);
      this.forget(job);
    }
    if (ids.length > 0) await this.store.delete(ids);
  }

  async fetchArtifact(id: string): Promise<TTSArtifactFetchResult> {
    const clip = await this.store.get(id, this.opts.clipTtlMs);
    if (!clip) return { ok: false, status: 404, error: "Audio not found" };
    return {
      ok: true,
      status: 200,
      bytes: clip.bytes,
      contentType: clip.mimeType,
      cacheControl: "private, max-age=3600, immutable",
    };
  }

  // ── Queue ────────────────────────────────────────────────────────────────

  private snapshot(job: Job): TTSJob {
    return {
      id: job.id,
      status: job.status,
      voicePresetId: job.voicePresetId,
      mimeType: job.mimeType,
      durationMs: job.durationMs,
    };
  }

  private reprioritize(job: Job, priority: TTSJobPriority): void {
    if (job.priority === priority) return;
    const from = this.queues[job.priority];
    const index = from.indexOf(job);
    if (index >= 0) from.splice(index, 1);
    // A held job starts its queue wait when it is promoted, not when created.
    if (job.priority === "background") job.queuedAt = this.opts.now();
    job.priority = priority;
    this.queues[priority].push(job);
    this.pump();
  }

  /**
   * The next job to synthesise. Without somewhere for clips to wait,
   * "background" jobs are held until promoted: they are not needed yet, and
   * may never be (the room can end first).
   */
  private dequeue(): Job | null {
    return (
      this.queues.blocker.shift() ??
      this.queues.next.shift() ??
      (this.opts.eagerBackground ? this.queues.background.shift() : undefined) ??
      null
    );
  }

  /** Milliseconds until the per-minute limit allows another request (0 = now). */
  private rateLimitWaitMs(): number {
    const limit = this.opts.requestsPerMinute;
    if (limit <= 0) return 0;
    const now = this.opts.now();
    this.requestTimes = this.requestTimes.filter((at) => now - at < 60_000);
    if (this.requestTimes.length < limit) return 0;
    return this.requestTimes[0] + 60_000 - now;
  }

  private pump(): void {
    while (this.active < this.opts.maxConcurrent) {
      const wait = this.rateLimitWaitMs();
      if (wait > 0) {
        if (!this.pumpTimer) {
          this.pumpTimer = setTimeout(() => {
            this.pumpTimer = null;
            this.pump();
          }, wait);
          this.pumpTimer.unref?.();
        }
        return;
      }
      const job = this.dequeue();
      if (!job) return;
      // Background jobs are not late until promoted (they air minutes later).
      if (job.priority !== "background" && this.opts.now() - job.queuedAt > this.opts.queueTimeoutMs) {
        this.finish(job, "failed_final", "waited too long in the queue");
        continue;
      }
      this.active++;
      void this.run(job)
        .catch((error: unknown) => {
          this.finish(job, "failed_final", error instanceof Error ? error.message : String(error));
        })
        .finally(() => {
          this.active--;
          this.pump();
        });
    }
  }

  private async run(job: Job): Promise<void> {
    const engine = this.engine!;
    job.status = "processing";
    const deadline = this.opts.now() + this.opts.jobDeadlineMs;
    let lastError = "synthesis failed";

    for (let attempt = 0; attempt < this.opts.maxAttempts; attempt++) {
      if (this.jobs.get(job.id) !== job) return;
      if (this.engineDown()) return this.finish(job, "unavailable", this.engineDownReason);
      if (!this.budgetAllows(job.text.length)) {
        this.warnOnce("budget", `[tts] daily character limit (${this.opts.dailyCharLimit}) reached — captions only until 00:00 UTC`);
        return this.finish(job, "failed_final", "daily character limit reached");
      }
      const remaining = deadline - this.opts.now();
      if (remaining <= 0) break;

      this.requestTimes.push(this.opts.now());
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(this.opts.attemptTimeoutMs, remaining));
      const outcome = await engine.synthesize(job.text, job.voice, controller.signal).finally(() => clearTimeout(timer));

      if (outcome.ok) {
        this.consecutiveFailures = 0;
        this.charsToday += job.text.length;
        if (this.jobs.get(job.id) !== job) return;
        const durationMs = mp3DurationMs(outcome.audio);
        // A clip made ahead (still "background") waits in the bucket, not memory.
        await this.store.put(job.id, { bytes: outcome.audio, mimeType: outcome.mimeType, durationMs }, this.opts.clipTtlMs, {
          inMemory: job.priority !== "background",
        });
        // The room may have ended while the clip was being stored.
        if (this.jobs.get(job.id) !== job) {
          await this.store.delete([job.id]);
          return;
        }
        job.durationMs = durationMs;
        job.mimeType = outcome.mimeType;
        return this.finish(job, "ready");
      }

      lastError = outcome.error;
      if (outcome.kind === "auth") {
        this.switchEngineOff(`key rejected: ${outcome.error}`, this.opts.authCooldownMs);
        return this.finish(job, "unavailable", outcome.error);
      }
      if (outcome.kind === "rejected") {
        this.warnOnce(`rejected:${job.voice.name}`, `[tts] ${engine.name} refused a line in ${job.voice.name}: ${outcome.error}`);
        return this.finish(job, "failed_final", outcome.error);
      }

      this.consecutiveFailures++;
      if (this.consecutiveFailures >= this.opts.circuitThreshold) {
        this.switchEngineOff(`${this.consecutiveFailures} failures in a row: ${outcome.error}`, this.opts.circuitCooldownMs);
        return this.finish(job, "unavailable", outcome.error);
      }
      const delays = this.opts.retryDelaysMs;
      const backoff = outcome.retryAfterMs !== undefined
        ? Math.min(outcome.retryAfterMs, this.opts.maxRetryAfterMs)
        : delays[Math.min(attempt, delays.length - 1)] ?? 1_000;
      if (attempt === this.opts.maxAttempts - 1 || this.opts.now() + backoff >= deadline) break;
      await this.opts.sleep(backoff);
    }

    this.warnOnce("retries", `[tts] giving up on a line after retries: ${lastError}`);
    this.finish(job, "failed_final", lastError);
  }

  /** Stop calling the engine for a while and fail what is queued (captions). */
  private switchEngineOff(reason: string, forMs: number): void {
    this.engineDownUntil = this.opts.now() + forMs;
    this.engineDownReason = reason;
    this.consecutiveFailures = 0;
    console.warn(`[tts] ${this.engine?.description} switched off for ${Math.round(forMs / 1000)}s — ${reason}`);
    for (const priority of PRIORITIES) {
      for (const queued of this.queues[priority].splice(0)) this.finish(queued, "unavailable", reason);
    }
  }

  private budgetAllows(chars: number): boolean {
    const limit = this.opts.dailyCharLimit;
    if (limit <= 0) return true;
    const day = new Date(this.opts.now()).toISOString().slice(0, 10);
    if (day !== this.budgetDay) {
      this.budgetDay = day;
      this.charsToday = 0;
    }
    return this.charsToday + chars <= limit;
  }

  private finish(job: Job, status: TTSJobStatus, reason?: string): void {
    job.status = status;
    job.finishedAt = this.opts.now();
    job.error = status === "ready" ? undefined : reason;
    const waiters = job.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  /** Remove a job everywhere; its waiters resolve with null. */
  private forget(job: Job): void {
    this.jobs.delete(job.id);
    const queue = this.queues[job.priority];
    const index = queue.indexOf(job);
    if (index >= 0) queue.splice(index, 1);
    const waiters = job.waiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  /** Bound the job table: forget the oldest finished jobs past 5,000. */
  private evictOverflow(): void {
    if (this.jobs.size <= 5_000) return;
    for (const job of this.jobs.values()) {
      if (this.jobs.size <= 5_000) break;
      if (TERMINAL.has(job.status)) this.jobs.delete(job.id);
    }
  }

  /** Forget finished jobs older than the retention (their memory clips expire too). */
  sweep(): void {
    const cutoff = this.opts.now() - this.opts.retentionMs;
    for (const job of [...this.jobs.values()]) {
      if (job.finishedAt !== undefined && job.finishedAt < cutoff) this.jobs.delete(job.id);
    }
  }

  startSweep(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => this.sweep(), 10 * 60_000);
    this.sweepTimer.unref?.();
  }

  dispose(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    if (this.pumpTimer) clearTimeout(this.pumpTimer);
    this.sweepTimer = null;
    this.pumpTimer = null;
  }

  /** Check the key once at startup (costs no characters) and log the result. */
  async probe(timeoutMs = 10_000): Promise<void> {
    const engine = this.engine;
    if (!engine) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const outcome = await engine.probe(controller.signal).finally(() => clearTimeout(timer));
    if (outcome.ok) {
      console.log(`[tts] ${engine.description}: key accepted`);
    } else if (outcome.kind === "auth") {
      this.switchEngineOff(`key rejected at startup: ${outcome.error}`, this.opts.authCooldownMs);
    } else {
      console.warn(`[tts] ${engine.description}: startup check failed (${outcome.error}); will try again on first use`);
    }
  }

  private warnOnce(key: string, message: string): void {
    const now = this.opts.now();
    const last = this.lastWarnAt.get(key) ?? -Infinity;
    if (now - last < 60_000) return;
    this.lastWarnAt.set(key, now);
    console.warn(message);
  }
}

// ── Process-wide service ────────────────────────────────────────────────────

let service: TTSService | null = null;

/** The process's service, built from the environment on first use. */
export function ttsService(): TTSService {
  service ??= TTSService.fromEnv();
  return service;
}

/** Test seam: replace (or with null, rebuild from env on next use) the service. */
export function setTTSServiceForTests(next: TTSService | null): void {
  service?.dispose();
  service = next;
}

export function isTTSEnabled(): boolean {
  return ttsService().isEnabled();
}

export async function fetchAvailableVoices(): Promise<VoiceOption[]> {
  return ttsService().voices();
}

export function createTTSJob(req: CreateTTSJobRequest): Promise<TTSJob | null> {
  return ttsService().createJob(req);
}

export async function getTTSJob(id: string): Promise<TTSJob | null> {
  return ttsService().getJob(id);
}

export async function updateTTSJobPriority(id: string, priority: TTSJobPriority): Promise<TTSJob | null> {
  return ttsService().updatePriority(id, priority);
}

export function waitForTTSJob(id: string, timeoutMs: number): Promise<TTSJob | null> {
  return ttsService().waitForJob(id, timeoutMs);
}

/** A clip has aired: free it (and its job). */
export function releaseTTSJob(id: string): Promise<void> {
  return ttsService().releaseJob(id);
}

export function deleteRoomArtifacts(roomId: string): Promise<void> {
  return ttsService().deleteRoomArtifacts(roomId);
}

export function fetchTTSArtifact(id: string): Promise<TTSArtifactFetchResult> {
  return ttsService().fetchArtifact(id);
}

let podPathPrefix: string | null | undefined;

/**
 * The path a TV fetches a clip from. With per-pod routing it goes through
 * this pod's public path (e.g. /ws/p/1/api/tts/audio/<id>), so the request
 * reaches the server that holds the clip in memory; null means the TV's
 * usual base URL (single server, or no public address) reaches it.
 */
export function ttsAudioPath(id: string): string | null {
  if (podPathPrefix === undefined) {
    try {
      const address = publicAddressFromEnv();
      const slash = address?.indexOf("/") ?? -1;
      podPathPrefix = address && slash >= 0 ? address.slice(slash).replace(/\/+$/, "") || null : null;
    } catch {
      podPathPrefix = null;
    }
  }
  return podPathPrefix ? `${podPathPrefix}/api/tts/audio/${encodeURIComponent(id)}` : null;
}

/** Test seam for `ttsAudioPath`. */
export function resetTTSAudioPathForTests(): void {
  podPathPrefix = undefined;
}
