/**
 * server/tests/news-broadcast-tts-flow.test.ts
 *
 * Tests for the News Broadcast game's TTS async flow (Q3), with the
 * speech module (src/tts) mocked: job creation (submit), status polling
 * (poll-until-ready), buffering/presentation timeouts, and the
 * captions-only fallback when no artifact is ready by presentation time.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── Game-level TTS flow (src/tts mocked) ────────────────────────────────────

vi.mock("../src/tts", () => ({
  VOICE_PREVIEW_ROOM_ID: "gamma-voice-previews",
  ttsAudioPath: vi.fn((id: string) => `/ws/p/1/api/tts/audio/${id}`),
  waitForTTSJob: vi.fn(),
  fetchTTSArtifact: vi.fn(),
  isTTSEnabled: vi.fn(() => true),
  fetchAvailableVoices: vi.fn(async () => [
    { id: "anchor_classic_a", label: "Classic Anchor", available: true },
  ]),
  createTTSJob: vi.fn(),
  getTTSJob: vi.fn(),
  updateTTSJobPriority: vi.fn(async () => null),
  deleteRoomArtifacts: vi.fn(async () => undefined),
  releaseTTSJob: vi.fn(async () => undefined),
}));

import NewsBroadcastGame from "../src/games/registry-45-news-broadcast";
import { BUFFERING_MAX_WAIT_MS } from "../src/games/registry-45-news-broadcast/newsBroadcastLogic";
import {
  createTTSJob as mockCreateTTSJob,
  getTTSJob as mockGetTTSJob,
  deleteRoomArtifacts as mockDeleteRoomArtifacts,
  isTTSEnabled as mockIsTTSEnabled,
  releaseTTSJob as mockReleaseTTSJob,
} from "../src/tts";

function createPlayer(id: string, name: string) {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    currentMatchOpponentId: "",
    micPermission: "granted",
    motionPermission: "granted",
  };
}

function createRoomStub(playerIds: string[] = ["p1", "p2"]) {
  const names = ["Alice", "Bob", "Cleo", "Drew"];
  const players = new Map(
    playerIds.map((id, i) => [id, createPlayer(id, names[i] ?? id)]),
  );
  return {
    roomId: "room-tts",
    state: {
      phase: "in_round",
      selectedGame: "registry-45-news-broadcast",
      hostSessionId: playerIds[0] ?? "",
      roomCode: "WXYZ",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
        matchMode: "all",
      },
      players,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

function broadcastPayloads(room: ReturnType<typeof createRoomStub>, type: string) {
  return room.broadcast.mock.calls
    .filter((call: unknown[]) => call[0] === type)
    .map((call: unknown[]) => call[1] as Record<string, any>);
}

function makeSubmission(playerId: string) {
  return {
    playerId,
    playerName: playerId,
    assignedHeadline: "Test headline here",
    script: "A test script.",
    spokenText: "A test script.",
    voicePresetId: "anchor_classic_a",
    voiceLabel: "Classic Anchor",
    selectedMedia: { provider: "fallback", providerAssetId: "fallback", label: "Fallback" },
    estimatedSpeechMs: 3000,
    submittedAt: Date.now(),
  } as any;
}

/** Minimal SessionData-shaped object for direct private-method tests. */
function makeSession(playerIds: string[]) {
  return {
    seed: 42,
    roundId: "round-1",
    stage: "buffering",
    voices: [],
    headlineDrafts: new Map(),
    headlineSubmissions: new Map(),
    headlineAssignments: new Map(),
    assignedHeadlines: new Map(),
    broadcastDrafts: new Map(),
    broadcastSubmissions: new Map(),
    stageEndsAt: 0,
    expectedPlayerIds: [...playerIds],
    allowedMedia: new Map(),
    pendingJobCreations: new Set(),
    scriptVoiceSubmitted: new Set(),
    gifSelectedPlayers: new Set(),
    logoSubmittedPlayers: new Set(),
    submittedPlayers: new Set(),
    votedPlayers: new Set(),
    votes: new Map(),
    presentationOrder: [...playerIds],
    currentPresentationIndex: -1,
    cleanupRequested: false,
  };
}

