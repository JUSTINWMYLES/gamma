/**
 * dubAudio.ts — the TV's audio for Audio Overlay.
 *
 *   • Keeps every dub as a same-origin blob URL (from the inline base64, or
 *     fetched from the clip proxy), keyed by entry number, so the voting reel
 *     and the winner's encore can replay dubs after the server frees them.
 *   • Plays a dub through an AnalyserNode for a real level meter. A fresh
 *     <audio> per play, routed only while the AudioContext runs (a suspended
 *     context would swallow the sound), with `crossOrigin` so a direct clip
 *     URL is never CORS-tainted into silence.
 *   • Reports a refused autoplay as "blocked" so the TV can ask for a click;
 *     `unlock()` (call it from that click) resumes the context.
 *   • Synthesises the "3 · 2 · 1" lead-in blips (no audio files).
 */
import { configureMeterAnalyser, createAudioContext, readMeterBars } from "./levels";

export interface DubSource {
  audioBase64?: string;
  /** Server path of the clip proxy (`/api/audio-overlay/clips/:id`). */
  audioClipPath?: string;
  audioMimeType?: string;
}

export type PlayOutcome = "playing" | "blocked" | "failed";

/** G26-4: only plain `audio/<subtype>` values are trusted as a type. */
const SAFE_AUDIO_MIME = /^audio\/[a-z0-9.+-]+$/i;

export function safeAudioMime(mime: string | undefined): string {
  const base = (mime ?? "").split(";")[0].trim();
  return SAFE_AUDIO_MIME.test(base) ? base : "audio/webm";
}

function base64ToBlob(base64: string, mime: string): Blob | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  } catch {
    return null;
  }
}

export class DubAudio {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private fx: GainNode | null = null;
  private scratch: Uint8Array<ArrayBuffer> | null = null;
  private el: HTMLAudioElement | null = null;
  private node: MediaElementAudioSourceNode | null = null;
  private routed = false;
  private readonly urls = new Map<number, string>();
  private readonly loading = new Map<number, Promise<string | null>>();
  private disposed = false;

  constructor(private readonly baseUrl: () => string) {}

  /** The AudioContext, created on first use; nudged to resume. */
  private context(): AudioContext | null {
    if (this.disposed) return null;
    if (!this.ctx) {
      this.ctx = createAudioContext();
      if (!this.ctx) return null;
      try {
        this.analyser = this.ctx.createAnalyser();
        configureMeterAnalyser(this.analyser);
        this.analyser.connect(this.ctx.destination);
        this.scratch = new Uint8Array(this.analyser.frequencyBinCount);
        this.fx = this.ctx.createGain();
        this.fx.gain.value = 0.5;
        this.fx.connect(this.ctx.destination);
      } catch {
        this.analyser = null;
        this.fx = null;
      }
    }
    if (this.ctx.state === "suspended") void this.ctx.resume().catch(() => {});
    return this.ctx;
  }

  /** Call from a click/keypress: lets the browser start sound. */
  unlock(): void {
    this.context();
  }

  /** True once this TV holds a playable copy of dub `entryNumber`. */
  has(entryNumber: number): boolean {
    return this.urls.has(entryNumber);
  }

  /** Keep a playable copy of a dub. Resolves to its URL (null if none). */
  cache(entryNumber: number, source: DubSource): Promise<string | null> {
    const ready = this.urls.get(entryNumber);
    if (ready) return Promise.resolve(ready);
    const pending = this.loading.get(entryNumber);
    if (pending) return pending;

    const mime = safeAudioMime(source.audioMimeType);
    let job: Promise<string | null>;
    if (source.audioBase64) {
      const blob = base64ToBlob(source.audioBase64, mime);
      job = Promise.resolve(blob ? URL.createObjectURL(blob) : null);
    } else if (source.audioClipPath) {
      const direct = `${this.baseUrl()}${source.audioClipPath}`;
      job = fetch(direct)
        .then((res) => (res.ok ? res.blob() : Promise.reject(new Error(String(res.status)))))
        .then((blob) => URL.createObjectURL(blob.type ? blob : new Blob([blob], { type: mime })))
        // Can't copy it: play it straight from the server (CORS-enabled).
        .catch(() => direct);
    } else {
      job = Promise.resolve(null);
    }
    const tracked = job.then((url) => {
      this.loading.delete(entryNumber);
      if (url && !this.disposed) this.urls.set(entryNumber, url);
      else if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
      return this.disposed ? null : url;
    });
    this.loading.set(entryNumber, tracked);
    return tracked;
  }

  /**
   * Play dub `entryNumber` from its start. `onPlaying` fires when sound
   * actually starts (restart the clip there so they line up); `onEnded`
   * when it finishes.
   */
  async play(
    entryNumber: number,
    handlers: { onPlaying?: () => void; onEnded?: () => void } = {},
  ): Promise<PlayOutcome> {
    this.stop();
    const url = this.urls.get(entryNumber) ?? (await this.loading.get(entryNumber)) ?? null;
    if (!url || this.disposed) return "failed";

    const el = new Audio();
    el.preload = "auto";
    el.crossOrigin = "anonymous";
    this.el = el;
    const ctx = this.context();
    this.routed = false;
    if (ctx && ctx.state === "running" && this.analyser) {
      try {
        this.node = ctx.createMediaElementSource(el);
        this.node.connect(this.analyser);
        this.routed = true;
      } catch {
        this.node = null;
      }
    }
    el.addEventListener("playing", () => { if (this.el === el) handlers.onPlaying?.(); }, { once: true });
    el.addEventListener("ended", () => { if (this.el === el) handlers.onEnded?.(); }, { once: true });
    el.src = url;
    try {
      await el.play();
      return this.el === el ? "playing" : "failed";
    } catch (err) {
      if (this.el !== el) return "failed";
      const name = err instanceof DOMException ? err.name : "";
      return name === "NotAllowedError" ? "blocked" : "failed";
    }
  }

  stop(): void {
    const el = this.el;
    this.el = null;
    if (el) {
      el.pause();
      el.removeAttribute("src");
      try { el.load(); } catch { /* already torn down */ }
    }
    if (this.node) {
      try { this.node.disconnect(); } catch { /* not connected */ }
      this.node = null;
    }
    this.routed = false;
  }

  /** Fill `out` with meter levels for the playing dub; false when silent. */
  readLevels(out: Float32Array): boolean {
    if (!this.routed || !this.el || this.el.paused || !this.scratch) return false;
    return readMeterBars(this.analyser, this.scratch, out);
  }

  /** A lead-in blip: higher on the last count. Silent until unlocked. */
  blip(step: 3 | 2 | 1): void {
    const ctx = this.context();
    if (!ctx || ctx.state !== "running" || !this.fx) return;
    const at = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "triangle";
    osc.frequency.setValueAtTime(step === 1 ? 990 : 660, at);
    gain.gain.setValueAtTime(0.0001, at);
    gain.gain.exponentialRampToValueAtTime(0.5, at + 0.01);
    gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.16);
    osc.connect(gain).connect(this.fx);
    osc.start(at);
    osc.stop(at + 0.2);
  }

  /** Free every cached dub (results are over / component gone). */
  dispose(): void {
    this.disposed = true;
    this.stop();
    for (const url of this.urls.values()) {
      if (url.startsWith("blob:")) URL.revokeObjectURL(url);
    }
    this.urls.clear();
    this.loading.clear();
    if (this.ctx) void this.ctx.close().catch(() => {});
    this.ctx = null;
    this.analyser = null;
    this.fx = null;
  }
}
