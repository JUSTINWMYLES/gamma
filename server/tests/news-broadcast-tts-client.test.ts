/**
 * server/tests/news-broadcast-tts-client.test.ts
 *
 * Unit tests for the News Broadcast TTS API client (Q3):
 * disabled when TTS_API_URL unset, request shapes, error and
 * timeout handling (submit, poll, priority, artifact fetch).
 *
 * The global fetch is stubbed — no network access. The module reads
 * process.env.TTS_API_URL at call time, so tests set it per-case.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

// ── Part A: ttsApiClient unit tests (stubbed global fetch) ──────────────────
// Imported statically; the module reads process.env.TTS_API_URL at call time.

import {
  createTTSJob,
  deleteRoomArtifacts,
  fetchAvailableVoices,
  fetchTTSArtifact,
  fetchVoicePreviewClip,
  getTTSJob,
  isTTSEnabled,
  MAX_VOICE_PREVIEW_BYTES,
  updateTTSJobPriority,
} from "../src/games/registry-45-news-broadcast/ttsApiClient";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("ttsApiClient", () => {
  const originalEnv = process.env.TTS_API_URL;
  const originalToken = process.env.TTS_API_TOKEN;

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.TTS_API_URL;
    else process.env.TTS_API_URL = originalEnv;
    if (originalToken === undefined) delete process.env.TTS_API_TOKEN;
    else process.env.TTS_API_TOKEN = originalToken;
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is disabled when TTS_API_URL is unset or blank", () => {
    delete process.env.TTS_API_URL;
    expect(isTTSEnabled()).toBe(false);
    process.env.TTS_API_URL = "   ";
    expect(isTTSEnabled()).toBe(false);
  });

  it("returns null/empty without calling fetch when disabled", async () => {
    delete process.env.TTS_API_URL;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(await createTTSJob({
      roomId: "r", roundId: "round-1", playerId: "p1", locale: "en",
      voicePresetId: "anchor_classic_a", text: "Hello.", priority: "blocker",
      estimatedSpeechMs: 3000,
    })).toBeNull();
    expect(await getTTSJob("job-1")).toBeNull();
    expect(await fetchAvailableVoices()).toEqual([]);
    expect(await fetchTTSArtifact("job-1")).toBeNull();
    await deleteRoomArtifacts("r");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("createTTSJob POSTs JSON to /tts/jobs and returns the parsed job", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000/";
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ id: "job-9", status: "queued", voicePresetId: "anchor_classic_a" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const payload = {
      roomId: "room-1", roundId: "round-1", playerId: "p1", locale: "en",
      voicePresetId: "anchor_classic_a", text: "Breaking news.", priority: "blocker" as const,
      estimatedSpeechMs: 4200,
    };
    const job = await createTTSJob(payload);

    expect(job?.id).toBe("job-9");
    expect(job?.status).toBe("queued");
    const [url, init] = fetchMock.mock.calls[0];
    // Trailing slash on the base URL is stripped.
    expect(url).toBe("http://tts.internal:9000/tts/jobs");
    expect(init.method).toBe("POST");
    expect(init.headers.get("Content-Type")).toBe("application/json");
    expect(JSON.parse(init.body as string)).toEqual(payload);
  });

  it("getTTSJob URL-encodes the job id and returns null on non-OK status", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ id: "a/b", status: "processing" }))
      .mockResolvedValueOnce(jsonResponse({ error: "nope" }, 404));
    vi.stubGlobal("fetch", fetchMock);

    const job = await getTTSJob("a/b");
    expect(job?.status).toBe("processing");
    expect(fetchMock.mock.calls[0][0]).toBe("http://tts.internal:9000/tts/jobs/a%2Fb");

    expect(await getTTSJob("missing")).toBeNull();
  });

  it("updateTTSJobPriority PATCHes the priority endpoint", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000";
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ id: "job-1", status: "queued" }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const job = await updateTTSJobPriority("job-1", "next");

    expect(job?.id).toBe("job-1");
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://tts.internal:9000/tts/jobs/job-1/priority");
    expect(init.method).toBe("PATCH");
    expect(JSON.parse(init.body as string)).toEqual({ priority: "next" });
  });

  it("fetchTTSArtifact returns bytes and content type on success", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000";
    const audio = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(audio, {
        status: 200,
        headers: { "content-type": "audio/mpeg", "cache-control": "max-age=60" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchTTSArtifact("job-1");

    expect(result?.ok).toBe(true);
    if (result?.ok) {
      expect(Buffer.from(result.bytes)).toEqual(Buffer.from(audio));
      expect(result.contentType).toBe("audio/mpeg");
      expect(result.cacheControl).toBe("max-age=60");
    }
  });

  it("fetchTTSArtifact surfaces the API error message on failure", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: "job expired" }, 410))
      .mockResolvedValueOnce(new Response("boom", { status: 500, headers: { "content-type": "text/plain" } }));
    vi.stubGlobal("fetch", fetchMock);

    const jsonErr = await fetchTTSArtifact("job-1");
    expect(jsonErr?.ok).toBe(false);
    if (jsonErr && !jsonErr.ok) {
      expect(jsonErr.status).toBe(410);
      expect(jsonErr.error).toBe("job expired");
    }

    const textErr = await fetchTTSArtifact("job-1");
    expect(textErr?.ok).toBe(false);
    if (textErr && !textErr.ok) {
      expect(textErr.status).toBe(500);
      expect(textErr.error).toBe("boom");
    }
  });

  it("fetchVoicePreviewClip GETs the voice's curated clip with the token", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000/";
    process.env.TTS_API_TOKEN = "tok";
    const clip = new Uint8Array([73, 68, 51, 4]);
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(clip, { status: 200, headers: { "content-type": "audio/mpeg" } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const result = await fetchVoicePreviewClip("anchor classic/a");

    expect(fetchMock.mock.calls[0][0]).toBe("http://tts.internal:9000/tts/voices/anchor%20classic%2Fa/preview");
    expect(fetchMock.mock.calls[0][1].headers.get("Authorization")).toBe("Bearer tok");
    expect(result?.ok).toBe(true);
    if (result?.ok) expect(Buffer.from(result.bytes)).toEqual(Buffer.from(clip));
  });

  it("fetchVoicePreviewClip reports a 404 (no curated clip) and refuses oversized clips", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000";
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(jsonResponse({ error: "no curated preview for this voice" }, 404))
      .mockResolvedValueOnce(new Response(new Uint8Array(MAX_VOICE_PREVIEW_BYTES + 1), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const missing = await fetchVoicePreviewClip("anchor_classic_a");
    expect(missing).toEqual({ ok: false, status: 404, error: "no curated preview for this voice" });

    const huge = await fetchVoicePreviewClip("anchor_classic_a");
    expect(huge?.ok).toBe(false);
    if (huge && !huge.ok) expect(huge.error).toBe("Voice preview too large");
  });

  it("fetchVoicePreviewClip returns null without calling fetch when TTS is off", async () => {
    delete process.env.TTS_API_URL;
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    expect(await fetchVoicePreviewClip("anchor_classic_a")).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends Authorization: Bearer <token> when TTS_API_TOKEN is set (D3)", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000";
    process.env.TTS_API_TOKEN = "shared-secret-token";
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(jsonResponse({ id: "job-1", status: "queued" })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await getTTSJob("job-1");
    expect(fetchMock.mock.calls[0][1].headers.get("Authorization")).toBe(
      "Bearer shared-secret-token",
    );

    await createTTSJob({
      roomId: "r", roundId: "round-1", playerId: "p1", locale: "en",
      voicePresetId: "anchor_classic_a", text: "Hello.", priority: "blocker",
      estimatedSpeechMs: 3000,
    });
    expect(fetchMock.mock.calls[1][1].headers.get("Authorization")).toBe(
      "Bearer shared-secret-token",
    );
  });

  it("sends no Authorization header when TTS_API_TOKEN is unset or blank (dev open mode)", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000";
    const fetchMock = vi.fn().mockImplementation(() =>
      Promise.resolve(jsonResponse({ id: "job-1", status: "queued" })),
    );
    vi.stubGlobal("fetch", fetchMock);

    delete process.env.TTS_API_TOKEN;
    await getTTSJob("job-1");
    expect(fetchMock.mock.calls[0][1].headers.has("Authorization")).toBe(false);

    process.env.TTS_API_TOKEN = "   ";
    await getTTSJob("job-1");
    expect(fetchMock.mock.calls[1][1].headers.has("Authorization")).toBe(false);
  });

  it("returns null when the request throws (network error)", async () => {
    process.env.TTS_API_URL = "http://tts.internal:9000";
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect(await getTTSJob("job-1")).toBeNull();
    expect(await fetchTTSArtifact("job-1")).toBeNull();
  });

  it("aborts requests after the built-in timeout and returns null", async () => {
    vi.useFakeTimers();
    process.env.TTS_API_URL = "http://tts.internal:9000";
    // Never resolves on its own; rejects when the client aborts.
    vi.stubGlobal("fetch", vi.fn().mockImplementation(
      (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted", "AbortError")));
      }),
    ));
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const promise = getTTSJob("job-1");
    await vi.advanceTimersByTimeAsync(8_000);

    expect(await promise).toBeNull();
  });
});