describe("NewsBroadcastGame TTS flow", () => {
  beforeEach(() => {
    vi.mocked(mockIsTTSEnabled).mockReturnValue(true);
    vi.mocked(mockCreateTTSJob).mockReset();
    vi.mocked(mockGetTTSJob).mockReset();
    vi.mocked(mockDeleteRoomArtifacts).mockClear();
    vi.mocked(mockReleaseTTSJob).mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe("_createTTSJobForSubmission (submit)", () => {
    it("stores job id, status, duration, and mime type on success", async () => {
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      game.session = makeSession(["p1", "p2"]);
      vi.mocked(mockCreateTTSJob).mockResolvedValue({
        id: "job-1", status: "queued", voicePresetId: "anchor_classic_a", durationMs: 4100, mimeType: "audio/mpeg",
      });

      const submission = makeSubmission("p1");
      await game._createTTSJobForSubmission(submission);

      expect(submission.ttsJobId).toBe("job-1");
      expect(submission.ttsStatus).toBe("queued");
      expect(submission.audioDurationMs).toBe(4100);
      expect(submission.audioMimeType).toBe("audio/mpeg");
      // First in presentation order → blocker priority.
      expect(mockCreateTTSJob).toHaveBeenCalledWith(expect.objectContaining({
        roomId: "room-tts",
        roundId: "round-1",
        playerId: "p1",
        priority: "blocker",
      }));
    });

    it("marks the submission failed_final when the API call fails", async () => {
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      game.session = makeSession(["p1", "p2"]);
      vi.mocked(mockCreateTTSJob).mockResolvedValue(null);

      const submission = makeSubmission("p2");
      await game._createTTSJobForSubmission(submission);

      expect(submission.ttsJobId).toBeUndefined();
      expect(submission.ttsStatus).toBe("failed_final");
      // p2 is second in presentation order → next priority.
      expect(mockCreateTTSJob).toHaveBeenCalledWith(expect.objectContaining({ priority: "next" }));
    });

    it("does nothing when TTS is disabled", async () => {
      vi.mocked(mockIsTTSEnabled).mockReturnValue(false);
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      game.session = makeSession(["p1", "p2"]);

      const submission = makeSubmission("p1");
      await game._createTTSJobForSubmission(submission);

      expect(mockCreateTTSJob).not.toHaveBeenCalled();
      expect(submission.ttsJobId).toBeUndefined();
    });
  });

  describe("_refreshEntryTTSStatus (poll)", () => {
    it("updates status/duration/mime from the API", async () => {
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      const submission = { ...makeSubmission("p1"), ttsJobId: "job-1", ttsStatus: "processing" };
      vi.mocked(mockGetTTSJob).mockResolvedValue({
        id: "job-1", status: "ready", voicePresetId: "anchor_classic_a", durationMs: 3800, mimeType: "audio/mpeg",
      });

      await game._refreshEntryTTSStatus(submission);

      expect(submission.ttsStatus).toBe("ready");
      expect(submission.audioDurationMs).toBe(3800);
      expect(submission.audioMimeType).toBe("audio/mpeg");
    });

    it("skips the API call for terminal statuses", async () => {
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      for (const status of ["ready", "failed_final", "expired", "unavailable"]) {
        const submission = { ...makeSubmission("p1"), ttsJobId: "job-1", ttsStatus: status };
        await game._refreshEntryTTSStatus(submission);
      }
      expect(mockGetTTSJob).not.toHaveBeenCalled();
    });

    it("keeps the previous status when the poll fails", async () => {
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      const submission = { ...makeSubmission("p1"), ttsJobId: "job-1", ttsStatus: "processing" };
      vi.mocked(mockGetTTSJob).mockResolvedValue(null);

      await game._refreshEntryTTSStatus(submission);

      expect(submission.ttsStatus).toBe("processing");
    });
  });

  describe("_waitForInitialReady (poll-until-ready / timeout)", () => {
    it("returns as soon as the target number of jobs are ready", async () => {
      vi.useFakeTimers();
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      game.session = makeSession(["p1", "p2"]);
      game.session.broadcastSubmissions.set("p1", { ...makeSubmission("p1"), ttsJobId: "j1", ttsStatus: "processing" });
      game.session.broadcastSubmissions.set("p2", { ...makeSubmission("p2"), ttsJobId: "j2", ttsStatus: "processing" });
      vi.mocked(mockGetTTSJob).mockResolvedValue({ id: "j", status: "ready", voicePresetId: "anchor_classic_a" });

      const waitPromise = game._waitForInitialReady(game.session);
      await vi.advanceTimersByTimeAsync(1_000);
      await waitPromise; // resolves without hitting the 60s buffering deadline

      expect(game.session.broadcastSubmissions.get("p1").ttsStatus).toBe("ready");
    });

    it("gives up early when jobs reach a terminal non-ready state", async () => {
      vi.useFakeTimers();
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      game.session = makeSession(["p1", "p2"]);
      game.session.broadcastSubmissions.set("p1", { ...makeSubmission("p1"), ttsJobId: "j1", ttsStatus: "processing" });
      game.session.broadcastSubmissions.set("p2", { ...makeSubmission("p2"), ttsJobId: "j2", ttsStatus: "processing" });
      vi.mocked(mockGetTTSJob).mockResolvedValue({ id: "j", status: "failed_final", voicePresetId: "anchor_classic_a" });

      const start = Date.now();
      const waitPromise = game._waitForInitialReady(game.session);
      await vi.advanceTimersByTimeAsync(1_000);
      await waitPromise;

      // Bailed out on the first poll — did not wait the full 60s deadline.
      expect(Date.now() - start).toBeLessThan(60_000);
    });

    it("times out after BUFFERING_MAX_WAIT_MS when jobs stay pending", async () => {
      vi.useFakeTimers();
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      game.session = makeSession(["p1", "p2"]);
      game.session.broadcastSubmissions.set("p1", { ...makeSubmission("p1"), ttsJobId: "j1", ttsStatus: "processing" });
      game.session.broadcastSubmissions.set("p2", { ...makeSubmission("p2"), ttsJobId: "j2", ttsStatus: "processing" });
      vi.mocked(mockGetTTSJob).mockResolvedValue({ id: "j", status: "processing", voicePresetId: "anchor_classic_a" });

      // Capture the virtual clock at resolution — the clock always reads the
      // full advance amount after advanceTimersByTimeAsync, so measure here.
      const start = Date.now();
      let elapsedAtResolve = -1;
      const waitPromise = game._waitForInitialReady(game.session).then(() => {
        elapsedAtResolve = Date.now() - start;
      });
      await vi.advanceTimersByTimeAsync(50_000);
      await waitPromise;

      expect(elapsedAtResolve).toBeGreaterThanOrEqual(BUFFERING_MAX_WAIT_MS);
      expect(elapsedAtResolve).toBeLessThan(50_000);
    });
  });

  describe("full round (fake timers)", () => {
    async function runFullRound(getTTSJobImpl: () => Promise<any>) {
      vi.useFakeTimers();
      const room = createRoomStub();
      const game = new NewsBroadcastGame(room) as any;
      let jobCounter = 0;
      vi.mocked(mockCreateTTSJob).mockImplementation(async () => ({
        id: `job-${++jobCounter}`, status: "processing", voicePresetId: "anchor_classic_a",
      }));
      vi.mocked(mockGetTTSJob).mockImplementation(getTTSJobImpl);

      const roundPromise = game.runRound(1);
      // Nobody submits anything — every stage falls back after its window:
      // headline 60s + reveal 5s + script 90s + gif 120s + logo 120s +
      // buffering ≤60s + presentations (2 × ~74s) + voting 30s + results 8s.
      await vi.advanceTimersByTimeAsync(900_000);
      await roundPromise;
      game.teardown();
      return { room, game };
    }

    it("presents captions-only when TTS artifacts never become ready (timeout fallback)", async () => {
      const { room } = await runFullRound(async () => ({ id: "j", status: "processing" }));

      const presentations = broadcastPayloads(room, "presentation_start");
      expect(presentations).toHaveLength(2);
      for (const p of presentations) {
        expect(p.entry.artifactReady).toBe(false);
        expect(p.entry.captionsOnly).toBe(true);
        expect(p.entry.artifactJobId).toBeNull();
        expect(p.entry.artifactPath).toBeNull();
      }
      // Round still completes: voting, results, and artifact cleanup.
      expect(broadcastPayloads(room, "voting_start")).toHaveLength(1);
      expect(broadcastPayloads(room, "round_result")).toHaveLength(1);
      expect(mockDeleteRoomArtifacts).toHaveBeenCalledWith("room-tts");
    });

    it("attaches the audio artifact when the job becomes ready", async () => {
      const { room } = await runFullRound(async (id?: string) => ({
        id: "j", status: "ready", durationMs: 5_000, mimeType: "audio/mpeg",
      }));

      const presentations = broadcastPayloads(room, "presentation_start");
      expect(presentations).toHaveLength(2);
      for (const p of presentations) {
        expect(p.entry.artifactReady).toBe(true);
        expect(p.entry.captionsOnly).toBe(false);
        expect(p.entry.artifactJobId).toMatch(/^job-/);
        // Per-pod routing: the TV fetches the clip through this pod's path.
        expect(p.entry.artifactPath).toBe(`/ws/p/1/api/tts/audio/${p.entry.artifactJobId}`);
      }
      // Each clip is freed once its segment has aired, not held to round end.
      const aired = presentations.map((p: any) => p.entry.artifactJobId);
      expect(vi.mocked(mockReleaseTTSJob).mock.calls.map(([id]) => id).sort()).toEqual([...aired].sort());
      expect(mockDeleteRoomArtifacts).toHaveBeenCalledWith("room-tts");
    });
  });
});

// ── G45-1: End Game while a script submission's TTS job is being created ────

describe("NewsBroadcastGame teardown during in-flight TTS job creation (G45-1)", () => {
  beforeEach(() => {
    vi.mocked(mockIsTTSEnabled).mockReturnValue(true);
    vi.mocked(mockCreateTTSJob).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function scriptStageGame() {
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    game.session = {
      ...makeSession(["p1", "p2"]),
      stage: "script_voice_submission",
      stageEndsAt: Date.now() + 60_000,
      expectedPlayerIds: ["p1", "p2"],
      voices: [{ id: "anchor_classic_a", label: "Classic Anchor", tone: "", available: true }],
    };
    game.session.assignedHeadlines.set("p1", "Local raccoon elected mayor of the park");
    return { room, game };
  }

  async function flushAsync() {
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
  }

  it("does not reject (no null deref of this.session) when End Game lands mid-request", async () => {
    let resolveJob!: (value: unknown) => void;
    vi.mocked(mockCreateTTSJob).mockImplementation(
      () => new Promise((resolve) => { resolveJob = resolve; }) as any,
    );
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    try {
      const { room, game } = scriptStageGame();
      game.handleInput(room.clients[0], {
        action: "nb_submit_script_voice",
        script: "Witnesses say the raccoon promised free snacks.",
        voicePresetId: "anchor_classic_a",
      });
      await flushAsync();
      expect(mockCreateTTSJob).toHaveBeenCalledTimes(1);
      const broadcastsBefore = room.broadcast.mock.calls.length;
      const sendsBefore = room.clients[0].send.mock.calls.length;

      game.teardown(); // host presses End Game while the POST is in flight
      resolveJob({ id: "job-late", status: "queued" });
      await flushAsync();

      expect(rejections).toEqual([]);
      // Nothing is sent from the torn-down game once the request settles.
      expect(room.broadcast.mock.calls.length).toBe(broadcastsBefore);
      expect(room.clients[0].send.mock.calls.length).toBe(sendsBefore);
    } finally {
      process.off("unhandledRejection", onRejection);
    }
  });

  it("stops retrying job creation once the game is torn down", async () => {
    vi.useFakeTimers();
    vi.mocked(mockCreateTTSJob).mockResolvedValue(null); // transient failure → retry path
    const { room, game } = scriptStageGame();
    const submission = makeSubmission("p1");
    const pending = game._createTTSJobForSubmission(submission);
    await vi.advanceTimersByTimeAsync(0);
    game.teardown();
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    expect(mockCreateTTSJob).toHaveBeenCalledTimes(1);
    expect(submission.ttsJobId).toBeUndefined();
    void room;
  });

  it("acknowledges a script submission before the TTS job exists (G45-5)", async () => {
    let resolveJob!: (value: unknown) => void;
    vi.mocked(mockCreateTTSJob).mockImplementation(
      () => new Promise((resolve) => { resolveJob = resolve; }) as any,
    );
    const { room, game } = scriptStageGame();
    game.handleInput(room.clients[0], {
      action: "nb_submit_script_voice",
      script: "Witnesses say the raccoon promised free snacks.",
      voicePresetId: "anchor_classic_a",
    });
    await flushAsync();

    const confirmations = () => room.clients[0].send.mock.calls.filter((call: unknown[]) => call[0] === "script_voice_confirmed");
    expect(confirmations()).toHaveLength(1);
    expect(confirmations()[0][1]).toMatchObject({ accepted: true, ttsJobId: null });
    expect(broadcastPayloads(room, "script_voice_update")).toEqual([{ submitted: 1, submittedIds: [expect.any(String)], total: 2 }]);

    resolveJob({ id: "job-1", status: "queued" });
    await flushAsync();
    expect(confirmations()).toHaveLength(2);
    expect(confirmations()[1][1]).toMatchObject({ accepted: true, ttsJobId: "job-1", ttsStatus: "queued" });
    expect(game.session.pendingJobCreations.size).toBe(0);
    game.teardown();
  });

  it("guards every detached promise: a throwing media search is caught, not unhandled", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown) => { rejections.push(reason); };
    process.on("unhandledRejection", onRejection);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { room, game } = scriptStageGame();
      game.session.stage = "gif_selection";
      game._handleMediaSearch = vi.fn(async () => { throw new Error("boom"); });
      game.handleInput(room.clients[0], { action: "nb_search_media", query: "cats" });
      await flushAsync();
      expect(rejections).toEqual([]);
      expect(errorSpy).toHaveBeenCalled();
      game.teardown();
    } finally {
      errorSpy.mockRestore();
      process.off("unhandledRejection", onRejection);
    }
  });
});


// ── The visual stage no longer waits on TTS job creation ────────────────────

describe("NewsBroadcastGame script deadline with a slow TTS API", () => {
  beforeEach(() => {
    vi.mocked(mockIsTTSEnabled).mockReturnValue(true);
    vi.mocked(mockCreateTTSJob).mockReset();
    vi.mocked(mockGetTTSJob).mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("starts the visual stage at once; buffering picks the job ids up later", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new NewsBroadcastGame(room) as any;
    const resolvers: Array<(value: unknown) => void> = [];
    vi.mocked(mockCreateTTSJob).mockImplementation(
      () => new Promise((resolve) => { resolvers.push(resolve); }) as any,
    );
    vi.mocked(mockGetTTSJob).mockResolvedValue({ id: "j", status: "ready", durationMs: 5_000 } as any);

    void game.runRound(1);
    room.clients.forEach((c: any, i: number) => game.handleInput(c, { action: "nb_submit_headline", text: `Raccoon number ${i} elected mayor` }));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(game.session.stage).toBe("script_voice_submission");

    // Nobody submits: at the deadline both drafts are filed and their TTS
    // jobs are requested, but the API never answers yet.
    await vi.advanceTimersByTimeAsync(120_500);
    expect(game.session.stage).toBe("gif_selection");
    expect(game.session.pendingJobCreations.size).toBe(2);
    expect(broadcastPayloads(room, "gif_selection_start")).toHaveLength(1);

    // The spoken text starts with the headline.
    const spoken = vi.mocked(mockCreateTTSJob).mock.calls.map((call: any[]) => call[0].text as string);
    for (const text of spoken) expect(text).toMatch(/^Raccoon number \d elected mayor\. /);

    resolvers.forEach((resolve, i) => resolve({ id: `job-${i}`, status: "queued" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(game.session.pendingJobCreations.size).toBe(0);
    expect([...game.session.broadcastSubmissions.values()].every((s: any) => s.ttsJobId)).toBe(true);
    game.teardown();
  });
});
