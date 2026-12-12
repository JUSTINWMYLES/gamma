/**
 * Cloud speech engines for News Broadcast: Azure AI Speech and Google Cloud
 * Text-to-Speech, both called over plain REST (no SDKs).
 *
 * An engine turns one line of text into MP3 bytes. It never throws: every
 * failure comes back classified, so the job queue can decide what to do:
 *
 *  - `auth`      the key is wrong, expired or not allowed: stop using the engine;
 *  - `retryable` throttled (429), timed out, network or server error: retry later;
 *  - `rejected`  the request itself was refused (bad voice, bad input): give up.
 *
 * Keys stay on the server: they are read from the environment and are never
 * logged or sent to clients.
 */
import type { EngineVoice, TTSEngineName } from "./voices";

/** The largest clip accepted from an engine (a 150-character read is ~100 KB). */
export const MAX_ENGINE_AUDIO_BYTES = 2 * 1024 * 1024;

export type EngineFailure = {
  ok: false;
  kind: "auth" | "retryable" | "rejected";
  /** HTTP status, or 0 for a network error or timeout. */
  status: number;
  error: string;
  /** From a 429/503 Retry-After header. */
  retryAfterMs?: number;
};

export type SynthesisOutcome = { ok: true; audio: Buffer; mimeType: string } | EngineFailure;
export type ProbeOutcome = { ok: true } | EngineFailure;

export interface TTSEngine {
  readonly name: TTSEngineName;
  /** For logs, e.g. "azure (eastus)". Never contains a key. */
  readonly description: string;
  synthesize(text: string, voice: EngineVoice, signal: AbortSignal): Promise<SynthesisOutcome>;
  /** A cheap authenticated call (lists voices; costs no characters). */
  probe(signal: AbortSignal): Promise<ProbeOutcome>;
}

// ── Shared helpers ──────────────────────────────────────────────────────────

const USER_AGENT = "gamma-server";

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(header);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

async function readErrorText(res: Response): Promise<string> {
  try {
    return (await res.text()).replace(/\s+/g, " ").trim().slice(0, 300);
  } catch {
    return "";
  }
}

function classifyStatus(status: number): EngineFailure["kind"] {
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status === 429 || status >= 500) return "retryable";
  return "rejected";
}

async function httpFailure(res: Response, label: string): Promise<EngineFailure> {
  const detail = await readErrorText(res);
  return {
    ok: false,
    kind: classifyStatus(res.status),
    status: res.status,
    error: `${label} returned ${res.status}${detail ? `: ${detail}` : ""}`,
    retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")),
  };
}

function networkFailure(error: unknown, signal: AbortSignal, label: string): EngineFailure {
  const reason = signal.aborted ? "timed out" : error instanceof Error ? error.message : String(error);
  return { ok: false, kind: "retryable", status: 0, error: `${label} ${reason}` };
}

/** Read a body, refusing anything over `maxBytes`. */
async function readCapped(res: Response, maxBytes: number): Promise<Buffer | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return null;
  const bytes = Buffer.from(await res.arrayBuffer());
  return bytes.byteLength > maxBytes ? null : bytes;
}

