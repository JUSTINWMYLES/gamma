import type { VoiceOption } from "./newsBroadcastLogic";

const DEFAULT_TTS_TIMEOUT_MS = 8_000;

interface TTSJobResponse {
  id: string;
  status: string;
  mimeType?: string;
  durationMs?: number;
  artifactKey?: string;
  voicePresetId?: string;
}

export type TTSArtifactFetchResult =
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

function ttsApiUrl(): string | null {
  const base = process.env.TTS_API_URL?.trim();
  return base ? base.replace(/\/$/, "") : null;
}

/**
 * Shared bearer token provisioned by the operator (Secret `<instance>-tts-api-auth`)
 * and enforced by the TTS API when set. Unset = dev open mode (no header sent).
 */
function ttsApiToken(): string | null {
  const token = process.env.TTS_API_TOKEN?.trim();
  return token ? token : null;
}

/** GX-10 / SRV-11: largest artifact the proxy will buffer. */
export const MAX_TTS_ARTIFACT_BYTES = 10 * 1024 * 1024;

/**
 * Perform a TTS API request and read its body INSIDE the same timeout and
 * try/catch. Previously the abort timer was cleared as soon as headers
 * arrived and bodies were read outside any try/catch, so a stalled or reset
 * body hung `runRound` or became an unhandled rejection that killed the
 * process (via the HTTP proxy route).
 */
async function request<T>(
  path: string,
  init: RequestInit | undefined,
  read: (res: Response) => Promise<T>,
): Promise<T | null> {
  const base = ttsApiUrl();
  if (!base) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), DEFAULT_TTS_TIMEOUT_MS);
  try {
    const headers = new Headers(init?.headers);
    if (init?.body && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    const token = ttsApiToken();
    if (token && !headers.has("Authorization")) {
      headers.set("Authorization", `Bearer ${token}`);
    }

    const res = await fetch(`${base}${path}`, {
      ...init,
      headers,
      signal: controller.signal,
    });
    return await read(res);
  } catch (error) {
    console.warn(`[NewsBroadcast] TTS API ${path} request failed:`, error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T | null> {
  return request<T | null>(path, init, async (res) => {
    if (!res.ok) {
      console.warn(`[NewsBroadcast] TTS API ${path} failed with status ${res.status}`);
      return null;
    }
    if (res.status === 204) return null;
    return await res.json() as T;
  });
}

async function readErrorMessage(res: Response): Promise<string | null> {
  try {
    const contentType = res.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType.includes("application/json")) {
      const payload = await res.json() as { error?: unknown; message?: unknown };
      if (typeof payload.error === "string" && payload.error.trim()) return payload.error;
      if (typeof payload.message === "string" && payload.message.trim()) return payload.message;
      return null;
    }

    const text = (await res.text()).trim();
    return text ? text : null;
  } catch {
    return null;
  }
}

export async function fetchAvailableVoices(): Promise<VoiceOption[]> {
  const response = await fetchJson<{ voices?: VoiceOption[] }>("/tts/voices");
  return response?.voices ?? [];
}

export async function createTTSJob(payload: {
  roomId: string;
  roundId: string;
  playerId: string;
  locale: string;
  voicePresetId: string;
  text: string;
  priority: "blocker" | "next" | "background";
  estimatedSpeechMs: number;
  /**
   * Deterministic key (`roomId:roundId:playerId`) so a retried POST after a
   * client-side timeout resolves to the SAME job instead of creating a
   * duplicate synthesis (2.19 / T15).
   */
  idempotencyKey?: string;
}): Promise<TTSJobResponse | null> {
  return fetchJson<TTSJobResponse>("/tts/jobs", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export async function getTTSJob(jobId: string): Promise<TTSJobResponse | null> {
  return fetchJson<TTSJobResponse>(`/tts/jobs/${encodeURIComponent(jobId)}`);
}

export async function updateTTSJobPriority(
  jobId: string,
  priority: "blocker" | "next" | "background",
): Promise<TTSJobResponse | null> {
  return fetchJson<TTSJobResponse>(`/tts/jobs/${encodeURIComponent(jobId)}/priority`, {
    method: "PATCH",
    body: JSON.stringify({ priority }),
  });
}

export async function deleteRoomArtifacts(roomId: string): Promise<void> {
  await fetchJson(`/tts/rooms/${encodeURIComponent(roomId)}/artifacts`, {
    method: "DELETE",
  });
}

/** Read an audio response body, refusing anything over `maxBytes`. */
async function readAudioResponse(res: Response, maxBytes: number, label: string): Promise<TTSArtifactFetchResult> {
  if (!res.ok) {
    return {
      ok: false,
      status: res.status,
      error: (await readErrorMessage(res)) ?? `${label} request failed with status ${res.status}`,
    };
  }
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > maxBytes) {
    return { ok: false, status: 502, error: `${label} too large` };
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    return { ok: false, status: 502, error: `${label} too large` };
  }
  return {
    ok: true,
    status: res.status,
    bytes,
    contentType: res.headers.get("content-type") ?? "audio/mpeg",
    cacheControl: res.headers.get("cache-control") ?? undefined,
  };
}

export async function fetchTTSArtifact(jobId: string): Promise<TTSArtifactFetchResult | null> {
  return request<TTSArtifactFetchResult>(
    `/tts/jobs/${encodeURIComponent(jobId)}/artifact`,
    undefined,
    (res) => readAudioResponse(res, MAX_TTS_ARTIFACT_BYTES, "TTS artifact"),
  );
}

/** Largest curated voice preview clip the game will take (a few seconds of speech). */
export const MAX_VOICE_PREVIEW_BYTES = 512 * 1024;

/**
 * The curated preview clip the voices manifest packages for a voice
 * (`previewPath`), served by the TTS API at `GET /tts/voices/:id/preview`.
 * A 404 means the voice has none: the caller synthesises a preview instead.
 */
export async function fetchVoicePreviewClip(voicePresetId: string): Promise<TTSArtifactFetchResult | null> {
  return request<TTSArtifactFetchResult>(
    `/tts/voices/${encodeURIComponent(voicePresetId)}/preview`,
    undefined,
    (res) => readAudioResponse(res, MAX_VOICE_PREVIEW_BYTES, "Voice preview"),
  );
}

export function isTTSEnabled(): boolean {
  return Boolean(ttsApiUrl());
}
