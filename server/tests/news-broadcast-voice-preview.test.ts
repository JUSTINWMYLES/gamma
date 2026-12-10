/**
 * server/tests/news-broadcast-voice-preview.test.ts
 *
 * News Broadcast voice previews, with the ttsApiClient module mocked:
 * - the process-wide preview cache (curated clip first, else a synthesis job
 *   for the fixed line, polled until ready; cached per voice; one load per
 *   voice at a time; a cap on concurrent jobs; quiet failure and cooldown)
 * - the game's `nb_preview_voice` handler (script stage only, available
 *   voices only, per-player rate limit, private reply, reconnect re-keying).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/games/registry-45-news-broadcast/ttsApiClient", () => ({
  MAX_VOICE_PREVIEW_BYTES: 512 * 1024,
  isTTSEnabled: vi.fn(() => true),
  fetchAvailableVoices: vi.fn(async () => [
    { id: "anchor_classic_a", label: "Classic Anchor", tone: "Formal", available: true },
    { id: "anchor_classic_b", label: "Veteran Anchor", tone: "Steady", available: true },
  ]),
  createTTSJob: vi.fn(),
  getTTSJob: vi.fn(),
  fetchTTSArtifact: vi.fn(),
  fetchVoicePreviewClip: vi.fn(),
  updateTTSJobPriority: vi.fn(async () => null),
  deleteRoomArtifacts: vi.fn(async () => undefined),
}));

import NewsBroadcastGame from "../src/games/registry-45-news-broadcast";
import {
  MAX_CONCURRENT_PREVIEW_JOBS,
  VOICE_PREVIEW_FAILURE_COOLDOWN_MS,
  VOICE_PREVIEW_LINE,
  VOICE_PREVIEW_RATE_MAX,
  VOICE_PREVIEW_RATE_WINDOW_MS,
  VOICE_PREVIEW_ROOM_ID,
  VOICE_PREVIEW_TIMEOUT_MS,
  voicePreviewCache,
} from "../src/games/registry-45-news-broadcast/voicePreviews";
import {
  createTTSJob,
  fetchTTSArtifact,
  fetchVoicePreviewClip,
  getTTSJob,
  isTTSEnabled,
} from "../src/games/registry-45-news-broadcast/ttsApiClient";

const mockCreate = vi.mocked(createTTSJob);
const mockGet = vi.mocked(getTTSJob);
const mockArtifact = vi.mocked(fetchTTSArtifact);
const mockCurated = vi.mocked(fetchVoicePreviewClip);
const mockEnabled = vi.mocked(isTTSEnabled);

const VOICE_A = { id: "anchor_classic_a", label: "Classic Anchor", tone: "Formal", available: true };
const VOICE_B = { id: "anchor_classic_b", label: "Veteran Anchor", tone: "Steady", available: true };
const VOICE_C = { id: "anchor_tabloid", label: "Tabloid Host", tone: "Urgent", available: true };
const VOICE_OFF = { id: "anchor_deadpan", label: "Deadpan Desk", tone: "Flat", available: false };

function audio(text: string, contentType = "audio/mpeg") {
  return { ok: true as const, status: 200, bytes: Buffer.from(text), contentType };
}

function b64(text: string) {
  return Buffer.from(text).toString("base64");
}

/** Jobs that are ready on the first poll, with audio named after the job. */
function jobsReadyOnFirstPoll() {
  let n = 0;
  mockCreate.mockImplementation(async (payload) => ({ id: `job-${++n}-${payload.voicePresetId}`, status: "queued" }));
  mockGet.mockImplementation(async (jobId) => ({ id: jobId, status: "ready" }));
  mockArtifact.mockImplementation(async (jobId) => audio(`mp3:${jobId}`));
}

