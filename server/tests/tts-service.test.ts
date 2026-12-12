/**
 * server/tests/tts-service.test.ts
 *
 * In-server text-to-speech (src/tts): the job queue (dedup, priorities,
 * concurrency, per-minute limit, retries, key failure and circuit breaker,
 * daily character cap, room cleanup), the clip store, MP3 duration, the
 * audio route (byte ranges) and per-pod paths. A fake engine stands in for
 * Azure/Google.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ClipStore, MemoryClips, type ClipBucket, type StoredClip } from "../src/tts/clipStore";
import type { SynthesisOutcome, TTSEngine } from "../src/tts/engines";
import {
  resetTTSAudioPathForTests,
  setTTSServiceForTests,
  ttsAudioPath,
  TTSService,
  VOICE_PREVIEW_ROOM_ID,
  type CreateTTSJobRequest,
  type TTSServiceOptions,
} from "../src/tts";
import { handleTTSAudio, parseByteRange } from "../src/tts/audioRoute";
import { mp3DurationMs } from "../src/tts/mp3";
import { voiceOptions, VOICE_PRESETS } from "../src/tts/voices";
import { stripPerPodPrefix } from "../src/drain";

/** MPEG-2 Layer III, 48 kbps, 24 kHz: 144-byte frames of 24 ms each. */
function mp3(frames: number): Buffer {
  const frame = Buffer.alloc(144);
  frame[0] = 0xff;
  frame[1] = 0xf3;
  frame[2] = 0x64;
  frame[3] = 0xc4;
  return Buffer.concat(Array.from({ length: frames }, () => frame));
}

type Pending = { text: string; voice: string; resolve: (outcome: SynthesisOutcome) => void };

/** An engine whose calls wait until the test answers them. */
function manualEngine() {
  const pending: Pending[] = [];
  const engine: TTSEngine = {
    name: "azure",
    description: "fake azure",
    synthesize: vi.fn(
      (text, voice) => new Promise<SynthesisOutcome>((resolve) => pending.push({ text, voice: voice.name, resolve })),
    ),
    probe: vi.fn(async () => ({ ok: true as const })),
  };
  const ok = (frames = 50): SynthesisOutcome => ({ ok: true, audio: mp3(frames), mimeType: "audio/mpeg" });
  return { engine, pending, ok };
}

/** An engine that answers every call at once with the next scripted outcome. */
function scriptedEngine(...outcomes: SynthesisOutcome[]) {
  const engine: TTSEngine = {
    name: "google",
    description: "fake google",
    synthesize: vi.fn(async (): Promise<SynthesisOutcome> => outcomes.shift() ?? { ok: true, audio: mp3(10), mimeType: "audio/mpeg" }),
    probe: vi.fn(async () => ({ ok: true as const })),
  };
  return engine;
}

function service(engine: TTSEngine | null, opts: Partial<TTSServiceOptions> = {}) {
  return new TTSService({
    engine,
    store: new ClipStore(new MemoryClips(4 * 1024 * 1024)),
    sleep: async () => {},
    ...opts,
  });
}

function request(overrides: Partial<CreateTTSJobRequest> = {}): CreateTTSJobRequest {
  return {
    roomId: "room-1",
    roundId: "r1",
    playerId: "p1",
    locale: "en",
    voicePresetId: "anchor_classic_a",
    text: "Raccoon elected mayor. Details at eleven.",
    priority: "next",
    estimatedSpeechMs: 3_000,
    ...overrides,
  };
}

/** Let every queued promise callback run (a macrotask drains the microtask queue). */
async function flush(times = 3) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  vi.restoreAllMocks();
  setTTSServiceForTests(null);
  resetTTSAudioPathForTests();
  delete process.env.GAMMA_PUBLIC_ADDRESS;
  delete process.env.POD_NAME;
});

describe("voice catalogue", () => {
  it("maps every preset to an Azure and a Google voice, all offered when speech is on", () => {
    expect(VOICE_PRESETS).toHaveLength(8);
    for (const preset of VOICE_PRESETS) {
      expect(preset.azure.name).toMatch(/^[a-z]{2}-[A-Z]{2}-\w+Neural$/);
      expect(preset.google.name).toMatch(/^[a-z]{2}-[A-Z]{2}-/);
    }
    expect(voiceOptions().every((voice) => voice.available)).toBe(true);
    expect(new Set(voiceOptions().map((voice) => voice.id)).size).toBe(8);
  });
});

