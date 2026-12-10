/**
 * voicePreviews.ts: voice previews for the News Broadcast voice picker.
 *
 * A preview is one fixed line read in one voice. The first request for a
 * voice either fetches the curated clip the voices manifest packages at
 * `previewPath` (served by the TTS API at `GET /tts/voices/:id/preview`) or,
 * when the voice has none, synthesises `VOICE_PREVIEW_LINE` through the normal
 * TTS job flow (create, poll, fetch the artifact). The clip is then kept in
 * this process's memory, shared by every room, so later previews of that
 * voice are instant and no voice is synthesised twice per server lifetime.
 *
 * The TTS API dedups the job too: the content hash covers the fixed preview
 * room id, the line and the voice, so while the API retains the artifact a
 * server restart (or a timed-out first attempt) reuses the same job instead
 * of synthesising again.
 *
 * Synthesis jobs are capped at `MAX_CONCURRENT_PREVIEW_JOBS` (a short FIFO
 * queue waits behind them), concurrent requests for one voice share a single
 * load, and a failed voice is not retried for `VOICE_PREVIEW_FAILURE_COOLDOWN_MS`
 * so a down TTS stack is not hammered. Nothing here throws: every failure
 * resolves to `{ ok: false }` and the phone shows "Preview unavailable".
 */
import {
  createTTSJob,
  fetchTTSArtifact,
  fetchVoicePreviewClip,
  getTTSJob,
  isTTSEnabled,
  MAX_VOICE_PREVIEW_BYTES,
  type TTSArtifactFetchResult,
} from "./ttsApiClient";
import { estimateSpeechMsFromNormalizedText, type VoiceOption } from "./newsBroadcastLogic";

export const VOICE_PREVIEW_LINE = "Good evening, I'm your anchor. Here's tonight's top story.";
/**
 * The TTS API room id of every preview job. It is never a Colyseus room id,
 * so no room's teardown (`DELETE /tts/rooms/:roomId/artifacts`) removes it;
 * the API's retention sweep does.
 */
export const VOICE_PREVIEW_ROOM_ID = "gamma-voice-previews";
/** Preview syntheses running at once, across all rooms. */
export const MAX_CONCURRENT_PREVIEW_JOBS = 2;
/** Syntheses allowed to wait for a slot; more are refused as busy. */
export const MAX_QUEUED_PREVIEW_JOBS = 6;
/** Whole budget for one load: waiting for a slot, synthesis and the fetch. */
export const VOICE_PREVIEW_TIMEOUT_MS = 25_000;
export const VOICE_PREVIEW_POLL_MS = 750;
/** A voice whose preview just failed answers "unavailable" at once for this long. */
export const VOICE_PREVIEW_FAILURE_COOLDOWN_MS = 15_000;
/** Bound on clips kept in memory (one per voice; the manifest has 8). */
export const MAX_CACHED_VOICE_PREVIEWS = 32;
/**
 * Per player (enforced by the game): at most this many preview requests in
 * the window. The phone keeps every clip it has received, so a player asks
 * once per voice; cached replies still count, since each one carries audio.
 */
export const VOICE_PREVIEW_RATE_MAX = 6;
export const VOICE_PREVIEW_RATE_WINDOW_MS = 30_000;

/**
 * Preview jobs use the "next" lane: a player is waiting on a spinner, but
 * any room's on-air ("blocker") segment still synthesises first.
 */
const VOICE_PREVIEW_PRIORITY = "next" as const;
const FAILED_JOB_STATUSES = new Set<string>(["failed_final", "expired", "unavailable"]);
const AUDIO_MIME = /^audio\/[a-z0-9.+-]+$/;

export interface VoicePreviewClip {
  voicePresetId: string;
  /** The audio bytes as base64, ready for the wire. */
  audioBase64: string;
  mimeType: string;
  byteLength: number;
  source: "curated" | "synthesized";
}

export type VoicePreviewResult =
  | { ok: true; clip: VoicePreviewClip }
  | { ok: false; reason: "disabled" | "busy" | "failed" };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function audioMimeType(contentType: string): string {
  const base = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return AUDIO_MIME.test(base) ? base : "audio/mpeg";
}

export class VoicePreviewCache {
  private clips = new Map<string, VoicePreviewClip>();
  private inFlight = new Map<string, Promise<VoicePreviewResult>>();
  private failedUntil = new Map<string, number>();
  private activeJobs = 0;
  private waiters: Array<() => void> = [];

  /** The cached clip for a voice, if it has been loaded already. */
  peek(voicePresetId: string): VoicePreviewClip | null {
    return this.clips.get(voicePresetId) ?? null;
  }

  /** Synthesis jobs running right now (for tests and diagnostics). */
  get runningJobs(): number {
    return this.activeJobs;
  }

  /** Forget everything (tests). In-flight loads finish but are not awaited. */
  reset(): void {
    this.clips.clear();
    this.inFlight.clear();
    this.failedUntil.clear();
    this.activeJobs = 0;
    this.waiters = [];
  }

