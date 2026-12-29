/**
 * campfireMic.ts — Camp Fire's breath meter: the phone's mic, low-passed to
 * the band where blowing lives (≤ ~1.5 kHz), read as an RMS level in dBFS.
 *
 * The browser's voice processing (echo cancellation, noise suppression, auto
 * gain) is turned off for this capture: noise suppression is built to remove
 * exactly the steady broadband hiss a blow makes, and AGC would flatten the
 * level the detector compares against the room. A stream another game left
 * cached is reused (with the same constraints applied where the browser
 * allows) so there's no second permission prompt.
 *
 * Browsers start an AudioContext suspended until a user gesture: call
 * `unlock()` from a tap (the Strike taps do it for free) before the blow.
 * One instance per round; `close()` releases everything.
 *
 * After a background the phone can end the track (`ended`) or leave the
 * context suspended / interrupted: the game watches `mediaStream` and
 * `audioContext` (lib/mediaResume.ts) and opens a fresh meter when the track
 * died. "needs-gesture" means the browser wants a tap before the mic opens.
 */
import { ensureMicStream, resumeAudioContext, streamHasLiveAudio } from "../../lib/mediaResume";
import { rmsDb } from "./campfire";

export type MicOpenResult = "ok" | "denied" | "unsupported" | "insecure" | "error" | "needs-gesture";
export type MicState = "closed" | "idle" | "suspended" | "running";

const RAW_AUDIO: MediaTrackConstraints = {
  echoCancellation: false,
  noiseSuppression: false,
  autoGainControl: false,
};

type AudioCtor = typeof AudioContext;

function createAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const Ctor: AudioCtor | undefined =
    window.AudioContext ?? (window as unknown as { webkitAudioContext?: AudioCtor }).webkitAudioContext;
  if (!Ctor) return null;
  try {
    return new Ctor();
  } catch {
    return null;
  }
}

export class CampfireMic {
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private ownsStream = false;
  private source: MediaStreamAudioSourceNode | null = null;
  private filter: BiquadFilterNode | null = null;
  private analyser: AnalyserNode | null = null;
  private sink: GainNode | null = null;
  private floatBuf: Float32Array<ArrayBuffer> | null = null;
  private byteBuf: Uint8Array<ArrayBuffer> | null = null;
  private closed = false;

  /** Create or resume the AudioContext (suspended or interrupted). Call it from a tap. */
  unlock(): void {
    if (this.closed) return;
    if (!this.ctx) this.ctx = createAudioContext();
    void resumeAudioContext(this.ctx);
  }

  /** The mic stream feeding the meter (null until open). */
  get mediaStream(): MediaStream | null {
    return this.stream;
  }

  /** The meter's AudioContext (null until unlock / open). */
  get audioContext(): AudioContext | null {
    return this.ctx;
  }

  /** The meter was open but its track has ended (the phone took the mic back). */
  get ended(): boolean {
    return !!this.stream && !streamHasLiveAudio(this.stream);
  }

  get state(): MicState {
    if (this.closed) return "closed";
    if (!this.ctx || !this.analyser) return "idle";
    return this.ctx.state === "running" ? "running" : "suspended";
  }

  /**
   * Open the mic (or reuse a cached stream) and build the meter graph.
   * `fromGesture`: the player tapped to turn the mic on (may prompt again).
   * `rawAudio`: disable voice processing (default true); set false as a fallback
   * if raw constraints yield a muted/silent stream on a device.
   */
  async open(opts: { fromGesture?: boolean; rawAudio?: boolean } = {}): Promise<MicOpenResult> {
    if (this.closed) return "error";
    if (this.analyser) return "ok";
    if (typeof window === "undefined" || !window.isSecureContext) return "insecure";

    const useRaw = opts.rawAudio !== false;
    const got = await ensureMicStream({
      constraints: useRaw ? RAW_AUDIO : true,
      fromGesture: opts.fromGesture,
      cache: true,
    });
    if (got.status !== "ok" || !got.stream) return got.status === "ok" ? "error" : got.status;
    const stream = got.stream;
    // Cached stream is owned by permissions.ts and released when leaving the game,
    // so subsequent rounds reuse it without triggering another browser prompt.
    const owns = false;
    if (useRaw && got.source !== "new") {
      for (const track of stream.getAudioTracks()) {
        void track.applyConstraints(RAW_AUDIO).catch(() => {});
      }
    }

    if (this.closed) {
      return "error";
    }
    this.stream = stream;
    this.ownsStream = owns;

    if (!this.ctx) this.ctx = createAudioContext();
    const ctx = this.ctx;
    if (!ctx) return "unsupported";
    try {
      this.source = ctx.createMediaStreamSource(stream);
      this.filter = ctx.createBiquadFilter();
      this.filter.type = "lowpass";
      this.filter.frequency.value = 1500;
      this.filter.Q.value = 0.707;
      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0;
      // A silent sink keeps the graph pulled on every browser without
      // playing the mic back.
      this.sink = ctx.createGain();
      this.sink.gain.value = 0;
      this.source.connect(this.filter);
      this.filter.connect(this.analyser);
      this.analyser.connect(this.sink);
      this.sink.connect(ctx.destination);
      this.floatBuf = new Float32Array(this.analyser.fftSize);
      this.byteBuf = new Uint8Array(this.analyser.fftSize);
    } catch {
      this.analyser = null;
      return "error";
    }
    void resumeAudioContext(ctx);
    return "ok";
  }

  /** Low-band level in dBFS; null while not running; −Infinity on digital
   * silence (a live mic always has some noise — silence means it's dead). */
  readDb(): number | null {
    if (this.state !== "running" || !this.analyser) return null;
    const a = this.analyser;
    if (typeof a.getFloatTimeDomainData === "function" && this.floatBuf) {
      a.getFloatTimeDomainData(this.floatBuf);
      return rmsDb(this.floatBuf);
    }
    if (!this.byteBuf) return null;
    a.getByteTimeDomainData(this.byteBuf);
    const centred = Array.from(this.byteBuf, (b) => (b - 128) / 128);
    return rmsDb(centred);
  }

  close(): void {
    this.closed = true;
    for (const node of [this.source, this.filter, this.analyser, this.sink]) {
      try { node?.disconnect(); } catch { /* already gone */ }
    }
    this.source = null;
    this.filter = null;
    this.analyser = null;
    this.sink = null;
    if (this.stream && this.ownsStream) this.stream.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.ctx) void this.ctx.close().catch(() => {});
    this.ctx = null;
  }
}