/** Control characters out, whitespace collapsed. */
function cleanText(text: string): string {
  // eslint-disable-next-line no-control-regex -- stripping control characters is the point
  return text.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

/** "en-US-GuyNeural" → "en-US". */
function languageOf(voiceName: string): string {
  const [lang, region] = voiceName.split("-");
  return lang && region ? `${lang}-${region}` : "en-US";
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

// ── Azure AI Speech ─────────────────────────────────────────────────────────

const AZURE_OUTPUT_FORMAT = "audio-24khz-48kbitrate-mono-mp3";

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** SSML for one line in one voice, with its style and prosody. */
export function buildAzureSsml(text: string, voice: EngineVoice): string {
  let body = escapeXml(cleanText(text));
  const prosody: string[] = [];
  if (voice.rate !== undefined && voice.rate !== 1) {
    const percent = Math.round((clamp(voice.rate, 0.5, 2) - 1) * 100);
    prosody.push(`rate="${percent >= 0 ? "+" : ""}${percent}%"`);
  }
  if (voice.pitch !== undefined && voice.pitch !== 0) {
    const semitones = Math.round(clamp(voice.pitch, -12, 12));
    prosody.push(`pitch="${semitones >= 0 ? "+" : ""}${semitones}st"`);
  }
  if (prosody.length > 0) body = `<prosody ${prosody.join(" ")}>${body}</prosody>`;
  if (voice.style) body = `<mstts:express-as style="${escapeXml(voice.style)}">${body}</mstts:express-as>`;
  const lang = languageOf(voice.name);
  return (
    `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" ` +
    `xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${lang}">` +
    `<voice name="${escapeXml(voice.name)}">${body}</voice></speak>`
  );
}

export class AzureEngine implements TTSEngine {
  readonly name = "azure" as const;
  readonly description: string;
  private readonly synthesizeUrl: string;
  private readonly voicesUrl: string;

  constructor(
    private readonly key: string,
    opts: { region?: string; endpoint?: string },
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {
    const base = opts.endpoint
      ? opts.endpoint.replace(/\/+$/, "").replace(/\/cognitiveservices\/v1$/, "")
      : `https://${opts.region}.tts.speech.microsoft.com`;
    this.synthesizeUrl = `${base}/cognitiveservices/v1`;
    this.voicesUrl = `${base}/cognitiveservices/voices/list`;
    this.description = opts.endpoint ? `azure (${new URL(base).host})` : `azure (${opts.region})`;
  }

  async synthesize(text: string, voice: EngineVoice, signal: AbortSignal): Promise<SynthesisOutcome> {
    try {
      const res = await this.fetchImpl(this.synthesizeUrl, {
        method: "POST",
        headers: {
          "Ocp-Apim-Subscription-Key": this.key,
          "Content-Type": "application/ssml+xml",
          "X-Microsoft-OutputFormat": AZURE_OUTPUT_FORMAT,
          "User-Agent": USER_AGENT,
        },
        body: buildAzureSsml(text, voice),
        signal,
      });
      if (!res.ok) return await httpFailure(res, "Azure Speech");
      const audio = await readCapped(res, MAX_ENGINE_AUDIO_BYTES);
      if (!audio || audio.byteLength === 0) {
        return { ok: false, kind: "rejected", status: res.status, error: "Azure Speech returned no usable audio" };
      }
      return { ok: true, audio, mimeType: "audio/mpeg" };
    } catch (error) {
      return networkFailure(error, signal, "Azure Speech");
    }
  }

  async probe(signal: AbortSignal): Promise<ProbeOutcome> {
    try {
      const res = await this.fetchImpl(this.voicesUrl, {
        headers: { "Ocp-Apim-Subscription-Key": this.key, "User-Agent": USER_AGENT },
        signal,
      });
      if (!res.ok) return await httpFailure(res, "Azure Speech");
      await res.body?.cancel().catch(() => {});
      return { ok: true };
    } catch (error) {
      return networkFailure(error, signal, "Azure Speech");
    }
  }
}

// ── Google Cloud Text-to-Speech ─────────────────────────────────────────────

const GOOGLE_BASE = "https://texttospeech.googleapis.com/v1";

/** Google answers a bad API key with 400 INVALID_ARGUMENT, not 401. */
function isGoogleKeyError(detail: string): boolean {
  return /API key not valid|API_KEY_INVALID|API key expired/i.test(detail);
}

export class GoogleEngine implements TTSEngine {
  readonly name = "google" as const;
  readonly description = "google";
  /** Voices that refused speakingRate/pitch (400); they read at normal prosody. */
  private readonly plainVoices = new Set<string>();

  constructor(
    private readonly apiKey: string,
    private readonly fetchImpl: typeof fetch = (...args) => fetch(...args),
  ) {}

  async synthesize(text: string, voice: EngineVoice, signal: AbortSignal): Promise<SynthesisOutcome> {
    const withProsody = !this.plainVoices.has(voice.name) && (voice.rate !== undefined || voice.pitch !== undefined);
    const first = await this.request(text, voice, withProsody, signal);
    // Some voice families (Chirp, Journey) refuse prosody controls: read the
    // line plainly instead of failing it, and remember the voice.
    if (!first.ok && first.kind === "rejected" && first.status === 400 && withProsody) {
      this.plainVoices.add(voice.name);
      return this.request(text, voice, false, signal);
    }
    return first;
  }

  private async request(
    text: string,
    voice: EngineVoice,
    withProsody: boolean,
    signal: AbortSignal,
  ): Promise<SynthesisOutcome> {
    const audioConfig: Record<string, unknown> = { audioEncoding: "MP3" };
    if (withProsody && voice.rate !== undefined) audioConfig.speakingRate = clamp(voice.rate, 0.25, 4);
    if (withProsody && voice.pitch !== undefined) audioConfig.pitch = clamp(voice.pitch, -20, 20);
    try {
      const res = await this.fetchImpl(`${GOOGLE_BASE}/text:synthesize`, {
        method: "POST",
        headers: { "X-Goog-Api-Key": this.apiKey, "Content-Type": "application/json", "User-Agent": USER_AGENT },
        body: JSON.stringify({
          input: { text: cleanText(text) },
          voice: { languageCode: languageOf(voice.name), name: voice.name },
          audioConfig,
        }),
        signal,
      });
      if (!res.ok) return await this.failure(res);
      // Base64 inflates by 4/3; allow for the JSON wrapper too.
      const raw = await readCapped(res, Math.ceil(MAX_ENGINE_AUDIO_BYTES * 1.4) + 1024);
      const audioContent = raw ? (JSON.parse(raw.toString("utf8")) as { audioContent?: unknown }).audioContent : undefined;
      const audio = typeof audioContent === "string" ? Buffer.from(audioContent, "base64") : null;
      if (!audio || audio.byteLength === 0 || audio.byteLength > MAX_ENGINE_AUDIO_BYTES) {
        return { ok: false, kind: "rejected", status: res.status, error: "Google TTS returned no usable audio" };
      }
      return { ok: true, audio, mimeType: "audio/mpeg" };
    } catch (error) {
      return networkFailure(error, signal, "Google TTS");
    }
  }

  async probe(signal: AbortSignal): Promise<ProbeOutcome> {
    try {
      const res = await this.fetchImpl(`${GOOGLE_BASE}/voices?languageCode=en-US`, {
        headers: { "X-Goog-Api-Key": this.apiKey, "User-Agent": USER_AGENT },
        signal,
      });
      if (!res.ok) return await this.failure(res);
      await res.body?.cancel().catch(() => {});
      return { ok: true };
    } catch (error) {
      return networkFailure(error, signal, "Google TTS");
    }
  }

  private async failure(res: Response): Promise<EngineFailure> {
    const failure = await httpFailure(res, "Google TTS");
    if (failure.status === 400 && isGoogleKeyError(failure.error)) failure.kind = "auth";
    return failure;
  }
}

// ── Configuration ───────────────────────────────────────────────────────────

export type EngineConfig =
  | { engine: TTSEngine; problem?: undefined }
  | { engine: null; problem?: string };

function env(source: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = source[name]?.trim();
  return value ? value : undefined;
}

/**
 * The engine `TTS_ENGINE` names, or null when speech is off. A problem string
 * explains a setting that asks for an engine but cannot start it.
 */
export function engineFromEnv(source: NodeJS.ProcessEnv = process.env): EngineConfig {
  const choice = env(source, "TTS_ENGINE")?.toLowerCase();
  if (!choice || choice === "none" || choice === "off") return { engine: null };

  if (choice === "azure") {
    const key = env(source, "AZURE_SPEECH_KEY");
    const region = env(source, "AZURE_SPEECH_REGION")?.toLowerCase();
    const endpoint = env(source, "AZURE_SPEECH_ENDPOINT");
    if (!key) return { engine: null, problem: "TTS_ENGINE=azure needs AZURE_SPEECH_KEY" };
    if (endpoint) {
      if (!/^https:\/\/[^/\s]+/i.test(endpoint)) {
        return { engine: null, problem: "AZURE_SPEECH_ENDPOINT must be an https:// URL" };
      }
      return { engine: new AzureEngine(key, { endpoint }) };
    }
    if (!region || !/^[a-z0-9]+$/.test(region)) {
      return { engine: null, problem: "TTS_ENGINE=azure needs AZURE_SPEECH_REGION (e.g. eastus)" };
    }
    return { engine: new AzureEngine(key, { region }) };
  }

  if (choice === "google") {
    const key = env(source, "GOOGLE_TTS_API_KEY");
    if (!key) return { engine: null, problem: "TTS_ENGINE=google needs GOOGLE_TTS_API_KEY" };
    return { engine: new GoogleEngine(key) };
  }

  return { engine: null, problem: `TTS_ENGINE=${choice} is not an engine (use azure or google)` };
}
