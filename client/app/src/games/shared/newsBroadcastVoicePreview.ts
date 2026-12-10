/**
 * newsBroadcastVoicePreview.ts: the phone side of News Broadcast's voice
 * previews.
 *
 * The phone asks with `nb_preview_voice {voicePresetId}`; the server answers
 * privately with `nb_voice_preview` carrying the clip as base64 (or
 * "unavailable" / "rate_limited"). `VoicePreviewPlayer` keeps every clip it
 * receives as an object URL, so a voice is fetched once per phone, and plays
 * them through one reused <audio> element.
 *
 * iOS only lets an <audio> element start outside a tap once it has played
 * inside one, and a first preview arrives seconds after its tap. So the tap
 * that asks for a clip `prime()`s the element with a 10 ms silent blip; if the
 * browser still refuses, `play()` reports "blocked" and the phone shows the
 * clip as ready for a second tap. Previews never play on the TV.
 */

export type VoicePreviewStatus = "idle" | "loading" | "ready" | "playing" | "unavailable";

export interface VoicePreviewReply {
  voicePresetId: string;
  status: "ready" | "unavailable" | "rate_limited";
  /** base64 audio, with status "ready". */
  audio?: string;
  mimeType?: string;
  source?: "curated" | "synthesized";
}

/** Give up on a reply after this long (the server's own budget is 25 s). */
export const VOICE_PREVIEW_CLIENT_TIMEOUT_MS = 35_000;

/** 10 ms of 8 kHz silence: a valid WAV the element can play to unlock itself. */
const SILENT_WAV =
  "data:audio/wav;base64,UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==";

const AUDIO_MIME = /^audio\/[a-z0-9.+-]+$/;

/** Validate an `nb_voice_preview` message from the server. */
export function parseVoicePreviewReply(data: unknown): VoicePreviewReply | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as Record<string, unknown>;
  if (typeof raw.voicePresetId !== "string") return null;
  const status = raw.status;
  if (status !== "ready" && status !== "unavailable" && status !== "rate_limited") return null;
  if (status !== "ready") return { voicePresetId: raw.voicePresetId, status };
  if (typeof raw.audio !== "string" || raw.audio.length === 0) {
    return { voicePresetId: raw.voicePresetId, status: "unavailable" };
  }
  const mimeType = typeof raw.mimeType === "string" && AUDIO_MIME.test(raw.mimeType) ? raw.mimeType : "audio/mpeg";
  return {
    voicePresetId: raw.voicePresetId,
    status,
    audio: raw.audio,
    mimeType,
    source: raw.source === "curated" ? "curated" : "synthesized",
  };
}

/** Decode base64 to bytes; null when it isn't valid base64. */
export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> | null {
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes.length > 0 ? bytes : null;
  } catch {
    return null;
  }
}

/** The bit of HTMLAudioElement the player uses (tests pass a fake). */
export interface PreviewAudioElement {
  src: string;
  readonly paused: boolean;
  readonly ended: boolean;
  play(): Promise<void> | void;
  pause(): void;
  addEventListener(type: "playing" | "pause" | "ended" | "error", listener: () => void): void;
}

export interface VoicePreviewPlayerDeps {
  createAudio: () => PreviewAudioElement | null;
  createUrl: (bytes: Uint8Array<ArrayBuffer>, mimeType: string) => string | null;
  revokeUrl: (url: string) => void;
}

const browserDeps: VoicePreviewPlayerDeps = {
  createAudio: () => {
    if (typeof Audio === "undefined") return null;
    const audio = new Audio();
    audio.preload = "auto";
    return audio;
  },
  createUrl: (bytes, mimeType) => {
    if (typeof URL === "undefined" || typeof Blob === "undefined") return null;
    return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  },
  revokeUrl: (url) => {
    if (typeof URL !== "undefined") URL.revokeObjectURL(url);
  },
};

export type VoicePreviewPlayResult = "playing" | "blocked" | "failed";

export class VoicePreviewPlayer {
  private audio: PreviewAudioElement | null = null;
  private urls = new Map<string, string>();
  private current: string | null = null;
  private primed = false;

  /** `onChange(voiceId, playing)` fires when a clip starts and when it stops. */
  constructor(
    private readonly onChange: (voiceId: string, playing: boolean) => void,
    private readonly deps: VoicePreviewPlayerDeps = browserDeps,
  ) {}

  /** The voice playing right now, if any. */
  get playing(): string | null {
    return this.current;
  }

  has(voiceId: string): boolean {
    return this.urls.has(voiceId);
  }

  /** Keep a clip from the server. False when it can't be decoded. */
  store(voiceId: string, base64: string, mimeType: string): boolean {
    const bytes = base64ToBytes(base64);
    if (!bytes) return false;
    const url = this.deps.createUrl(bytes, mimeType);
    if (!url) return false;
    const old = this.urls.get(voiceId);
    if (old) this.deps.revokeUrl(old);
    this.urls.set(voiceId, url);
    return true;
  }

  /**
   * Call inside the tap that asks for a clip still loading: plays a silent
   * blip so iOS lets this element play the clip later, outside the tap.
   */
  prime(): void {
    if (this.primed) return;
    const audio = this.ensureAudio();
    if (!audio) return;
    this.primed = true;
    try {
      audio.src = SILENT_WAV;
      const started = audio.play();
      if (started) started.catch(() => undefined);
    } catch {
      // Priming is best effort; `play()` reports "blocked" if it mattered.
    }
  }

  /** Play a stored clip from the start, stopping whatever was playing. */
  async play(voiceId: string): Promise<VoicePreviewPlayResult> {
    const url = this.urls.get(voiceId);
    const audio = this.ensureAudio();
    if (!url || !audio) return "failed";
    const previous = this.current;
    if (previous && previous !== voiceId) this.onChange(previous, false);
    this.current = voiceId;
    try {
      // Setting src (even to the same URL) reloads, so a replay starts at 0.
      audio.src = url;
      await audio.play();
      return "playing";
    } catch (error) {
      if (this.current === voiceId) this.current = null;
      const name = error && typeof error === "object" && "name" in error ? String((error as { name: unknown }).name) : "";
      return name === "NotAllowedError" ? "blocked" : "failed";
    }
  }

  stop(): void {
    const voice = this.current;
    this.current = null;
    if (this.audio) {
      try {
        this.audio.pause();
      } catch {
        // Nothing to stop.
      }
    }
    if (voice) this.onChange(voice, false);
  }

  /** Stop and release every clip (component teardown). */
  destroy(): void {
    this.stop();
    for (const url of this.urls.values()) this.deps.revokeUrl(url);
    this.urls.clear();
    if (this.audio) {
      try {
        this.audio.src = "";
      } catch {
        // Already gone.
      }
    }
    this.audio = null;
  }

  private ensureAudio(): PreviewAudioElement | null {
    if (this.audio) return this.audio;
    const audio = this.deps.createAudio();
    if (!audio) return null;
    audio.addEventListener("playing", () => {
      if (this.current) this.onChange(this.current, true);
    });
    const stopped = () => {
      // A pause left over from the previous clip arrives after the next
      // clip's play() has already unpaused the element: ignore it.
      if (!this.current || (!audio.paused && !audio.ended)) return;
      const voice = this.current;
      this.current = null;
      this.onChange(voice, false);
    };
    audio.addEventListener("pause", stopped);
    audio.addEventListener("ended", stopped);
    audio.addEventListener("error", stopped);
    this.audio = audio;
    return audio;
  }
}