beforeEach(() => {
  voicePreviewCache.reset();
  mockEnabled.mockReturnValue(true);
  mockCreate.mockReset();
  mockGet.mockReset();
  mockArtifact.mockReset();
  mockCurated.mockReset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── The preview cache ────────────────────────────────────────────────────────

describe("voicePreviewCache", () => {
  it("synthesises the fixed line through the job flow once, then serves it from memory", async () => {
    vi.useFakeTimers();
    jobsReadyOnFirstPoll();

    const first = voicePreviewCache.get(VOICE_A);
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await first;

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.clip.source).toBe("synthesized");
    expect(result.clip.mimeType).toBe("audio/mpeg");
    expect(result.clip.audioBase64).toBe(b64("mp3:job-1-anchor_classic_a"));
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      roomId: VOICE_PREVIEW_ROOM_ID,
      voicePresetId: "anchor_classic_a",
      text: VOICE_PREVIEW_LINE,
      priority: "next",
    }));
    expect(mockArtifact).toHaveBeenCalledWith("job-1-anchor_classic_a");

    // Later previews (from any room) are instant and never synthesise again.
    const again = await voicePreviewCache.get(VOICE_A);
    expect(again.ok && again.clip.audioBase64).toBe(b64("mp3:job-1-anchor_classic_a"));
    expect(mockCreate).toHaveBeenCalledTimes(1);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("shares one load between requests for the same voice that overlap", async () => {
    vi.useFakeTimers();
    jobsReadyOnFirstPoll();

    const loads = [voicePreviewCache.get(VOICE_A), voicePreviewCache.get(VOICE_A), voicePreviewCache.get(VOICE_A)];
    await vi.advanceTimersByTimeAsync(1_000);
    const results = await Promise.all(loads);

    expect(results.every((result) => result.ok)).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("keeps polling while the job is queued or processing", async () => {
    vi.useFakeTimers();
    mockCreate.mockResolvedValue({ id: "job-slow", status: "queued" });
    mockGet
      .mockResolvedValueOnce({ id: "job-slow", status: "processing" })
      .mockResolvedValueOnce(null) // a failed poll is transient
      .mockResolvedValueOnce({ id: "job-slow", status: "ready" });
    mockArtifact.mockResolvedValue(audio("slow-mp3"));

    const load = voicePreviewCache.get(VOICE_A);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await load;

    expect(result.ok).toBe(true);
    expect(mockGet).toHaveBeenCalledTimes(3);
  });

  it("serves a curated clip when the voice packages one, without synthesising", async () => {
    mockCurated.mockResolvedValue(audio("curated-mp3"));

    const result = await voicePreviewCache.get({ ...VOICE_A, previewAvailable: true });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.clip.source).toBe("curated");
    expect(result.clip.audioBase64).toBe(b64("curated-mp3"));
    expect(mockCurated).toHaveBeenCalledWith("anchor_classic_a");
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("does not ask for a curated clip when the voice has none", async () => {
    vi.useFakeTimers();
    jobsReadyOnFirstPoll();

    const load = voicePreviewCache.get(VOICE_A);
    await vi.advanceTimersByTimeAsync(1_000);
    await load;

    expect(mockCurated).not.toHaveBeenCalled();
  });

  it("falls back to synthesis when the curated clip can't be fetched", async () => {
    vi.useFakeTimers();
    mockCurated.mockResolvedValue({ ok: false, status: 404, error: "no curated preview for this voice" });
    jobsReadyOnFirstPoll();

    const load = voicePreviewCache.get({ ...VOICE_A, previewAvailable: true });
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await load;

    expect(result.ok && result.clip.source).toBe("synthesized");
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("fails quietly when the TTS API is down, then holds off for the cooldown", async () => {
    vi.useFakeTimers();
    mockCreate.mockResolvedValue(null);

    expect(await voicePreviewCache.get(VOICE_A)).toEqual({ ok: false, reason: "failed" });
    // Inside the cooldown: answered at once, no new request.
    expect(await voicePreviewCache.get(VOICE_A)).toEqual({ ok: false, reason: "failed" });
    expect(mockCreate).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(VOICE_PREVIEW_FAILURE_COOLDOWN_MS + 1);
    jobsReadyOnFirstPoll();
    const retry = voicePreviewCache.get(VOICE_A);
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await retry).ok).toBe(true);
  });

  it("fails when the job fails", async () => {
    vi.useFakeTimers();
    mockCreate.mockResolvedValue({ id: "job-bad", status: "queued" });
    mockGet.mockResolvedValue({ id: "job-bad", status: "failed_final" });

    const load = voicePreviewCache.get(VOICE_A);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(await load).toEqual({ ok: false, reason: "failed" });
    expect(mockArtifact).not.toHaveBeenCalled();
  });

  it("gives up when the job is not ready inside the preview budget", async () => {
    vi.useFakeTimers();
    mockCreate.mockResolvedValue({ id: "job-stuck", status: "queued" });
    mockGet.mockResolvedValue({ id: "job-stuck", status: "queued" });

    let settled: unknown = null;
    void voicePreviewCache.get(VOICE_A).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(VOICE_PREVIEW_TIMEOUT_MS - 2_000);
    expect(settled).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);

    expect(settled).toEqual({ ok: false, reason: "failed" });
    expect(mockArtifact).not.toHaveBeenCalled();
  });

  it("refuses an empty or oversized clip", async () => {
    vi.useFakeTimers();
    mockCreate.mockResolvedValue({ id: "job-big", status: "ready" });
    mockArtifact.mockResolvedValue({ ok: true, status: 200, bytes: Buffer.alloc(512 * 1024 + 1), contentType: "audio/mpeg" });

    expect(await voicePreviewCache.get(VOICE_A)).toEqual({ ok: false, reason: "failed" });
  });

  it("keeps only audio MIME types", async () => {
    mockCreate.mockResolvedValue({ id: "job-type", status: "ready" });
    mockArtifact.mockResolvedValueOnce(audio("x", "audio/wav; codecs=1")).mockResolvedValueOnce(audio("y", "text/html"));

    const wav = await voicePreviewCache.get(VOICE_A);
    const html = await voicePreviewCache.get(VOICE_B);

    expect(wav.ok && wav.clip.mimeType).toBe("audio/wav");
    expect(html.ok && html.clip.mimeType).toBe("audio/mpeg");
  });

  it("runs at most MAX_CONCURRENT_PREVIEW_JOBS syntheses at once; the rest wait their turn", async () => {
    vi.useFakeTimers();
    expect(MAX_CONCURRENT_PREVIEW_JOBS).toBe(2);
    let n = 0;
    mockCreate.mockImplementation(async (payload) => ({ id: `job-${++n}-${payload.voicePresetId}`, status: "queued" }));
    // Each job needs two polls (1.5 s) before it is ready.
    const polls = new Map<string, number>();
    mockGet.mockImplementation(async (jobId) => {
      const count = (polls.get(jobId) ?? 0) + 1;
      polls.set(jobId, count);
      return { id: jobId, status: count >= 2 ? "ready" : "processing" };
    });
    mockArtifact.mockImplementation(async (jobId) => audio(`mp3:${jobId}`));

    const loads = [voicePreviewCache.get(VOICE_A), voicePreviewCache.get(VOICE_B), voicePreviewCache.get(VOICE_C)];
    await vi.advanceTimersByTimeAsync(0);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    expect(voicePreviewCache.runningJobs).toBe(2);

    await vi.advanceTimersByTimeAsync(5_000);
    const results = await Promise.all(loads);

    expect(results.every((result) => result.ok)).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(3);
    expect(mockCreate.mock.calls[2]?.[0].voicePresetId).toBe("anchor_tabloid");
    expect(voicePreviewCache.runningJobs).toBe(0);
  });

  it("answers disabled without any request when TTS is off", async () => {
    mockEnabled.mockReturnValue(false);

    expect(await voicePreviewCache.get(VOICE_A)).toEqual({ ok: false, reason: "disabled" });
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockCurated).not.toHaveBeenCalled();
  });
});

// ── The game's nb_preview_voice handler ─────────────────────────────────────

function createRoomStub(playerIds: string[] = ["p1", "p2"], tvIds: string[] = []) {
  const players = new Map(playerIds.map((id, i) => [id, {
    id,
    name: `Player${i + 1}`,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
  }]));
  return {
    roomId: "room-preview",
    state: {
      phase: "in_round",
      selectedGame: "registry-45-news-broadcast",
      roomCode: "VOIC",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: { roundCount: 1, timeLimitSecs: 60, practiceRoundEnabled: false },
      players,
    },
    broadcast: vi.fn(),
    clients: [...playerIds, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set(tvIds),
  } as any;
}

function client(room: any, id: string) {
  return room.clients.find((c: any) => c.sessionId === id);
}

function previewReplies(room: any, id: string): any[] {
  return client(room, id).send.mock.calls
    .filter((call: unknown[]) => call[0] === "nb_voice_preview")
    .map((call: unknown[]) => call[1]);
}

/** A game sitting in the script stage with two voices on offer. */
function gameInScriptStage(room: any, playerIds = ["p1", "p2"]) {
  const game = new NewsBroadcastGame(room) as any;
  game.session = {
    idAliases: new Map(),
    seed: 1,
    roundId: "run1-round-1",
    stage: "script_voice_submission",
    stageEndsAt: Date.now() + 90_000,
    expectedPlayerIds: [...playerIds],
    voices: [VOICE_A, VOICE_B, VOICE_OFF],
    headlineDrafts: new Map(),
    headlineSubmissions: new Map(),
    headlineAssignments: new Map(),
    assignedHeadlines: new Map(),
    broadcastDrafts: new Map(),
    broadcastSubmissions: new Map(),
    allowedMedia: new Map(),
    scriptVoiceSubmitted: new Set(),
    gifSelectedPlayers: new Set(),
    logoSubmittedPlayers: new Set(),
    submittedPlayers: new Set(),
    votedPlayers: new Set(),
    votes: new Map(),
    presentationOrder: [...playerIds],
    currentPresentationIndex: -1,
    cleanupRequested: false,
    pendingJobCreations: new Set(),
  };
  return game;
}

function preview(game: any, room: any, id: string, voicePresetId: unknown) {
  game.handleInput(client(room, id), { action: "nb_preview_voice", voicePresetId });
}

describe("NewsBroadcastGame nb_preview_voice", () => {
  it("replies privately with the clip during the script stage", async () => {
    vi.useFakeTimers();
    jobsReadyOnFirstPoll();
    const room = createRoomStub();
    const game = gameInScriptStage(room);

    preview(game, room, "p1", "anchor_classic_a");
    await vi.advanceTimersByTimeAsync(1_000);

    expect(previewReplies(room, "p1")).toEqual([{
      voicePresetId: "anchor_classic_a",
      status: "ready",
      audio: b64("mp3:job-1-anchor_classic_a"),
      mimeType: "audio/mpeg",
      source: "synthesized",
    }]);
    expect(previewReplies(room, "p2")).toEqual([]);
    expect(room.broadcast).not.toHaveBeenCalled();

    // A second player's preview of the same voice comes from memory.
    preview(game, room, "p2", "anchor_classic_a");
    await vi.advanceTimersByTimeAsync(0);
    expect(previewReplies(room, "p2")[0]?.status).toBe("ready");
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("says unavailable outside the script stage, for unknown or unavailable voices, and with TTS off", async () => {
    const room = createRoomStub();
    const game = gameInScriptStage(room);

    preview(game, room, "p1", "anchor_nobody");
    preview(game, room, "p1", "anchor_deadpan");
    preview(game, room, "p1", 42);
    game.session.stage = "gif_selection";
    preview(game, room, "p1", "anchor_classic_a");
    game.session.stage = "script_voice_submission";
    mockEnabled.mockReturnValue(false);
    preview(game, room, "p1", "anchor_classic_a");
    await Promise.resolve();

    expect(previewReplies(room, "p1").map((reply) => [reply.voicePresetId, reply.status])).toEqual([
      ["anchor_nobody", "unavailable"],
      ["anchor_deadpan", "unavailable"],
      ["", "unavailable"],
      ["anchor_classic_a", "unavailable"],
      ["anchor_classic_a", "unavailable"],
    ]);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("says unavailable when the TTS stack fails", async () => {
    mockCreate.mockResolvedValue(null);
    const room = createRoomStub();
    const game = gameInScriptStage(room);

    preview(game, room, "p1", "anchor_classic_b");
    await vi.waitFor(() => expect(previewReplies(room, "p1")).toHaveLength(1));

    expect(previewReplies(room, "p1")[0]).toEqual({ voicePresetId: "anchor_classic_b", status: "unavailable" });
  });

  it("ignores displays and players outside the round", async () => {
    const room = createRoomStub(["p1", "p2", "late"], ["tv"]);
    const game = gameInScriptStage(room, ["p1", "p2"]);

    preview(game, room, "tv", "anchor_classic_a");
    preview(game, room, "late", "anchor_classic_a");
    await Promise.resolve();

    expect(previewReplies(room, "tv")).toEqual([]);
    expect(previewReplies(room, "late")).toEqual([]);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it("rate-limits each player, and a refresh doesn't reset the limit", async () => {
    vi.useFakeTimers();
    mockCurated.mockResolvedValue(audio("curated"));
    const room = createRoomStub();
    const game = gameInScriptStage(room);
    game.session.voices = [{ ...VOICE_A, previewAvailable: true }];

    for (let i = 0; i < VOICE_PREVIEW_RATE_MAX; i++) preview(game, room, "p1", "anchor_classic_a");
    await vi.advanceTimersByTimeAsync(0);
    expect(previewReplies(room, "p1").every((reply) => reply.status === "ready")).toBe(true);
    expect(previewReplies(room, "p1")).toHaveLength(VOICE_PREVIEW_RATE_MAX);

    // The phone refreshes: same budget under the new id.
    room.clients.push({ sessionId: "p1b", send: vi.fn() });
    game.onPlayerReconnected("p1", "p1b", client(room, "p1b"));
    preview(game, room, "p1b", "anchor_classic_a");
    await vi.advanceTimersByTimeAsync(0);
    expect(previewReplies(room, "p1b")).toEqual([{ voicePresetId: "anchor_classic_a", status: "rate_limited" }]);

    // Other players have their own budget.
    preview(game, room, "p2", "anchor_classic_a");
    await vi.advanceTimersByTimeAsync(0);
    expect(previewReplies(room, "p2")[0]?.status).toBe("ready");

    // The window slides.
    await vi.advanceTimersByTimeAsync(VOICE_PREVIEW_RATE_WINDOW_MS);
    preview(game, room, "p1b", "anchor_classic_a");
    await vi.advanceTimersByTimeAsync(0);
    expect(previewReplies(room, "p1b").at(-1)?.status).toBe("ready");
  });

  it("sends a clip that finishes loading after a refresh to the new session id", async () => {
    vi.useFakeTimers();
    let release: (value: { id: string; status: string }) => void = () => {};
    mockCreate.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    mockArtifact.mockResolvedValue(audio("late-mp3"));
    const room = createRoomStub();
    const game = gameInScriptStage(room);

    preview(game, room, "p1", "anchor_classic_a");
    await vi.advanceTimersByTimeAsync(0);
    room.clients.push({ sessionId: "p1b", send: vi.fn() });
    game.session.idAliases.set("p1", "p1b");
    release({ id: "job-late", status: "ready" });
    await vi.advanceTimersByTimeAsync(0);

    expect(previewReplies(room, "p1")).toEqual([]);
    expect(previewReplies(room, "p1b")[0]).toMatchObject({ voicePresetId: "anchor_classic_a", status: "ready", audio: b64("late-mp3") });
  });

  it("drops the reply when the game has ended", async () => {
    vi.useFakeTimers();
    let release: (value: { id: string; status: string }) => void = () => {};
    mockCreate.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    mockArtifact.mockResolvedValue(audio("late-mp3"));
    const room = createRoomStub();
    const game = gameInScriptStage(room);

    preview(game, room, "p1", "anchor_classic_a");
    await vi.advanceTimersByTimeAsync(0);
    game.teardown();
    release({ id: "job-late", status: "ready" });
    await vi.advanceTimersByTimeAsync(0);

    expect(previewReplies(room, "p1")).toEqual([]);
    // The clip is still cached for the next room that asks.
    expect(voicePreviewCache.peek("anchor_classic_a")?.source).toBe("synthesized");
  });

  it("offers previews in a real round once the script stage starts", async () => {
    vi.useFakeTimers();
    jobsReadyOnFirstPoll();
    const room = createRoomStub();
    const game = new NewsBroadcastGame(room) as any;
    void game.runRound(1);
    game.handleInput(client(room, "p1"), { action: "nb_submit_headline", text: "Raccoon elected mayor of the city park" });
    game.handleInput(client(room, "p2"), { action: "nb_submit_headline", text: "Penguins blamed for commuter rail chaos" });

    // Before the script stage the picker isn't open yet.
    preview(game, room, "p1", "anchor_classic_b");
    await vi.advanceTimersByTimeAsync(0);
    expect(previewReplies(room, "p1").at(-1)?.status).toBe("unavailable");

    for (let t = 0; t < 20_000 && game.session?.stage !== "script_voice_submission"; t += 250) {
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(game.session.stage).toBe("script_voice_submission");

    preview(game, room, "p1", "anchor_classic_b");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(previewReplies(room, "p1").at(-1)).toMatchObject({ voicePresetId: "anchor_classic_b", status: "ready" });
    game.teardown();
  });
});