describe("mp3DurationMs", () => {
  it("sums frame durations, skipping an ID3 tag", () => {
    expect(mp3DurationMs(mp3(50))).toBe(1_200);
    const id3 = Buffer.from([0x49, 0x44, 0x33, 3, 0, 0, 0, 0, 0, 20, ...Buffer.alloc(20)]);
    expect(mp3DurationMs(Buffer.concat([id3, mp3(25)]))).toBe(600);
  });

  it("is undefined for something that is not MP3", () => {
    expect(mp3DurationMs(Buffer.from("not audio at all"))).toBeUndefined();
    expect(mp3DurationMs(Buffer.alloc(0))).toBeUndefined();
  });
});

describe("TTSService jobs", () => {
  it("is disabled without an engine and creates nothing", async () => {
    const svc = service(null);
    expect(svc.isEnabled()).toBe(false);
    expect(await svc.createJob(request())).toBeNull();
    expect(svc.describe()).toMatch(/captions only/);
  });

  it("synthesises a job and serves the clip with its duration", async () => {
    const { engine, pending, ok } = manualEngine();
    const svc = service(engine);

    const job = await svc.createJob(request());
    expect(job).toMatchObject({ status: "processing", voicePresetId: "anchor_classic_a" });
    expect(job!.id).toMatch(/^rm-[0-9a-f]{40}$/);
    expect(pending[0]).toMatchObject({ voice: "en-US-GuyNeural", text: "Raccoon elected mayor. Details at eleven." });

    pending[0]!.resolve(ok(50));
    await flush();

    expect(svc.getJob(job!.id)).toMatchObject({ status: "ready", durationMs: 1_200, mimeType: "audio/mpeg" });
    const artifact = await svc.fetchArtifact(job!.id);
    expect(artifact).toMatchObject({ ok: true, status: 200, contentType: "audio/mpeg" });
    expect(artifact.ok && artifact.bytes.byteLength).toBe(144 * 50);
  });

  it("dedups: the same line for the same room and voice is one job and one synthesis", async () => {
    const { engine, pending, ok } = manualEngine();
    const svc = service(engine);

    const a = await svc.createJob(request());
    const b = await svc.createJob(request({ playerId: "p2" }));
    expect(b!.id).toBe(a!.id);
    expect(engine.synthesize).toHaveBeenCalledTimes(1);

    // Another room or voice is a different job.
    const c = await svc.createJob(request({ roomId: "room-2" }));
    const d = await svc.createJob(request({ voicePresetId: "anchor_tabloid" }));
    expect(new Set([a!.id, c!.id, d!.id]).size).toBe(3);

    pending.forEach((call) => call.resolve(ok()));
    await flush();
    // Asking again once ready costs nothing.
    expect(await svc.createJob(request())).toMatchObject({ status: "ready" });
    expect(engine.synthesize).toHaveBeenCalledTimes(3);
  });

  it("falls back to the default voice for an unknown preset", async () => {
    const { engine, pending } = manualEngine();
    const svc = service(engine);
    const job = await svc.createJob(request({ voicePresetId: "anchor_nobody" }));
    expect(job!.voicePresetId).toBe("anchor_classic_a");
    expect(pending[0]!.voice).toBe("en-US-GuyNeural");
  });

  it("refuses an over-long line without calling the engine", async () => {
    const engine = scriptedEngine();
    const svc = service(engine, { maxTextChars: 20 });
    expect(await svc.createJob(request({ text: "x".repeat(21) }))).toMatchObject({ status: "failed_final" });
    expect(engine.synthesize).not.toHaveBeenCalled();
    expect(await svc.createJob(request({ text: "   " }))).toBeNull();
  });

  it("runs at most maxConcurrent at once, blocker before next", async () => {
    const { engine, pending, ok } = manualEngine();
    const svc = service(engine, { maxConcurrent: 1 });

    await svc.createJob(request({ text: "first" }));
    await svc.createJob(request({ text: "next" }));
    await svc.createJob(request({ text: "blocker", priority: "blocker" }));
    expect(pending.map((call) => call.text)).toEqual(["first"]);

    for (const expected of ["blocker", "next"]) {
      pending.shift()!.resolve(ok());
      await flush();
      expect(pending.map((call) => call.text)).toEqual([expected]);
    }
  });

  it("holds background jobs, unsynthesised, until they are promoted", async () => {
    let now = 0;
    const { engine, pending, ok } = manualEngine();
    const svc = service(engine, { now: () => now, queueTimeoutMs: 60_000 });

    const later = await svc.createJob(request({ text: "segment five", priority: "background" }));
    const never = await svc.createJob(request({ text: "segment six", priority: "background" }));
    await flush();
    expect(later!.status).toBe("queued");
    expect(engine.synthesize).not.toHaveBeenCalled();

    // Promoted long after creation (past the queue timeout): it still runs,
    // because its queue wait starts at promotion.
    now += 10 * 60_000;
    svc.updatePriority(later!.id, "next");
    expect(pending.map((call) => call.text)).toEqual(["segment five"]);
    pending[0]!.resolve(ok());
    await flush();
    expect(svc.getJob(later!.id)?.status).toBe("ready");

    // A held job of a room that ends is never paid for.
    await svc.deleteRoomArtifacts("room-1");
    expect(svc.getJob(never!.id)).toBeNull();
    expect(engine.synthesize).toHaveBeenCalledTimes(1);
  });

  it("with a bucket, makes background clips at once (after the window) and keeps them out of memory until promoted", async () => {
    const stored = new Map<string, StoredClip>();
    const bucket: ClipBucket = {
      description: "test bucket",
      put: vi.fn(async (id, clip) => void stored.set(id, clip)),
      get: vi.fn(async (id) => stored.get(id) ?? null),
      stat: vi.fn(async (id) => (stored.has(id) ? {} : null)),
      remove: vi.fn(async (id) => void stored.delete(id)),
    };
    let now = 0;
    const { engine, pending, ok } = manualEngine();
    const svc = new TTSService({
      engine,
      store: new ClipStore(new MemoryClips(1 << 20), bucket),
      maxConcurrent: 1,
      queueTimeoutMs: 1_000,
      now: () => now,
    });

    const onAir = await svc.createJob(request({ text: "on air", priority: "blocker" }));
    const ahead = await svc.createJob(request({ text: "segment five", priority: "background" }));
    expect(pending.map((call) => call.text)).toEqual(["on air"]);
    now += 60_000; // past the queue timeout: a background job is not late
    pending.shift()!.resolve(ok());
    await flush();
    // Made ahead, not held, and not failed for waiting.
    expect(svc.getJob(onAir!.id)?.status).toBe("ready");
    expect(pending.map((call) => call.text)).toEqual(["segment five"]);
    pending.shift()!.resolve(ok());
    await flush();
    // The made-ahead clip waits in the bucket only; the window's clip is in memory.
    expect(svc.getJob(ahead!.id)?.status).toBe("ready");
    expect(stored.has(ahead!.id)).toBe(true);
    expect(svc.store.memory.usedBytes).toBe(144 * 50);

    // Promoted when the segment before it airs: pulled into memory.
    svc.updatePriority(ahead!.id, "next");
    await flush();
    expect(svc.store.memory.usedBytes).toBe(2 * 144 * 50);
    expect((await svc.fetchArtifact(ahead!.id)).ok).toBe(true);
    expect(bucket.get).toHaveBeenCalledTimes(1);

    // Released after airing: gone from memory and bucket.
    await svc.releaseJob(ahead!.id);
    expect(stored.has(ahead!.id)).toBe(false);
  });

  it("keeps a made-ahead clip in memory if the bucket write fails", async () => {
    const bucket: ClipBucket = {
      description: "broken bucket",
      put: vi.fn(async () => {
        throw new Error("bucket down");
      }),
      get: vi.fn(async () => null),
      stat: vi.fn(async () => null),
      remove: vi.fn(async () => {}),
    };
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const svc = new TTSService({ engine: scriptedEngine(), store: new ClipStore(new MemoryClips(1 << 20), bucket) });
    const job = await svc.createJob(request({ priority: "background" }));
    await flush(10);
    expect(svc.getJob(job!.id)?.status).toBe("ready");
    expect((await svc.fetchArtifact(job!.id)).ok).toBe(true);
  });

  it("releaseJob frees an aired clip and its job, but never a preview", async () => {
    const engine = scriptedEngine();
    const svc = service(engine);
    const aired = await svc.createJob(request());
    const preview = await svc.createJob(request({ roomId: VOICE_PREVIEW_ROOM_ID }));
    await flush(10);
    expect((await svc.fetchArtifact(aired!.id)).ok).toBe(true);

    await svc.releaseJob(aired!.id);
    await svc.releaseJob(preview!.id);

    expect(svc.getJob(aired!.id)).toBeNull();
    expect((await svc.fetchArtifact(aired!.id)).ok).toBe(false);
    expect((await svc.fetchArtifact(preview!.id)).ok).toBe(true);
    expect(svc.store.memory.usedBytes).toBe(144 * 10);
  });

  it("keeps to the per-minute request limit", async () => {
    vi.useFakeTimers();
    try {
      const engine = scriptedEngine();
      const svc = service(engine, { requestsPerMinute: 2 });
      for (const text of ["a", "b", "c"]) await svc.createJob(request({ text }));
      await vi.advanceTimersByTimeAsync(0);
      expect(engine.synthesize).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(60_001);
      expect(engine.synthesize).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries throttling and outages with backoff, honouring Retry-After", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const engine = scriptedEngine(
      { ok: false, kind: "retryable", status: 429, error: "throttled", retryAfterMs: 7_000 },
      { ok: false, kind: "retryable", status: 503, error: "down" },
      { ok: true, audio: mp3(5), mimeType: "audio/mpeg" },
    );
    const svc = service(engine, { sleep, retryDelaysMs: [1_000, 3_000] });

    const job = await svc.createJob(request());
    await flush(20);

    expect(svc.getJob(job!.id)?.status).toBe("ready");
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([7_000, 3_000]);
  });

  it("gives up after maxAttempts and fails the job", async () => {
    const fail: SynthesisOutcome = { ok: false, kind: "retryable", status: 500, error: "boom" };
    const engine = scriptedEngine(fail, fail, fail);
    const svc = service(engine, { maxAttempts: 3, circuitThreshold: 99 });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const job = await svc.createJob(request());
    await flush(20);

    expect(svc.getJob(job!.id)?.status).toBe("failed_final");
    expect(engine.synthesize).toHaveBeenCalledTimes(3);
  });

  it("does not retry a rejected line", async () => {
    const engine = scriptedEngine({ ok: false, kind: "rejected", status: 400, error: "bad voice" });
    const svc = service(engine);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const job = await svc.createJob(request());
    await flush(10);
    expect(svc.getJob(job!.id)?.status).toBe("failed_final");
    expect(engine.synthesize).toHaveBeenCalledTimes(1);
  });

  it("switches the engine off on a bad key: queued jobs fail at once, rooms go captions-only", async () => {
    let now = 1_000_000;
    const { engine, pending } = manualEngine();
    const svc = service(engine, { maxConcurrent: 1, authCooldownMs: 60_000, now: () => now });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = await svc.createJob(request({ text: "one" }));
    const queued = await svc.createJob(request({ text: "two" }));
    pending[0]!.resolve({ ok: false, kind: "auth", status: 401, error: "Azure Speech returned 401" });
    await flush();

    expect(svc.getJob(first!.id)?.status).toBe("unavailable");
    expect(svc.getJob(queued!.id)?.status).toBe("unavailable");
    expect(svc.isEnabled()).toBe(false);
    expect(warn.mock.calls.join(" ")).toMatch(/switched off/);
    expect(await svc.createJob(request({ text: "three" }))).toMatchObject({ status: "unavailable" });
    expect(engine.synthesize).toHaveBeenCalledTimes(1);

    // After the cooldown it tries again; a failed job can be asked for again.
    now += 60_001;
    expect(svc.isEnabled()).toBe(true);
    await svc.createJob(request({ text: "two" }));
    expect(engine.synthesize).toHaveBeenCalledTimes(2);
  });

  it("opens the circuit after repeated outages", async () => {
    const fail: SynthesisOutcome = { ok: false, kind: "retryable", status: 503, error: "down" };
    const engine = scriptedEngine(fail, fail, fail);
    const svc = service(engine, { circuitThreshold: 3, maxAttempts: 10 });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const job = await svc.createJob(request());
    await flush(30);

    expect(engine.synthesize).toHaveBeenCalledTimes(3);
    expect(svc.getJob(job!.id)?.status).toBe("unavailable");
    expect(svc.isEnabled()).toBe(false);
  });

  it("stops at the daily character limit and starts again the next UTC day", async () => {
    let now = Date.parse("2026-12-10T12:00:00Z");
    const engine = scriptedEngine();
    const svc = service(engine, { dailyCharLimit: 10, now: () => now });
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const a = await svc.createJob(request({ text: "12345678" }));
    await flush(10);
    const b = await svc.createJob(request({ text: "abcdef" }));
    await flush(10);
    expect(svc.getJob(a!.id)?.status).toBe("ready");
    expect(svc.getJob(b!.id)?.status).toBe("failed_final");

    now = Date.parse("2026-12-11T00:00:01Z");
    const c = await svc.createJob(request({ text: "abcdef" }));
    await flush(10);
    expect(svc.getJob(c!.id)?.status).toBe("ready");
  });

  it("reuses a clip already in the bucket instead of paying for it again", async () => {
    const stored = new Map<string, StoredClip>();
    const bucket: ClipBucket = {
      description: "test bucket",
      put: vi.fn(async (id, clip) => void stored.set(id, clip)),
      get: vi.fn(async (id) => stored.get(id) ?? null),
      stat: vi.fn(async (id) => (stored.has(id) ? { durationMs: stored.get(id)!.durationMs } : null)),
      remove: vi.fn(async (id) => void stored.delete(id)),
    };
    const engine = scriptedEngine();
    const first = new TTSService({ engine, store: new ClipStore(new MemoryClips(1 << 20), bucket) });
    const preview = request({ roomId: VOICE_PREVIEW_ROOM_ID });
    const job = await first.createJob(preview);
    await flush(10);
    expect(job!.id).toMatch(/^pv-/);
    expect(bucket.put).toHaveBeenCalledTimes(1);

    // A restarted server (empty memory) finds it in the bucket.
    const second = new TTSService({ engine, store: new ClipStore(new MemoryClips(1 << 20), bucket) });
    expect(await second.createJob(preview)).toMatchObject({ id: job!.id, status: "ready", durationMs: 240 });
    expect(engine.synthesize).toHaveBeenCalledTimes(1);
    expect((await second.fetchArtifact(job!.id)).ok).toBe(true);
    expect(second.describe()).toMatch(/memory \(1 MB\) \+ test bucket/);
  });

  it("deleteRoomArtifacts drops the room's jobs and clips, never runs its queued work, and spares previews", async () => {
    const { engine, pending, ok } = manualEngine();
    const svc = service(engine, { maxConcurrent: 1 });

    const preview = await svc.createJob(request({ roomId: VOICE_PREVIEW_ROOM_ID, text: "preview" }));
    pending.shift()!.resolve(ok());
    await flush();
    const done = await svc.createJob(request({ text: "done" }));
    pending.shift()!.resolve(ok());
    await flush();
    const running = await svc.createJob(request({ text: "running" }));
    const queued = await svc.createJob(request({ text: "queued" }));
    const otherRoom = await svc.createJob(request({ roomId: "room-2", text: "other" }));

    await svc.deleteRoomArtifacts("room-1");
    expect(svc.getJob(done!.id)).toBeNull();
    expect(svc.getJob(queued!.id)).toBeNull();
    expect((await svc.fetchArtifact(done!.id)).ok).toBe(false);

    // The in-flight one finishes but is not kept; the queue moves on to room-2.
    pending.shift()!.resolve(ok());
    await flush();
    expect((await svc.fetchArtifact(running!.id)).ok).toBe(false);
    expect(pending.map((call) => call.text)).toEqual(["other"]);
    expect(svc.getJob(otherRoom!.id)).not.toBeNull();

    await svc.deleteRoomArtifacts(VOICE_PREVIEW_ROOM_ID);
    expect((await svc.fetchArtifact(preview!.id)).ok).toBe(true);
  });

  it("waitForJob resolves when the job finishes, or with the current state at the timeout", async () => {
    const { engine, pending, ok } = manualEngine();
    const svc = service(engine);
    const job = await svc.createJob(request());

    const slow = svc.waitForJob(job!.id, 5);
    expect((await slow)?.status).toBe("processing");

    const waiting = svc.waitForJob(job!.id, 10_000);
    pending[0]!.resolve(ok());
    expect((await waiting)?.status).toBe("ready");
    expect(await svc.waitForJob("rm-unknown", 10)).toBeNull();
  });

  it("probe logs an accepted key, and switches the engine off for a rejected one", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const good = scriptedEngine();
    await service(good).probe();
    expect(log.mock.calls.join(" ")).toMatch(/key accepted/);

    const bad = scriptedEngine();
    bad.probe = vi.fn(async () => ({ ok: false as const, kind: "auth" as const, status: 401, error: "nope" }));
    const svc = service(bad);
    await svc.probe();
    expect(svc.isEnabled()).toBe(false);
  });
});