  /** The preview clip for an available voice: cached, curated or synthesised. */
  get(voice: VoiceOption): Promise<VoicePreviewResult> {
    const cached = this.clips.get(voice.id);
    if (cached) return Promise.resolve({ ok: true, clip: cached });
    if (!isTTSEnabled()) return Promise.resolve({ ok: false, reason: "disabled" });
    const until = this.failedUntil.get(voice.id);
    if (until !== undefined && Date.now() < until) return Promise.resolve({ ok: false, reason: "failed" });
    const pending = this.inFlight.get(voice.id);
    if (pending) return pending;

    const work = this.load(voice).finally(() => {
      if (this.inFlight.get(voice.id) === work) this.inFlight.delete(voice.id);
    });
    this.inFlight.set(voice.id, work);
    return work;
  }

  private async load(voice: VoiceOption): Promise<VoicePreviewResult> {
    const deadline = Date.now() + VOICE_PREVIEW_TIMEOUT_MS;
    try {
      let clip: VoicePreviewClip | null = null;
      // A curated clip skips synthesis (and the job cap) entirely.
      if (voice.previewAvailable === true) {
        clip = this.toClip(voice.id, await fetchVoicePreviewClip(voice.id), "curated");
      }
      if (!clip) {
        if (!(await this.acquireSlot(deadline))) return { ok: false, reason: "busy" };
        try {
          clip = await this.synthesize(voice.id, deadline);
        } finally {
          this.releaseSlot();
        }
      }
      if (!clip) {
        this.failedUntil.set(voice.id, Date.now() + VOICE_PREVIEW_FAILURE_COOLDOWN_MS);
        return { ok: false, reason: "failed" };
      }
      this.remember(clip);
      this.failedUntil.delete(voice.id);
      return { ok: true, clip };
    } catch (error) {
      console.warn(`[NewsBroadcast] voice preview for ${voice.id} failed:`, error);
      this.failedUntil.set(voice.id, Date.now() + VOICE_PREVIEW_FAILURE_COOLDOWN_MS);
      return { ok: false, reason: "failed" };
    }
  }

  /** Create the preview job, poll it until ready (or the deadline) and fetch the audio. */
  private async synthesize(voicePresetId: string, deadline: number): Promise<VoicePreviewClip | null> {
    const job = await createTTSJob({
      roomId: VOICE_PREVIEW_ROOM_ID,
      roundId: "preview",
      playerId: voicePresetId,
      locale: "en",
      voicePresetId,
      text: VOICE_PREVIEW_LINE,
      priority: VOICE_PREVIEW_PRIORITY,
      estimatedSpeechMs: estimateSpeechMsFromNormalizedText(VOICE_PREVIEW_LINE),
    });
    if (!job?.id) return null;

    let status = job.status;
    while (status !== "ready") {
      if (FAILED_JOB_STATUSES.has(status)) return null;
      if (Date.now() + VOICE_PREVIEW_POLL_MS > deadline) return null;
      await sleep(VOICE_PREVIEW_POLL_MS);
      const latest = await getTTSJob(job.id);
      // A failed poll is transient: keep the last status and try again.
      if (latest?.status) status = latest.status;
    }
    return this.toClip(voicePresetId, await fetchTTSArtifact(job.id), "synthesized");
  }

  private toClip(
    voicePresetId: string,
    result: TTSArtifactFetchResult | null,
    source: VoicePreviewClip["source"],
  ): VoicePreviewClip | null {
    if (!result?.ok) return null;
    const byteLength = result.bytes.byteLength;
    if (byteLength === 0 || byteLength > MAX_VOICE_PREVIEW_BYTES) return null;
    return {
      voicePresetId,
      audioBase64: result.bytes.toString("base64"),
      mimeType: audioMimeType(result.contentType),
      byteLength,
      source,
    };
  }

  private remember(clip: VoicePreviewClip): void {
    this.clips.delete(clip.voicePresetId);
    this.clips.set(clip.voicePresetId, clip);
    while (this.clips.size > MAX_CACHED_VOICE_PREVIEWS) {
      const oldest = this.clips.keys().next().value;
      if (oldest === undefined) break;
      this.clips.delete(oldest);
    }
  }

  /** Take a synthesis slot, waiting in a short FIFO queue until `deadline`. */
  private acquireSlot(deadline: number): Promise<boolean> {
    if (this.activeJobs < MAX_CONCURRENT_PREVIEW_JOBS) {
      this.activeJobs++;
      return Promise.resolve(true);
    }
    if (this.waiters.length >= MAX_QUEUED_PREVIEW_JOBS) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const grant = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter !== grant);
        resolve(false);
      }, Math.max(0, deadline - Date.now()));
      this.waiters.push(grant);
    });
  }

  /** Hand the slot to the next waiter, or free it. */
  private releaseSlot(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.activeJobs = Math.max(0, this.activeJobs - 1);
  }
}

/** One cache per server process: previews are shared by every room. */
export const voicePreviewCache = new VoicePreviewCache();