describe("MemoryClips", () => {
  it("evicts least recently used clips past the byte budget, and expires them", () => {
    let now = 0;
    const memory = new MemoryClips(300, () => now);
    const clip = (n: number): StoredClip => ({ bytes: Buffer.alloc(n), mimeType: "audio/mpeg" });
    memory.set("a", clip(100), 1_000);
    memory.set("b", clip(100), 1_000);
    memory.get("a"); // a is now the most recent
    memory.set("c", clip(150), 1_000);
    expect(memory.get("b")).toBeNull();
    expect(memory.get("a")).not.toBeNull();
    expect(memory.usedBytes).toBe(250);

    now = 1_000;
    expect(memory.get("a")).toBeNull();
    memory.set("huge", clip(301), 1_000);
    expect(memory.get("huge")).toBeNull();
  });
});

describe("audio route", () => {
  function fakeRes() {
    const res = {
      statusCode: 0,
      headers: {} as Record<string, string>,
      body: undefined as unknown,
      setHeader(name: string, value: string) {
        res.headers[name.toLowerCase()] = value;
      },
      status(code: number) {
        res.statusCode = code;
        return res;
      },
      json(body: unknown) {
        res.body = body;
        return res;
      },
      end(body?: unknown) {
        res.body = body;
        return res;
      },
    };
    return res;
  }

  async function call(id: string, range?: string) {
    const res = fakeRes();
    await handleTTSAudio({ params: { jobId: id }, headers: range ? { range } : {} } as never, res as never, () => {});
    return res;
  }

  it("parses byte ranges", () => {
    expect(parseByteRange(undefined, 100)).toBeNull();
    expect(parseByteRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
    expect(parseByteRange("bytes=90-500", 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange("bytes=100-", 100)).toBe("invalid");
    expect(parseByteRange("bytes=0-1,5-6", 100)).toBeNull();
  });

  it("serves a clip whole or by range, 404s an unknown one and 400s a bad id", async () => {
    const engine = scriptedEngine({ ok: true, audio: mp3(2), mimeType: "audio/mpeg" });
    const svc = service(engine);
    setTTSServiceForTests(svc);
    const job = await svc.createJob(request());
    await flush(10);

    const whole = await call(job!.id);
    expect(whole.statusCode).toBe(200);
    expect(whole.headers["content-length"]).toBe("288");
    expect(whole.headers["accept-ranges"]).toBe("bytes");
    expect(whole.headers["content-type"]).toBe("audio/mpeg");

    const part = await call(job!.id, "bytes=100-199");
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 100-199/288");
    expect((part.body as Buffer).byteLength).toBe(100);

    expect((await call(job!.id, "bytes=999-")).statusCode).toBe(416);
    expect((await call("rm-nothing-here")).statusCode).toBe(404);
    expect((await call("../etc/passwd")).statusCode).toBe(400);
  });
});

describe("per-pod paths", () => {
  it("ttsAudioPath uses this pod's public path, or null without one", () => {
    expect(ttsAudioPath("rm-abc")).toBeNull();

    resetTTSAudioPathForTests();
    process.env.GAMMA_PUBLIC_ADDRESS = "gamma.example.com/ws/p/{ordinal}";
    process.env.POD_NAME = "gamma-server-1";
    expect(ttsAudioPath("rm-abc")).toBe("/ws/p/1/api/tts/audio/rm-abc");

    resetTTSAudioPathForTests();
    process.env.GAMMA_PUBLIC_ADDRESS = "gamma.example.com";
    expect(ttsAudioPath("rm-abc")).toBeNull();
  });

  it("stripPerPodPrefix maps /ws/p/<n>/… onto /ws/…", () => {
    const rewrite = (url: string) => {
      const req = { url };
      stripPerPodPrefix(req, null, () => {});
      return req.url;
    };
    expect(rewrite("/ws/p/1/api/tts/audio/rm-x?t=1")).toBe("/ws/api/tts/audio/rm-x?t=1");
    expect(rewrite("/ws/p/12/health")).toBe("/ws/health");
    expect(rewrite("/ws/p/3")).toBe("/ws/");
    expect(rewrite("/ws/api/rooms/ABCD")).toBe("/ws/api/rooms/ABCD");
    expect(rewrite("/ws/pp/1/x")).toBe("/ws/pp/1/x");
  });
});
