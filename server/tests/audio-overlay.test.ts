import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/utils/audioOverlayObjectStore", () => ({
  buildAudioOverlayClipProxyPath: vi.fn((clipId: string) => `/api/audio-overlay/clips/${clipId}`),
  deleteAudioOverlayClips: vi.fn(async () => {}),
  isAudioOverlayObjectStoreEnabled: vi.fn(() => false),
  storeAudioOverlayClip: vi.fn(async () => null),
}));

import AudioOverlayGame from "../src/games/registry-26-audio-overlay";
import {
  normalizeDeclaredAudioMimeType,
  remapSessionId,
  resolveRecordingMimeType,
  sanitizeGifLabel,
  isSafeGifUrl,
  sniffAudioMimeType,
} from "../src/games/registry-26-audio-overlay/audioOverlayLogic";
import {
  STOCK_CLIPS,
  isStockClipId,
  searchStockClips,
  stockClipPool,
} from "../src/games/registry-26-audio-overlay/stockClips";
import { STOCK_CLIP_CATALOGUE } from "../../client/app/src/games/shared/stockClips/catalogue";
import {
  deleteAudioOverlayClips,
  isAudioOverlayObjectStoreEnabled,
  storeAudioOverlayClip,
} from "../src/utils/audioOverlayObjectStore";

function createPlayer(id: string, name: string) {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    micPermission: "granted",
  };
}

function createRoomStub(playerIds: string[] = ["p1", "p2", "p3"]) {
  const names = ["Alex", "Blair", "Casey", "Drew"];
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, names[index] ?? id)]),
  );

  return {
    roomId: "audio-overlay-room",
    state: {
      phase: "in_round",
      selectedGame: "registry-26-audio-overlay",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
        matchMode: "ffa",
        gameMode: "randomized",
      },
      players,
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

function getClient(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  return room.clients.find((client: { sessionId: string }) => client.sessionId === sessionId);
}

function migratePlayer(room: ReturnType<typeof createRoomStub>, oldId: string, newId: string, name?: string) {
  const player = room.state.players.get(oldId);
  if (!player) throw new Error(`Missing player ${oldId}`);

  room.state.players.delete(oldId);
  player.id = newId;
  if (name) player.name = name;
  room.state.players.set(newId, player);

  room.clients = room.clients.map((client: { sessionId: string; send: ReturnType<typeof vi.fn> }) =>
    client.sessionId === oldId ? { sessionId: newId, send: vi.fn() } : client,
  );
}

function createSession(overrides: Record<string, unknown> = {}) {
  return {
    categoryChooserId: "p1",
    chosenCategory: "animals",
    categoryResolve: null,
    stage: "recording",
    allowedGifs: new Map<string, string>(),
    gifSearchCache: new Map(),
    finalResults: null,
    selections: new Map(),
    assignments: new Map(),
    votes: new Map<string, string>(),
    recordingOrder: [] as string[],
    currentRecorderIndex: -1,
    recordingWait: null,
    nextRecordingTurnToken: 0,
    votingEligibleVoterIds: new Set<string>(),
    rng: () => 0.5,
    ...overrides,
  };
}

function createAssignment(playerId: string, playerName: string, overrides: Record<string, unknown> = {}) {
  return {
    playerId,
    playerName,
    gifUrl: `https://example.com/${playerId}.gif`,
    gifLabel: `${playerName} GIF`,
    originalPicker: "Someone Else",
    audioBase64: "",
    audioClipId: null,
    audioDurationSecs: 0,
    ...overrides,
  };
}

function createSelection(playerId: string, playerName: string) {
  return {
    playerId,
    playerName,
    gifUrl: `https://example.com/${playerId}.gif`,
    gifLabel: `${playerName} pick`,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushAsyncWork() {
  await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

const mockedDeleteClips = vi.mocked(deleteAudioOverlayClips);
const mockedObjectStoreEnabled = vi.mocked(isAudioOverlayObjectStoreEnabled);
const mockedStoreClip = vi.mocked(storeAudioOverlayClip);

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
  mockedDeleteClips.mockResolvedValue(undefined);
  mockedObjectStoreEnabled.mockReturnValue(false);
  mockedStoreClip.mockResolvedValue(null);
});

describe("AudioOverlayGame recording submission flow", () => {
  it("acknowledges and advances before object-store offload finishes", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    const resolveCurrentTurn = vi.fn();
    const storeDeferred = deferred<{ clipId: string } | null>();

    mockedObjectStoreEnabled.mockReturnValue(true);
    mockedStoreClip.mockReturnValue(storeDeferred.promise);

    game.session = createSession({
      assignments: new Map([["p1", createAssignment("p1", "Alex")]]),
      recordingOrder: ["p1", "p2"],
      currentRecorderIndex: 0,
      recordingWait: { playerId: "p1", turnToken: 1, resolve: resolveCurrentTurn },
      nextRecordingTurnToken: 1,
    });

    const submissionPromise = game._handleRecordingSubmission(
      getClient(room, "p1"),
      Buffer.from("hello audio").toString("base64"),
      2.5,
    );

    const outcome = await Promise.race([
      submissionPromise.then(() => "resolved"),
      new Promise((resolve) => setTimeout(() => resolve("timeout"), 25)),
    ]);

    expect(outcome).toBe("resolved");
    expect(resolveCurrentTurn).toHaveBeenCalledOnce();
    expect(game.session.recordingWait).toBeNull();
    expect(room.broadcast).toHaveBeenCalledWith("recording_submitted", { playerId: "p1" });

    const assignment = game.session.assignments.get("p1");
    expect(assignment.audioBase64.length).toBeGreaterThan(0);
    expect(assignment.audioClipId).toBeNull();

    storeDeferred.resolve({ clipId: "clip-1" });
    await flushAsyncWork();

    expect(assignment.audioBase64).toBe("");
    expect(assignment.audioClipId).toBe("clip-1");
  });

  it("does not let a late offload completion disturb the next recorder", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    const resolveFirstTurn = vi.fn();
    const resolveSecondTurn = vi.fn();
    const storeDeferred = deferred<{ clipId: string } | null>();

    mockedObjectStoreEnabled.mockReturnValue(true);
    mockedStoreClip.mockReturnValue(storeDeferred.promise);

    game.session = createSession({
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex")],
        ["p2", createAssignment("p2", "Blair")],
      ]),
      recordingOrder: ["p1", "p2"],
      currentRecorderIndex: 0,
      recordingWait: { playerId: "p1", turnToken: 1, resolve: resolveFirstTurn },
      nextRecordingTurnToken: 1,
    });

    await game._handleRecordingSubmission(
      getClient(room, "p1"),
      Buffer.from("first turn audio").toString("base64"),
      1.5,
    );

    game.session.currentRecorderIndex = 1;
    game.session.recordingWait = {
      playerId: "p2",
      turnToken: 2,
      resolve: resolveSecondTurn,
    };

    storeDeferred.resolve({ clipId: "clip-late" });
    await flushAsyncWork();

    expect(resolveFirstTurn).toHaveBeenCalledOnce();
    expect(resolveSecondTurn).not.toHaveBeenCalled();
    expect(game.session.recordingWait?.playerId).toBe("p2");
    expect(game.session.recordingWait?.turnToken).toBe(2);
  });
});

describe("AudioOverlayGame reconnect safety", () => {
  it("migrates session keyed state to the new session id", () => {
    const room = createRoomStub(["old-p1", "p2", "p3"]);
    migratePlayer(room, "old-p1", "new-p1", "Alex Reloaded");

    const game = new AudioOverlayGame(room) as any;
    const recordingWaitResolve = vi.fn();

    game.session = createSession({
      categoryChooserId: "old-p1",
      selections: new Map([
        ["old-p1", createSelection("old-p1", "Alex")],
        ["p2", createSelection("p2", "Blair")],
      ]),
      assignments: new Map([
        ["old-p1", createAssignment("old-p1", "Alex")],
        ["p2", createAssignment("p2", "Blair", { audioBase64: "submitted" })],
      ]),
      votes: new Map([
        ["old-p1", "p2"],
        ["p2", "old-p1"],
      ]),
      recordingOrder: ["old-p1", "p2"],
      currentRecorderIndex: 0,
      recordingWait: { playerId: "old-p1", turnToken: 3, resolve: recordingWaitResolve },
      votingEligibleVoterIds: new Set(["old-p1", "p2", "p3"]),
    });

    game.onPlayerReconnected("old-p1", "new-p1", { sessionId: "new-p1" });

    expect(game.session.categoryChooserId).toBe("new-p1");
    expect(game.session.selections.has("old-p1")).toBe(false);
    expect(game.session.selections.get("new-p1")).toMatchObject({
      playerId: "new-p1",
      playerName: "Alex Reloaded",
    });
    expect(game.session.assignments.has("old-p1")).toBe(false);
    expect(game.session.assignments.get("new-p1")).toMatchObject({
      playerId: "new-p1",
      playerName: "Alex Reloaded",
    });
    expect(game.session.votes.has("old-p1")).toBe(false);
    expect(game.session.votes.get("new-p1")).toBe("p2");
    expect(game.session.votes.get("p2")).toBe("new-p1");
    expect(game.session.recordingOrder).toEqual(["new-p1", "p2"]);
    expect(game.session.recordingWait).toMatchObject({ playerId: "new-p1", turnToken: 3 });
    expect(game.session.votingEligibleVoterIds.has("old-p1")).toBe(false);
    expect(game.session.votingEligibleVoterIds.has("new-p1")).toBe(true);

    const newClient = getClient(room, "new-p1");
    expect(newClient.send).toHaveBeenCalledWith("gif_assigned", expect.objectContaining({
      gifUrl: "https://example.com/old-p1.gif",
      gifLabel: "Alex GIF",
    }));
  });

  it("keeps an offloaded recording attached after reconnecting", async () => {
    const room = createRoomStub(["old-p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    const storeDeferred = deferred<{ clipId: string } | null>();

    mockedObjectStoreEnabled.mockReturnValue(true);
    mockedStoreClip.mockReturnValue(storeDeferred.promise);

    game.session = createSession({
      assignments: new Map([["old-p1", createAssignment("old-p1", "Alex")]]),
      recordingOrder: ["old-p1", "p2"],
      currentRecorderIndex: 0,
      recordingWait: { playerId: "old-p1", turnToken: 1, resolve: vi.fn() },
      nextRecordingTurnToken: 1,
    });

    await game._handleRecordingSubmission(
      getClient(room, "old-p1"),
      Buffer.from("reconnect me").toString("base64"),
      1.8,
    );

    migratePlayer(room, "old-p1", "new-p1", "Alex Reloaded");
    game.onPlayerReconnected("old-p1", "new-p1", { sessionId: "new-p1" });

    storeDeferred.resolve({ clipId: "clip-reconnected" });
    await flushAsyncWork();

    const migratedAssignment = game.session.assignments.get("new-p1");
    expect(migratedAssignment).toMatchObject({
      playerId: "new-p1",
      audioClipId: "clip-reconnected",
      audioBase64: "",
    });
    expect(game.session.assignments.has("old-p1")).toBe(false);
  });
});

describe("AudioOverlayGame voting payload guards", () => {
  it("tracks vote progress against playable entries only", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;

    game.session = createSession({
      stage: "voting",
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex", { audioBase64: "audio-a", audioDurationSecs: 1 })],
        ["p2", createAssignment("p2", "Blair", { audioClipId: "clip-b", audioDurationSecs: 1 })],
        ["p3", createAssignment("p3", "Casey")],
      ]),
      votingEligibleVoterIds: new Set(["p1", "p2", "p3"]),
    });

    expect(game._playableAssignments().map((assignment: { playerId: string }) => assignment.playerId)).toEqual([
      "p1",
      "p2",
    ]);
    expect(
      game._eligibleVotersForEntries(game._playableAssignments()).map((player: { id: string }) => player.id),
    ).toEqual(["p1", "p2", "p3"]);

    game._handleVote(getClient(room, "p3"), "p1");
    game._handleVote(getClient(room, "p2"), "p3");
    game._handleVote(getClient(room, "p1"), "p2");

    expect(game.session.votes.has("p2")).toBe(false);
    expect(game.session.votes.get("p3")).toBe("p1");
    expect(game.session.votes.get("p1")).toBe("p2");
    expect(room.broadcast).toHaveBeenLastCalledWith("vote_count_update", {
      votesIn: 2,
      totalVoters: 3,
    });
  });
});

describe("Audio Overlay TV-only audio broadcasts (1.5)", () => {
  it("builds a TV payload with audio and a phone payload without it", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;

    const assignment = {
      playerId: "p1",
      playerName: "Alex",
      gifUrl: "https://gif.example/1.gif",
      gifLabel: "dance",
      audioBase64: "QUJD",
      audioClipId: null,
      audioDurationSecs: 2,
    };

    const { viewScreen, player } = game._buildPlaybackEntryPayloads(assignment, 2000);

    expect(viewScreen).toMatchObject({
      playerId: "p1",
      audioBase64: "QUJD",
      audioDurationMs: 2000,
    });
    expect(player).not.toHaveProperty("audioBase64");
    expect(player).not.toHaveProperty("audioClipPath");
    expect(player).toMatchObject({ gifUrl: "https://gif.example/1.gif" });
  });

  it("routes the audio payload only to view screens", () => {
    const room = createRoomStub(["p1", "p2"]);
    room.getViewScreenSessionIds = () => new Set(["tv1"]);
    room.clients.push({ sessionId: "tv1", send: vi.fn() });
    const game = new AudioOverlayGame(room) as any;

    game.sendToViewScreens("playback_entry", { audioBase64: "BASE64" });
    game.sendToPlayerClients("playback_entry", { gifUrl: "x.gif" });

    const tv = room.clients.find((c: { sessionId: string }) => c.sessionId === "tv1");
    const p1 = getClient(room, "p1");
    const p2 = getClient(room, "p2");

    expect(tv.send).toHaveBeenCalledWith("playback_entry", { audioBase64: "BASE64" });
    expect(tv.send).not.toHaveBeenCalledWith("playback_entry", { gifUrl: "x.gif" });
    expect(p1.send).toHaveBeenCalledWith("playback_entry", { gifUrl: "x.gif" });
    expect(p1.send).not.toHaveBeenCalledWith("playback_entry", { audioBase64: "BASE64" });
    expect(p2.send).toHaveBeenCalledWith("playback_entry", { gifUrl: "x.gif" });
  });
});

// ── Audit 2026-12 regression coverage ────────────────────────────────────────

/** Minimal valid-looking MP4 (`....ftyp`) bytes, as iOS MediaRecorder emits. */
const MP4_CLIP_BASE64 = Buffer.from([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20, 0x01, 0x02,
]).toString("base64");
/** Minimal WebM (EBML header) bytes. */
const WEBM_CLIP_BASE64 = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81]).toString("base64");

const TEST_GIFS = [
  { url: "https://gifs.example/1.gif", label: "One" },
  { url: "https://gifs.example/2.gif", label: "Two" },
  { url: "https://gifs.example/3.gif", label: "Three" },
];

function addTv(room: ReturnType<typeof createRoomStub>, tvId = "tv1") {
  const tv = { sessionId: tvId, send: vi.fn() };
  room.clients.push(tv);
  room.getViewScreenSessionIds = () => new Set([tvId]);
  return tv;
}

async function advanceUntil(predicate: () => boolean, maxMs = 300_000, stepMs = 100) {
  for (let elapsed = 0; elapsed <= maxMs; elapsed += stepMs) {
    if (predicate()) return;
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  throw new Error("advanceUntil: condition never became true");
}

function sentOf(client: { send: ReturnType<typeof vi.fn> }, type: string) {
  return client.send.mock.calls.filter((call: any[]) => call[0] === type).map((call: any[]) => call[1]);
}

describe("G26-1: base64-mode recordings stay votable after playback", () => {
  it("counts votes and awards scores after the in-memory audio is released", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const tv = addTv(room);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({ ok: true, gifs: TEST_GIFS }));

    const roundPromise = game.runRound(1);
    const session = game.session;
    expect(session.stage).toBe("category");

    game.handleInput(getClient(room, session.categoryChooserId), {
      action: "select_category",
      category: "animals",
    });
    await advanceUntil(() => session.stage === "gif_selection");

    for (const [index, id] of ["p1", "p2", "p3"].entries()) {
      game.handleInput(getClient(room, id), { action: "select_gif", gifUrl: TEST_GIFS[index].url });
    }
    await advanceUntil(() => session.stage === "recording");

    for (let turn = 0; turn < 3; turn++) {
      await advanceUntil(
        () =>
          game.roundSync?.type === "recording_turn" &&
          game.roundSync.payload.playerId === session.recordingOrder[turn],
      );
      const recorderId = session.recordingOrder[turn];
      game.handleInput(getClient(room, recorderId), {
        action: "submit_recording",
        audioBase64: MP4_CLIP_BASE64,
        durationSecs: 1,
        mimeType: "audio/mp4;codecs=mp4a.40.2",
      });
    }

    await advanceUntil(() => session.stage === "voting");

    // The audio stays through the vote (a TV that rejoins now can be sent it)…
    for (const assignment of session.assignments.values()) {
      expect(assignment.audioBase64).toBe(MP4_CLIP_BASE64);
      expect(assignment.hasAudio).toBe(true);
    }
    // …and the TV was told the real container (G26-4).
    const tvEntries = sentOf(tv, "playback_entry");
    expect(tvEntries).toHaveLength(3);
    for (const entry of tvEntries) {
      expect(entry.audioBase64).toBe(MP4_CLIP_BASE64);
      expect(entry.audioMimeType).toBe("audio/mp4");
    }

    const votingStart = room.broadcast.mock.calls.find(([t]: [string]) => t === "voting_start")?.[1];
    expect(votingStart.entries).toHaveLength(3);
    expect(new Set(votingStart.voterIds)).toEqual(new Set(["p1", "p2", "p3"]));

    // Everyone votes for p1 except p1, who votes for p2.
    game.handleInput(getClient(room, "p1"), { action: "vote", targetId: "p2" });
    game.handleInput(getClient(room, "p2"), { action: "vote", targetId: "p1" });
    game.handleInput(getClient(room, "p3"), { action: "vote", targetId: "p1" });
    expect(session.votes.size).toBe(3);
    for (const id of ["p1", "p2", "p3"]) {
      expect(sentOf(getClient(room, id), "vote_confirmed")).toHaveLength(1);
    }

    await advanceUntil(() => game.roundSync?.type === "round_result");
    const results = game.roundSync.payload;
    expect(results.winner).toBe("p1");
    expect(results.entries).toHaveLength(3);
    expect(results.scores).toEqual({ p1: 25 + 2 * 50 + 100, p2: 25 + 50, p3: 25 });

    await vi.advanceTimersByTimeAsync(13_000);
    await roundPromise;
    // M28: released once the results are over; `hasAudio` keeps them scoreable.
    for (const assignment of session.assignments.values()) {
      expect(assignment.audioBase64).toBe("");
      expect(assignment.hasAudio).toBe(true);
    }
    game.scoreRound(1);

    expect(room.state.players.get("p1").score).toBe(225);
    expect(room.state.players.get("p2").score).toBe(75);
    expect(room.state.players.get("p3").score).toBe(25);
  });

  it("keeps an entry playable once its base64 is cleared", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    const assignment = createAssignment("p1", "Alex", { hasAudio: true, audioBase64: "" });
    expect(game._assignmentHasPlayableAudio(assignment)).toBe(true);
  });
});

describe("GX-05: no carry-over from a previous (practice) round", () => {
  it("a skipped round neither replays nor re-scores the previous session", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "results",
      finalResults: { winner: "p1", scores: { p1: 175, p2: 25 }, category: "animals", entries: [] },
    });
    game.roundSync = { type: "round_result", payload: { winner: "p1" }, sentAt: 0 };

    room.state.players.get("p2").micPermission = "denied";
    await game.runRound(1);

    expect(game.session).toBeNull();
    expect(game.roundSync.type).toBe("round_skipped");
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
    expect(room.state.players.get("p2").score).toBe(0);
  });

  it("a stale category fallback cannot clear the next round's resolver", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;

    game.session = createSession({ stage: "category", chosenCategory: null });
    const firstWait = game._waitForCategoryOrTimeout(1_000);
    game.session.categoryResolve();
    await firstWait;

    const nextSession = createSession({ stage: "category", chosenCategory: null });
    game.session = nextSession;
    void game._waitForCategoryOrTimeout(30_000);
    const nextResolve = nextSession.categoryResolve;
    expect(nextResolve).toBeTypeOf("function");

    await vi.advanceTimersByTimeAsync(1_500); // first wait's fallback fires
    expect(nextSession.categoryResolve).toBe(nextResolve);
  });

  it("does not score a round that never reached results", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      assignments: new Map([["p1", createAssignment("p1", "Alex", { hasAudio: true })]]),
    });
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
  });
});

describe("GX-02: display round-state sync", () => {
  it("sends a TV that is not a player the playback audio with the remaining intro", () => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    const room = createRoomStub(["p1", "p2"]);
    const tv = addTv(room);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({ stage: "playback" });
    const entry = createAssignment("p1", "Alex", {
      audioBase64: WEBM_CLIP_BASE64,
      hasAudio: true,
      audioMimeType: "audio/webm",
      audioDurationSecs: 2,
    });
    const { viewScreen, player } = game._buildPlaybackEntryPayloads(entry, 2_000);
    game._setRoundSync("playback_entry", player, viewScreen);

    vi.setSystemTime(102_000);
    game.sendRoundStateSync(tv);
    const [synced] = sentOf(tv, "playback_entry");
    expect(synced.audioBase64).toBe(WEBM_CLIP_BASE64);
    expect(synced.audioMimeType).toBe("audio/webm");
    expect(synced.introDurationMs).toBe(viewScreen.introDurationMs - 2_000);

    // A phone gets the light payload.
    const phone = getClient(room, "p2");
    game.sendRoundStateSync(phone);
    expect(sentOf(phone, "playback_entry")[0]).not.toHaveProperty("audioBase64");

    // Past the intro, the TV shows the GIF without restarting the clip.
    tv.send.mockClear();
    vi.setSystemTime(106_000);
    game.sendRoundStateSync(tv);
    const [late] = sentOf(tv, "playback_entry");
    expect(late).not.toHaveProperty("audioBase64");
    expect(late.introDurationMs).toBe(0);
    expect(late.gifUrl).toBe(entry.gifUrl);
  });

  it("includes shared progress for TVs during GIF selection and voting", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const tv = addTv(room);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "gif_selection",
      selections: new Map([["p1", createSelection("p1", "Alex")]]),
    });
    game._setRoundSync("gif_selection_start", { gifs: [], durationMs: 1000, serverTimestamp: 0 });
    game.sendRoundStateSync(tv);
    expect(sentOf(tv, "gif_selection_start")).toHaveLength(1);
    expect(sentOf(tv, "gif_selection_update")).toEqual([
      { submitted: 1, total: 3, taken: ["https://example.com/p1.gif"] },
    ]);
    expect(sentOf(tv, "gif_selection_confirmed")).toHaveLength(0);

    tv.send.mockClear();
    game.session.stage = "voting";
    game.session.votingEligibleVoterIds = new Set(["p1", "p2", "p3"]);
    game.session.votes = new Map([["p1", "p2"]]);
    game._setRoundSync("voting_start", { entries: [], durationMs: 1000, serverTimestamp: 0 });
    game.sendRoundStateSync(tv);
    expect(sentOf(tv, "vote_count_update")).toEqual([{ votesIn: 1, totalVoters: 3 }]);
    expect(sentOf(tv, "vote_confirmed")).toHaveLength(0);
  });
});

describe("Phone status restore on refresh", () => {
  it("re-sends a player's own GIF pick and vote with the phase snapshot", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "gif_selection",
      selections: new Map([["p1", createSelection("p1", "Alex")]]),
    });
    game._setRoundSync("gif_selection_start", { gifs: [] });
    const p1 = getClient(room, "p1");
    game.sendRoundStateSync(p1);
    expect(sentOf(p1, "gif_selection_confirmed")).toEqual([{ gifUrl: "https://example.com/p1.gif" }]);

    p1.send.mockClear();
    game.session.stage = "voting";
    game.session.votingEligibleVoterIds = new Set(["p1", "p2", "p3"]);
    game.session.votes = new Map([["p1", "p2"]]);
    game._setRoundSync("voting_start", { entries: [] });
    game.sendRoundStateSync(p1);
    expect(sentOf(p1, "vote_confirmed")).toEqual([{ targetId: "p2" }]);
  });

  it("a vote naming a player's pre-refresh id counts for them", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "voting",
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex", { hasAudio: true })],
        ["p2", createAssignment("p2", "Blair", { hasAudio: true })],
      ]),
      votingEligibleVoterIds: new Set(["p1", "p2", "p3"]),
      votes: new Map(),
    });
    // p2 refreshes during voting; p3's ballot still says "p2".
    migratePlayer(room, "p2", "p2b");
    game.onPlayerReconnected("p2", "p2b", getClient(room, "p2b"));
    const p3 = getClient(room, "p3");
    game.handleInput(p3, { action: "vote", targetId: "p2" });
    expect(sentOf(p3, "vote_rejected")).toEqual([]);
    expect(sentOf(p3, "vote_confirmed")).toEqual([{ targetId: "p2b" }]);
    expect(game.session.votes.get("p3")).toBe("p2b");
    // ...and p2b still can't vote for themselves via the old id.
    const p2b = getClient(room, "p2b");
    game.handleInput(p2b, { action: "vote", targetId: "p2" });
    expect(sentOf(p2b, "vote_rejected")).toEqual([{ reason: "invalid_target" }]);
  });

  it("re-confirms a repeated vote instead of ignoring it", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "voting",
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex", { hasAudio: true })],
        ["p2", createAssignment("p2", "Blair", { hasAudio: true })],
      ]),
      votingEligibleVoterIds: new Set(["p1", "p2", "p3"]),
      votes: new Map([["p3", "p1"]]),
    });
    const p3 = getClient(room, "p3");
    game.handleInput(p3, { action: "vote", targetId: "p2" });
    expect(sentOf(p3, "vote_confirmed")).toEqual([{ targetId: "p1" }]);
    expect(game.session.votes.get("p3")).toBe("p1");
  });

  it("acknowledges a resubmitted take from a recorder who already submitted", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      assignments: new Map([["p1", createAssignment("p1", "Alex", { hasAudio: true })]]),
      recordingOrder: ["p1", "p2"],
      currentRecorderIndex: 0,
      recordingWait: null,
    });
    const p1 = getClient(room, "p1");
    await game._handleRecordingSubmission(p1, WEBM_CLIP_BASE64, 1);
    expect(sentOf(p1, "recording_submitted")).toEqual([{ playerId: "p1" }]);
    expect(sentOf(p1, "recording_rejected")).toHaveLength(0);
  });

  it("tells a refreshed recorder their take is already in", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      assignments: new Map([["p1", createAssignment("p1", "Alex", { hasAudio: true })]]),
    });
    game._setRoundSync("recording_turn", { playerId: "p1", playerName: "Alex", mode: "randomized" });
    const p1 = getClient(room, "p1");
    game.sendRoundStateSync(p1);
    const types = p1.send.mock.calls.map(([t]: [string]) => t);
    expect(types).toEqual(["gif_assigned", "recording_turn", "recording_submitted"]);
  });
});

describe("GX-08: reconnect re-keys cached round payloads", () => {
  it("lets a refreshed recorder resume their turn under the new id", () => {
    const room = createRoomStub(["old-p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      categoryChooserId: "old-p1",
      assignments: new Map([["old-p1", createAssignment("old-p1", "Alex")]]),
      recordingOrder: ["old-p1", "p2"],
      currentRecorderIndex: 0,
      recordingWait: { playerId: "old-p1", turnToken: 1, resolve: vi.fn() },
    });
    game._setRoundSync("recording_turn", { playerId: "old-p1", playerName: "Alex", mode: "randomized" });

    migratePlayer(room, "old-p1", "new-p1");
    game.onPlayerReconnected("old-p1", "new-p1", { sessionId: "new-p1" });

    const p1 = getClient(room, "new-p1");
    p1.send.mockClear();
    game.sendRoundStateSync(p1);
    expect(sentOf(p1, "recording_turn")[0].playerId).toBe("new-p1");
    expect(sentOf(p1, "gif_assigned")).toHaveLength(1);
    expect(game._currentRecorderId()).toBe("new-p1");
  });

  it("re-keys chooser ids, voter lists and final score maps", () => {
    const room = createRoomStub(["old-p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "results",
      finalResults: {
        winner: "old-p1",
        scores: { "old-p1": 175, p2: 25 },
        category: "animals",
        entries: [{ playerId: "old-p1", playerName: "Alex", gifUrl: "", gifLabel: "", voteCount: 1 }],
      },
    });
    game._setRoundSync("voting_start", { voterIds: ["old-p1", "p2"], entries: [{ playerId: "old-p1" }] });

    migratePlayer(room, "old-p1", "new-p1");
    game.onPlayerReconnected("old-p1", "new-p1", { sessionId: "new-p1" });

    expect(game.roundSync.payload).toEqual({ voterIds: ["new-p1", "p2"], entries: [{ playerId: "new-p1" }] });
    expect(game.session.finalResults.winner).toBe("new-p1");
    game.scoreRound(1);
    expect(room.state.players.get("new-p1").score).toBe(175);
  });

  it("remapSessionId replaces values and keys without mutating the input", () => {
    const input = { chooserId: "a", nested: [{ id: "a" }, "b"], scores: { a: 1, b: 2 }, other: "ab" };
    const out = remapSessionId(input, "a", "z");
    expect(out).toEqual({ chooserId: "z", nested: [{ id: "z" }, "b"], scores: { z: 1, b: 2 }, other: "ab" });
    expect(input.chooserId).toBe("a");
  });
});

describe("G26-2: players without a mic get explicit replies", () => {
  it("answers a no-mic search instead of leaving it on Searching…", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.state.players.get("p3").micPermission = "denied";
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({ ok: true, gifs: TEST_GIFS }));
    game.session = createSession({ stage: "gif_selection" });

    const p3 = getClient(room, "p3");
    game.handleInput(p3, { action: "search_gifs", query: "cats" });
    expect(sentOf(p3, "gif_search_results")).toEqual([{ gifs: [], query: "cats", error: "mic_required" }]);
    expect(game.gifSearch).not.toHaveBeenCalled();

    game.handleInput(p3, { action: "select_gif", gifUrl: TEST_GIFS[0].url });
    expect(sentOf(p3, "gif_selection_rejected")).toEqual([{ reason: "mic_required" }]);
  });

  it("rejects votes from players outside the voting roster", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "voting",
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex", { hasAudio: true })],
        ["p2", createAssignment("p2", "Blair", { hasAudio: true })],
      ]),
      votingEligibleVoterIds: new Set(["p1", "p2"]),
    });
    const p3 = getClient(room, "p3");
    game.handleInput(p3, { action: "vote", targetId: "p1" });
    expect(sentOf(p3, "vote_rejected")).toEqual([{ reason: "not_eligible" }]);
    expect(game.session.votes.size).toBe(0);
  });

  it("replies to malformed and out-of-phase searches", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({ ok: true, gifs: TEST_GIFS }));
    game.session = createSession({ stage: "recording" });
    const p1 = getClient(room, "p1");

    game.handleInput(p1, { action: "search_gifs", query: 42 });
    game.handleInput(p1, { action: "search_gifs", query: "dogs" });
    expect(sentOf(p1, "gif_search_results")).toEqual([
      { gifs: [], query: "", error: "invalid_query" },
      { gifs: [], query: "dogs", error: "search_closed" },
    ]);
    expect(game.gifSearch).not.toHaveBeenCalled();
  });

  it("answers a failed API search with stock clips instead of an empty grid", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => {
      throw new Error("network down");
    });
    game.session = createSession({ stage: "gif_selection" });
    const p1 = getClient(room, "p1");
    game.handleInput(p1, { action: "search_gifs", query: "dogs" });
    await flushAsyncWork();
    const [reply] = sentOf(p1, "gif_search_results");
    expect(reply.query).toBe("dogs");
    expect(reply.error).toBeUndefined();
    expect(reply.fallback).toBe(true);
    expect(reply.gifs.length).toBeGreaterThan(0);
    // The category's own clips lead the fallback pool…
    expect(reply.gifs[0].url).toMatch(/^stock:/);
    expect(STOCK_CLIPS.find((c) => c.id === reply.gifs[0].url)?.category).toBe("animals");
    // …and every one of them is now pickable.
    game.handleInput(p1, { action: "select_gif", gifUrl: reply.gifs[0].url });
    expect(game.session.selections.get("p1").gifUrl).toBe(reply.gifs[0].url);
  });
});

describe("G26-3: GIF search throttle, cache and label validation", () => {
  it("uses the server's label for a pick and ignores the client's", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "gif_selection",
      allowedGifs: new Map([["https://gifs.example/1.gif", "Server label"]]),
    });
    const p1 = getClient(room, "p1");
    game.handleInput(p1, {
      action: "select_gif",
      gifUrl: "https://gifs.example/1.gif",
      gifLabel: "<b>injected</b>".repeat(500),
    });
    expect(game.session.selections.get("p1").gifLabel).toBe("Server label");

    game.handleInput(p1, { action: "select_gif", gifUrl: "https://evil.example/x.gif" });
    expect(sentOf(p1, "gif_selection_rejected")).toEqual([{ reason: "unknown_gif" }]);
    expect(game.session.selections.get("p1").gifUrl).toBe("https://gifs.example/1.gif");
  });

  it("rejects picks outside the GIF selection phase", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "recording",
      allowedGifs: new Map([["https://gifs.example/1.gif", "One"]]),
    });
    const p1 = getClient(room, "p1");
    game.handleInput(p1, { action: "select_gif", gifUrl: "https://gifs.example/1.gif" });
    expect(sentOf(p1, "gif_selection_rejected")).toEqual([{ reason: "selection_closed" }]);
    expect(game.session.selections.size).toBe(0);
  });

  it("coalesces rapid searches so only the latest query hits the API", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    const search = deferred<{ ok: boolean; gifs: typeof TEST_GIFS }>();
    game.gifSearch = vi.fn((query: string) =>
      query === "ca" ? search.promise : Promise.resolve({ ok: true, gifs: [TEST_GIFS[1]] }),
    );
    game.session = createSession({ stage: "gif_selection" });
    const p1 = getClient(room, "p1");

    game.handleInput(p1, { action: "search_gifs", query: "ca" });
    game.handleInput(p1, { action: "search_gifs", query: "cat" });
    game.handleInput(p1, { action: "search_gifs", query: "cats" });
    expect(game.gifSearch).toHaveBeenCalledTimes(1);

    search.resolve({ ok: true, gifs: [TEST_GIFS[0]] });
    await vi.advanceTimersByTimeAsync(1_100);

    expect(game.gifSearch.mock.calls.map(([q]: [string]) => q)).toEqual(["ca", "cats"]);
    expect(sentOf(p1, "gif_search_results").map((r: { query: string }) => r.query)).toEqual(["ca", "cats"]);
  });

  it("serves repeated queries from the round cache", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({ ok: true, gifs: TEST_GIFS }));
    game.session = createSession({ stage: "gif_selection" });

    game.handleInput(getClient(room, "p1"), { action: "search_gifs", query: "Dogs" });
    await flushAsyncWork();
    const p2 = getClient(room, "p2");
    game.handleInput(p2, { action: "search_gifs", query: "dogs" });

    expect(game.gifSearch).toHaveBeenCalledTimes(1);
    expect(sentOf(p2, "gif_search_results")).toEqual([{ gifs: TEST_GIFS, query: "dogs" }]);
  });

  it("caps API searches per player per round", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({ ok: true, gifs: [] }));
    game.session = createSession({ stage: "gif_selection" });
    const p1 = getClient(room, "p1");

    for (let i = 0; i < 31; i++) {
      game.handleInput(p1, { action: "search_gifs", query: `query ${i}` });
      await vi.advanceTimersByTimeAsync(1_100);
    }
    expect(game.gifSearch).toHaveBeenCalledTimes(30);
    expect(sentOf(p1, "gif_search_results").at(-1)).toEqual({ gifs: [], query: "query 30", error: "rate_limited" });
  });

  it("a reconnect doesn't reset the search quota", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({ ok: true, gifs: [] }));
    game.session = createSession({ stage: "gif_selection" });

    for (let i = 0; i < 30; i++) {
      game.handleInput(getClient(room, "p1"), { action: "search_gifs", query: `query ${i}` });
      await vi.advanceTimersByTimeAsync(1_100);
    }
    expect(game.gifSearch).toHaveBeenCalledTimes(30);

    migratePlayer(room, "p1", "p1b");
    game.onPlayerReconnected("p1", "p1b", getClient(room, "p1b"));
    const p1b = getClient(room, "p1b");
    game.handleInput(p1b, { action: "search_gifs", query: "one more" });
    await vi.advanceTimersByTimeAsync(1_100);
    expect(game.gifSearch).toHaveBeenCalledTimes(30);
    expect(sentOf(p1b, "gif_search_results").at(-1)).toEqual({ gifs: [], query: "one more", error: "rate_limited" });
  });

  it("drops unsafe URLs and sanitises labels from the GIF backend", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({
      ok: true,
      gifs: [
        { url: "javascript:alert(1)", label: "bad" },
        { url: "http://insecure.example/a.gif", label: "insecure" },
        { url: "https://gifs.example/ok.gif", label: `  multi\nline\u0000 ${"x".repeat(200)}` },
      ],
    }));
    game.session = createSession({ stage: "gif_selection" });
    const p1 = getClient(room, "p1");
    game.handleInput(p1, { action: "search_gifs", query: "anything" });
    await flushAsyncWork();

    const [reply] = sentOf(p1, "gif_search_results");
    expect(reply.gifs).toHaveLength(1);
    expect(reply.gifs[0].url).toBe("https://gifs.example/ok.gif");
    expect(reply.gifs[0].label.length).toBeLessThanOrEqual(80);
    expect(reply.gifs[0].label).not.toContain("\n");
    expect(reply.gifs[0].label).not.toContain(String.fromCharCode(0));
    expect([...game.session.allowedGifs.keys()]).toEqual(["https://gifs.example/ok.gif"]);
  });

  it("sanitizeGifLabel / isSafeGifUrl handle untrusted values", () => {
    expect(sanitizeGifLabel(undefined)).toBe("GIF");
    expect(sanitizeGifLabel("   ")).toBe("GIF");
    expect(sanitizeGifLabel(" Evil\tlaugh ")).toBe("Evil laugh");
    expect(isSafeGifUrl("https://a.example/x.gif")).toBe(true);
    expect(isSafeGifUrl("data:image/gif;base64,AAAA")).toBe(false);
    expect(isSafeGifUrl(42)).toBe(false);
  });
});

describe("G26-4: recording MIME type is honoured", () => {
  it("normalises declared types against the allowlist", () => {
    expect(normalizeDeclaredAudioMimeType("audio/webm;codecs=opus")).toBe("audio/webm");
    expect(normalizeDeclaredAudioMimeType("audio/mp4;codecs=mp4a.40.2")).toBe("audio/mp4");
    expect(normalizeDeclaredAudioMimeType("audio/m4a")).toBe("audio/mp4");
    expect(normalizeDeclaredAudioMimeType("AUDIO/AAC")).toBe("audio/aac");
    expect(normalizeDeclaredAudioMimeType("text/html")).toBeNull();
    expect(normalizeDeclaredAudioMimeType(42)).toBeNull();
  });

  it("prefers the container sniffed from the bytes", () => {
    expect(sniffAudioMimeType(Buffer.from(MP4_CLIP_BASE64, "base64"))).toBe("audio/mp4");
    expect(sniffAudioMimeType(Buffer.from(WEBM_CLIP_BASE64, "base64"))).toBe("audio/webm");
    expect(sniffAudioMimeType(Buffer.from("OggS\0\0\0\0"))).toBe("audio/ogg");
    expect(sniffAudioMimeType(Buffer.from([0xff, 0xf1, 0x50, 0x80]))).toBe("audio/aac");
    expect(sniffAudioMimeType(Buffer.from("ID3\u0004"))).toBe("audio/mpeg");
    // Mislabelled iOS take: bytes win over the declared type.
    expect(resolveRecordingMimeType("audio/webm", Buffer.from(MP4_CLIP_BASE64, "base64"))).toBe("audio/mp4");
    // Unknown bytes: declared allowlisted type, else WebM.
    expect(resolveRecordingMimeType("audio/mp4", Buffer.from("????"))).toBe("audio/mp4");
    expect(resolveRecordingMimeType("video/x-evil", Buffer.from("????"))).toBe("audio/webm");
  });

  it("stores the type on the assignment and the object-store clip", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    mockedObjectStoreEnabled.mockReturnValue(true);
    mockedStoreClip.mockResolvedValue({ clipId: "clip-mp4" });
    game.session = createSession({
      assignments: new Map([["p1", createAssignment("p1", "Alex")]]),
      recordingOrder: ["p1", "p2"],
      currentRecorderIndex: 0,
      recordingWait: { playerId: "p1", turnToken: 1, resolve: vi.fn() },
      nextRecordingTurnToken: 1,
    });

    await game._handleRecordingSubmission(getClient(room, "p1"), MP4_CLIP_BASE64, 1.2, "audio/mp4");
    await flushAsyncWork();

    const assignment = game.session.assignments.get("p1");
    expect(assignment.audioMimeType).toBe("audio/mp4");
    expect(mockedStoreClip).toHaveBeenCalledWith(expect.any(Buffer), "audio/mp4");
    const { viewScreen } = game._buildPlaybackEntryPayloads(assignment, 1_200);
    expect(viewScreen).toMatchObject({
      audioClipPath: "/api/audio-overlay/clips/clip-mp4",
      audioMimeType: "audio/mp4",
    });
  });

  it("rejects non-string recordings explicitly", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      assignments: new Map([["p1", createAssignment("p1", "Alex")]]),
      recordingOrder: ["p1", "p2"],
      currentRecorderIndex: 0,
      recordingWait: { playerId: "p1", turnToken: 1, resolve: vi.fn() },
    });
    const p1 = getClient(room, "p1");
    await game._handleRecordingSubmission(p1, ["not", "a", "string"], 1);
    expect(sentOf(p1, "recording_rejected")).toEqual([{ reason: "empty_recording" }]);
    expect(game.session.assignments.get("p1").hasAudio).toBeFalsy();
  });
});

// ── 2026-12 revamp: stock clips, TV-only dubs, numbered reel vote ───────────

describe("Stock clips: playable with no GIF service", () => {
  const STOCK_CATEGORIES = ["evil_laughs", "animals", "vehicles", "yells", "dance", "sports"];

  it("requires a TV, since only the TV plays the dubs", () => {
    expect((AudioOverlayGame as unknown as { requiresTV: boolean }).requiresTV).toBe(true);
  });

  it("has at least 3 clips per category, unique ids, all drawn by the client", () => {
    const ids = STOCK_CLIPS.map((clip) => clip.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const category of STOCK_CATEGORIES) {
      expect(STOCK_CLIPS.filter((clip) => clip.category === category).length).toBeGreaterThanOrEqual(3);
    }
    // Parity with client/app/src/games/shared/stockClips/catalogue.ts.
    expect(new Set(Object.keys(STOCK_CLIP_CATALOGUE))).toEqual(new Set(ids));
    for (const clip of STOCK_CLIPS) {
      expect(STOCK_CLIP_CATALOGUE[clip.id].category).toBe(clip.category);
      expect(STOCK_CLIP_CATALOGUE[clip.id].loopMs).toBeGreaterThan(0);
    }
  });

  it("searches the catalogue by keyword and rejects unknown ids", () => {
    expect(searchStockClips("rocket")[0].url).toBe("stock:rocket-launch");
    expect(searchStockClips("cats").map((g) => g.url)).toEqual(
      expect.arrayContaining(["stock:evil-cat", "stock:cucumber-cat"]),
    );
    expect(searchStockClips("zzzz")).toEqual([]);
    expect(searchStockClips("the")).toEqual([]);
    expect(isStockClipId("stock:rocket-launch")).toBe(true);
    expect(isStockClipId("stock:nope")).toBe(false);
    // A category's own clips lead its pool, then everything else.
    const pool = stockClipPool("dance");
    expect(pool).toHaveLength(STOCK_CLIPS.length);
    expect(pool.slice(0, 3).every((g) => STOCK_CLIPS.find((c) => c.id === g.url)?.category === "dance")).toBe(true);
  });

  it("plays a whole round on stock clips when there is no Klipy key", async () => {
    vi.useFakeTimers();
    const savedKey = process.env.KLIPY_API_KEY;
    delete process.env.KLIPY_API_KEY;
    try {
      const room = createRoomStub(["p1", "p2", "p3"]);
      const tv = addTv(room);
      const game = new AudioOverlayGame(room) as any;

      const roundPromise = game.runRound(1);
      const session = game.session;
      game.handleInput(getClient(room, session.categoryChooserId), {
        action: "select_category",
        category: "vehicles",
      });
      await advanceUntil(() => session.stage === "gif_selection");

      const start = game.roundSync.payload;
      expect(start.searchMode).toBe("stock");
      expect(start.searchTerm).toBe("");
      expect(new Set(start.selectorIds)).toEqual(new Set(["p1", "p2", "p3"]));
      expect(start.gifs.every((g: { url: string }) => g.url.startsWith("stock:"))).toBe(true);
      expect(start.gifs.slice(0, 3).map((g: { url: string }) => STOCK_CLIPS.find((c) => c.id === g.url)?.category))
        .toEqual(["vehicles", "vehicles", "vehicles"]);

      // Two pick; p3 never does and is auto-assigned one of the category's clips.
      game.handleInput(getClient(room, "p1"), { action: "select_gif", gifUrl: start.gifs[0].url });
      game.handleInput(getClient(room, "p2"), { action: "select_gif", gifUrl: start.gifs[5].url });
      await advanceUntil(() => session.stage === "recording");
      const p3Pick = session.selections.get("p3");
      expect(STOCK_CLIPS.find((c) => c.id === p3Pick.gifUrl)?.category).toBe("vehicles");
      expect(p3Pick.gifLabel).toBe(STOCK_CLIPS.find((c) => c.id === p3Pick.gifUrl)?.label);

      for (let turn = 0; turn < 3; turn++) {
        await advanceUntil(
          () =>
            game.roundSync?.type === "recording_turn" &&
            game.roundSync.payload.playerId === session.recordingOrder[turn],
        );
        const turnPayload = game.roundSync.payload;
        expect(turnPayload.turnNumber).toBe(turn + 1);
        expect(turnPayload.turnCount).toBe(3);
        expect(turnPayload.durationMs).toBe(60_000); // the stub's 60 s time limit
        expect(turnPayload.upNext).toHaveLength(2 - turn);
        game.handleInput(getClient(room, session.recordingOrder[turn]), {
          action: "submit_recording",
          audioBase64: WEBM_CLIP_BASE64,
          durationSecs: 2,
          mimeType: "audio/webm",
        });
      }

      await advanceUntil(() => session.stage === "voting");
      const tvEntries = sentOf(tv, "playback_entry");
      expect(tvEntries.map((e: { entryNumber: number }) => e.entryNumber)).toEqual([1, 2, 3]);
      expect(tvEntries.every((e: { entryCount: number }) => e.entryCount === 3)).toBe(true);
      // Every dub plays once, anonymously (no name until results).
      expect(new Set(tvEntries.map((e: { playerId: string }) => e.playerId))).toEqual(new Set(session.recordingOrder));
      expect(tvEntries.every((e: object) => !("playerName" in e))).toBe(true);
      const phoneEntries = sentOf(getClient(room, "p1"), "playback_entry");
      expect(phoneEntries[0]).not.toHaveProperty("audioBase64");
      expect(phoneEntries[0]).not.toHaveProperty("playerName");
      expect(phoneEntries[0].entryNumber).toBe(1);

      const voting = game.roundSync.payload;
      expect(voting.entries.map((e: { entryNumber: number }) => e.entryNumber)).toEqual([1, 2, 3]);
      expect(voting.entries.every((e: object) => !("playerName" in e))).toBe(true);
      // Vote numbers match the playback numbers.
      expect(voting.entries.map((e: { playerId: string }) => e.playerId)).toEqual(
        tvEntries.map((e: { playerId: string }) => e.playerId),
      );
      expect(voting.entries.every((e: { audioDurationMs: number }) => e.audioDurationMs === 2_000)).toBe(true);
      expect(voting.reelStartDelayMs).toBeGreaterThan(0);
      expect(voting.reelGapMs).toBeGreaterThan(0);
      expect(voting.durationMs).toBe(35_000);

      // Votes by number: dub #1 wins two votes to one.
      const byNumber = (n: number) => voting.entries.find((e: { entryNumber: number }) => e.entryNumber === n).playerId;
      const [a, b, c] = [byNumber(1), byNumber(2), byNumber(3)];
      game.handleInput(getClient(room, a), { action: "vote", entryNumber: 2 });
      game.handleInput(getClient(room, b), { action: "vote", entryNumber: 1 });
      game.handleInput(getClient(room, c), { action: "vote", entryNumber: 1 });
      expect(sentOf(getClient(room, b), "vote_confirmed")).toEqual([{ targetId: a, entryNumber: 1 }]);
      await advanceUntil(() => game.roundSync?.type === "round_result");
      const results = game.roundSync.payload;
      expect(results.winner).toBe(a);
      expect(results.entries.find((e: { playerId: string }) => e.playerId === a).entryNumber).toBe(1);
      // Names come back at results.
      expect(results.entries.every((e: { playerName: string }) => typeof e.playerName === "string")).toBe(true);

      await vi.advanceTimersByTimeAsync(13_000);
      await roundPromise;
    } finally {
      if (savedKey === undefined) delete process.env.KLIPY_API_KEY;
      else process.env.KLIPY_API_KEY = savedKey;
    }
  });

  it("uses stock clips at once when the GIF service finds nothing", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifServiceConfigured = () => true;
    game.gifSearch = vi.fn(async () => ({ ok: true, gifs: [] }));

    void game.runRound(1);
    const session = game.session;
    game.handleInput(getClient(room, session.categoryChooserId), { action: "select_category", category: "dance" });
    await advanceUntil(() => session.stage === "gif_selection");

    expect(game.gifSearch).toHaveBeenCalledTimes(1);
    const start = game.roundSync.payload;
    expect(start.searchMode).toBe("klipy");
    expect(start.searchTerm).toBe("dancing funny moves");
    expect(start.gifs[0].url).toMatch(/^stock:/);
    expect(game.roundSync.type).toBe("gif_selection_start");
    game.teardown();
  });

  it("retries a failing GIF service, then falls back instead of skipping", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifServiceConfigured = () => true;
    game.gifSearch = vi.fn(async () => ({ ok: false, gifs: [] }));

    void game.runRound(1);
    const session = game.session;
    game.handleInput(getClient(room, session.categoryChooserId), { action: "select_category", category: "sports" });
    await advanceUntil(() => session.stage === "gif_selection");

    expect(game.gifSearch).toHaveBeenCalledTimes(3);
    const start = game.roundSync.payload;
    expect(start.gifs.length).toBe(STOCK_CLIPS.length);
    expect(start.durationMs).toBe(120_000);
    expect(room.broadcast).not.toHaveBeenCalledWith("round_skipped", expect.anything());
    game.teardown();
  });

  it("answers a stock search by keyword, and flags a miss as a fallback", async () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({ ok: false, gifs: [], unavailable: true }));
    game.session = createSession({ stage: "gif_selection", chosenCategory: "yells" });
    const p1 = getClient(room, "p1");

    game.handleInput(p1, { action: "search_gifs", query: "rocket" });
    await flushAsyncWork();
    const [hit] = sentOf(p1, "gif_search_results");
    expect(hit.gifs[0].url).toBe("stock:rocket-launch");
    expect(hit.fallback).toBeUndefined();

    await new Promise((resolve) => setTimeout(resolve, 1_050));
    game.handleInput(p1, { action: "search_gifs", query: "submarine" });
    // The throttle reads Date.now(), the sleep a monotonic timer: if the wall
    // clock lags, the search is held back a few ms, so wait for its answer.
    await vi.waitFor(() => expect(sentOf(p1, "gif_search_results")).toHaveLength(2), { timeout: 2_000 });
    const miss = sentOf(p1, "gif_search_results")[1];
    expect(miss.fallback).toBe(true);
    expect(STOCK_CLIPS.find((c) => c.id === miss.gifs[0].url)?.category).toBe("yells");
  });

  it("only accepts stock ids that are in the catalogue", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({ stage: "gif_selection" });
    game._registerAllowedGifs(game.session, [
      { url: "stock:nope", label: "fake" },
      { url: "stock:slam-dunk", label: "<b>client label</b>" },
    ]);
    expect([...game.session.allowedGifs.entries()]).toEqual([["stock:slam-dunk", "Slam dunk shakes the hoop"]]);
    const p1 = getClient(room, "p1");
    game.handleInput(p1, { action: "select_gif", gifUrl: "stock:nope" });
    expect(sentOf(p1, "gif_selection_rejected")).toEqual([{ reason: "unknown_gif" }]);
  });
});

describe("Pacing follows the room", () => {
  it("the recording turn follows the lobby time limit, clamped to 20–120 s", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    expect((AudioOverlayGame as unknown as { defaultTimeLimitSecs: number }).defaultTimeLimitSecs).toBe(55);
    room.state.gameConfig.timeLimitSecs = 60;
    expect(game.recordingTurnMs()).toBe(60_000);
    room.state.gameConfig.timeLimitSecs = 10;
    expect(game.recordingTurnMs()).toBe(20_000);
    room.state.gameConfig.timeLimitSecs = 300;
    expect(game.recordingTurnMs()).toBe(120_000);
    room.state.gameConfig.timeLimitSecs = Number.NaN;
    expect(game.recordingTurnMs()).toBe(55_000);
    room.state.gameConfig.relaxedTimers = true;
    expect(game.recordingTurnMs()).toBe(82_500);
  });

  it("the vote lasts the replay reel plus time to decide", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    const entries = (n: number, secs: number) =>
      Array.from({ length: n }, (_, i) => createAssignment(`p${i}`, `P${i}`, { audioDurationSecs: secs, hasAudio: true }));
    expect(game._votingDurationMs(entries(2, 1))).toBe(35_000);
    expect(game._votingDurationMs(entries(6, 8))).toBe(1_500 + 6 * (8_000 + 1_500) + 15_000);
    expect(game._votingDurationMs(entries(12, 10))).toBe(1_500 + 12 * (10_000 + 1_500) + 15_000);
    expect(game._votingDurationMs(entries(20, 10))).toBe(180_000);
    room.state.gameConfig.relaxedTimers = true;
    expect(game._votingDurationMs(entries(2, 1))).toBe(52_500);
  });

  it("seeds the round from the game run and round, not the clock", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    room.state.roomCode = "ABCD";
    const game = new AudioOverlayGame(room) as any;
    vi.setSystemTime(1_000);
    const first = game._createSessionRng(1);
    vi.setSystemTime(9_999_999);
    const second = game._createSessionRng(1);
    expect([first(), first(), first()]).toEqual([second(), second(), second()]);
    expect(game._createSessionRng(2)()).not.toBe(game._createSessionRng(1)());
  });

  it("re-sent countdowns carry the server-measured elapsed time (CLI-17)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const room = createRoomStub(["p1", "p2", "p3"]);
    const tv = addTv(room);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({ stage: "voting", votingEligibleVoterIds: new Set(["p1", "p2"]) });
    game._setRoundSync("voting_start", { entries: [], durationMs: 30_000, serverTimestamp: 50_000 });
    vi.setSystemTime(57_500);
    const p1 = getClient(room, "p1");
    game.sendRoundStateSync(p1);
    game.sendRoundStateSync(tv);
    expect(sentOf(p1, "voting_start")[0].elapsedMs).toBe(7_500);
    expect(sentOf(tv, "voting_start")[0].elapsedMs).toBe(7_500);
    // The cached payload itself is untouched (fresh broadcasts have none).
    expect(game.roundSync.payload).not.toHaveProperty("elapsedMs");
  });

  it("accepts a vote by entry number and refuses your own number", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "voting",
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex", { entryNumber: 2, audioBase64: WEBM_CLIP_BASE64, hasAudio: true })],
        ["p2", createAssignment("p2", "Blair", { entryNumber: 1, audioBase64: WEBM_CLIP_BASE64, hasAudio: true })],
        ["p3", createAssignment("p3", "Casey", { entryNumber: 3, audioBase64: WEBM_CLIP_BASE64, hasAudio: true })],
      ]),
      votingEligibleVoterIds: new Set(["p1", "p2", "p3"]),
    });
    const p1 = getClient(room, "p1");
    game.handleInput(p1, { action: "vote", entryNumber: 2 });
    expect(sentOf(p1, "vote_rejected")).toEqual([{ reason: "invalid_target" }]);
    game.handleInput(p1, { action: "vote", entryNumber: 99 });
    expect(sentOf(p1, "vote_rejected")).toHaveLength(2);
    game.handleInput(p1, { action: "vote", entryNumber: 3 });
    expect(game.session.votes.get("p1")).toBe("p3");
    expect(sentOf(p1, "vote_confirmed")).toEqual([{ targetId: "p3", entryNumber: 3 }]);
  });

  it("tells the TV who records next", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex")],
        ["p2", createAssignment("p2", "Blair")],
        ["p3", createAssignment("p3", "Casey")],
      ]),
      recordingOrder: ["p2", "p3", "p1"],
    });
    expect(game._turnInfo(0)).toEqual({ turnNumber: 1, turnCount: 3, upNext: ["Casey", "Alex"] });
    room.state.players.get("p3").isConnected = false;
    room.state.players.get("p3").disconnectedAt = 1; // long gone
    expect(game._turnInfo(0).upNext).not.toContain("Casey");
  });
});

describe("Rounds: the game plays the rounds the host picks", () => {
  /** Play one whole stock-clip round; `winnerId` gets everyone else's vote. */
  async function playStockRound(
    game: any,
    room: ReturnType<typeof createRoomStub>,
    round: number,
    opts: { winnerId?: string; category?: string } = {},
  ) {
    room.state.currentRound = round;
    const roundPromise = game.runRound(round);
    const session = game.session;
    const categoryStart = game.roundSync.payload;
    const category =
      opts.category ??
      categoryStart.categories.find((c: { id: string; played: boolean }) => !c.played && c.id !== "any").id;
    game.handleInput(getClient(room, session.categoryChooserId), { action: "select_category", category });
    await advanceUntil(() => session.stage === "gif_selection");
    const clipStart = game.roundSync.payload;

    const ids = [...room.state.players.keys()] as string[];
    ids.forEach((id, i) => {
      game.handleInput(getClient(room, id), { action: "select_gif", gifUrl: clipStart.gifs[i].url });
    });
    await advanceUntil(() => session.stage === "recording");
    for (let turn = 0; turn < session.recordingOrder.length; turn++) {
      await advanceUntil(
        () => game.roundSync?.type === "recording_turn" && game.roundSync.payload.playerId === session.recordingOrder[turn],
      );
      game.handleInput(getClient(room, session.recordingOrder[turn]), {
        action: "submit_recording",
        audioBase64: WEBM_CLIP_BASE64,
        durationSecs: 1,
        mimeType: "audio/webm",
      });
    }
    await advanceUntil(() => session.stage === "voting");
    const winnerId = opts.winnerId ?? ids[0];
    const runnerUp = ids.find((id) => id !== winnerId)!;
    for (const id of ids) {
      game.handleInput(getClient(room, id), { action: "vote", targetId: id === winnerId ? runnerUp : winnerId });
    }
    await advanceUntil(() => game.roundSync?.type === "round_result");
    const result = game.roundSync.payload;
    return { roundPromise, session, categoryStart, clipStart, result, picks: [...session.selections.values()].map((s: { gifUrl: string }) => s.gifUrl) };
  }

  async function withoutKlipy<T>(fn: () => Promise<T>): Promise<T> {
    const savedKey = process.env.KLIPY_API_KEY;
    delete process.env.KLIPY_API_KEY;
    try {
      return await fn();
    } finally {
      if (savedKey === undefined) delete process.env.KLIPY_API_KEY;
      else process.env.KLIPY_API_KEY = savedKey;
    }
  }

  it("offers 1–5 rounds and clamps anything else", () => {
    const statics = AudioOverlayGame as unknown as { maxRounds: number; minRounds: number; defaultRoundCount: number };
    expect([statics.minRounds, statics.defaultRoundCount, statics.maxRounds]).toEqual([1, 1, 5]);
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    room.state.gameConfig.roundCount = 9;
    expect(game.totalRounds()).toBe(5);
    room.state.gameConfig.roundCount = 0;
    expect(game.totalRounds()).toBe(1);
    room.state.gameConfig.roundCount = 3;
    expect(game.totalRounds()).toBe(3);
  });

  it("plays three rounds: new chooser and category, fresh clips, scores that add up, final standings", async () => {
    vi.useFakeTimers();
    await withoutKlipy(async () => {
      const room = createRoomStub(["p1", "p2", "p3"]);
      room.state.gameConfig.roundCount = 3;
      addTv(room);
      const game = new AudioOverlayGame(room) as any;
      await game.onLoad();

      const choosers: string[] = [];
      const categories: string[] = [];
      const clips: string[] = [];
      const results: any[] = [];
      for (const round of [1, 2, 3]) {
        const { roundPromise, session, categoryStart, clipStart, result, picks } = await playStockRound(game, room, round, {
          winnerId: round === 2 ? "p2" : "p1",
        });
        expect(categoryStart).toMatchObject({ round, totalRounds: 3, practice: false });
        // Categories from earlier rounds are spent; "Anything Goes" never is.
        const played = categoryStart.categories.filter((c: { played: boolean }) => c.played).map((c: { id: string }) => c.id);
        expect(played).toEqual(categories);
        expect(categoryStart.categories.find((c: { id: string }) => c.id === "any").played).toBe(false);
        expect(clipStart).toMatchObject({ round, totalRounds: 3, recycled: false, taken: [] });
        // Not one clip offered this round was dubbed in an earlier round.
        expect(clipStart.gifs.some((g: { url: string }) => clips.includes(g.url))).toBe(false);
        choosers.push(session.categoryChooserId);
        categories.push(session.chosenCategory);
        clips.push(...picks);
        results.push(result);

        if (round < 3) {
          expect(result.finalRound).toBe(false);
          await vi.advanceTimersByTimeAsync(12_500);
          await roundPromise;
          expect(game.roundSync.type).toBe("round_result"); // no final standings yet
        } else {
          expect(result.finalRound).toBe(true);
          await advanceUntil(() => game.roundSync?.type === "game_final");
          await vi.advanceTimersByTimeAsync(10_500);
          await roundPromise;
        }
        game.scoreRound(round); // BaseGame banks the round after runRound
      }

      // Everyone chose once; three different categories; nine different clips.
      expect(new Set(choosers)).toEqual(new Set(["p1", "p2", "p3"]));
      expect(new Set(categories).size).toBe(3);
      expect(new Set(clips).size).toBe(9);

      // Round points: winner 25 + 2 × 50 + 100, runner-up 25 + 50, third 25.
      expect(results[0].scores).toEqual({ p1: 225, p2: 75, p3: 25 });
      expect(results[0].totals).toEqual({ p1: 225, p2: 75, p3: 25 });
      expect(results[1].totals).toEqual({ p1: 300, p2: 300, p3: 50 });
      expect(results[1].standings.map((r: { playerId: string; rank: number }) => [r.playerId, r.rank])).toEqual([
        ["p2", 1], // tied on 300, but took more this round
        ["p1", 1],
        ["p3", 3],
      ]);
      expect(results[2].totals).toEqual({ p1: 525, p2: 375, p3: 75 });
      expect(results[2].standings[0]).toMatchObject({ playerId: "p1", playerName: "Alex", roundPoints: 225, total: 525, rank: 1 });
      expect(room.state.players.get("p1").score).toBe(525);

      const final = game.roundSync.payload;
      expect(final.totalRounds).toBe(3);
      expect(final.champions).toEqual(["p1"]);
      expect(final.standings.map((r: { playerId: string; total: number; roundsWon: number }) => [r.playerId, r.total, r.roundsWon])).toEqual([
        ["p1", 525, 2],
        ["p2", 375, 1],
        ["p3", 75, 0],
      ]);
      expect(final.history.map((h: { round: number; winnerIds: string[]; votes: number }) => [h.round, h.winnerIds, h.votes])).toEqual([
        [1, ["p1"], 2],
        [2, ["p2"], 2],
        [3, ["p1"], 2],
      ]);
      expect(final.history.map((h: { category: { id: string } }) => h.category.id)).toEqual(categories);
      expect(final.history.every((h: { gifUrl: string }) => clips.includes(h.gifUrl))).toBe(true);
      game.teardown();
    });
  });

  it("a single-round game ends on its results; the practice round neither scores nor counts", async () => {
    vi.useFakeTimers();
    await withoutKlipy(async () => {
      const room = createRoomStub(["p1", "p2"]);
      room.state.gameConfig.roundCount = 1;
      const game = new AudioOverlayGame(room) as any;
      await game.onLoad();

      room.state.isPracticeRound = true;
      const practice = await playStockRound(game, room, 1);
      expect(practice.categoryStart).toMatchObject({ round: 0, practice: true });
      expect(practice.result).toMatchObject({ round: 0, practice: true, finalRound: false });
      expect(practice.result.totals).toEqual({ p1: 0, p2: 0 });
      await vi.advanceTimersByTimeAsync(12_500);
      await practice.roundPromise;
      expect(game.roundHistory).toEqual([]);

      room.state.isPracticeRound = false;
      const scored = await playStockRound(game, room, 1);
      // Practice clips and its category are spent too: every round is fresh.
      expect(scored.clipStart.gifs.some((g: { url: string }) => practice.picks.includes(g.url))).toBe(false);
      expect(scored.categoryStart.categories.find((c: { id: string }) => c.id === practice.session.chosenCategory))
        .toMatchObject({ played: true, playedRound: 0 });
      expect(scored.session.categoryChooserId).not.toBe(practice.session.categoryChooserId);
      expect(scored.result).toMatchObject({ round: 1, totalRounds: 1, finalRound: true });
      await vi.advanceTimersByTimeAsync(12_500);
      await scored.roundPromise;
      // One round: its results are the final word, no separate final screen.
      expect(game.roundSync.type).toBe("round_result");
      game.teardown();
    });
  });

  it("won't take a category played earlier in the game, and auto-picks an unplayed one", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifSearch = vi.fn(async () => ({ ok: false, gifs: [], unavailable: true }));
    game.playedCategories = new Map([["animals", 1], ["dance", 2], ["sports", 3], ["yells", 4], ["vehicles", 5]]);

    void game.runRound(1);
    const session = game.session;
    const chooser = getClient(room, session.categoryChooserId);
    game.handleInput(chooser, { action: "select_category", category: "animals" });
    expect(session.chosenCategory).toBeNull();
    // Nobody picks: the one themed category left is chosen.
    await advanceUntil(() => session.stage === "gif_selection");
    expect(session.chosenCategory).toBe("evil_laughs");
    game.teardown();

    // With every themed category spent, "Anything Goes" is still there.
    const game2 = new AudioOverlayGame(room) as any;
    game2.playedCategories = new Map(["animals", "dance", "sports", "yells", "vehicles", "evil_laughs"].map((id, i) => [id, i]));
    void game2.runRound(1);
    game2.handleInput(getClient(room, game2.session.categoryChooserId), { action: "select_category", category: "any" });
    expect(game2.session.chosenCategory).toBe("any");
    game2.teardown();
  });

  it("gives each clip to one player per round", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({ stage: "gif_selection" });
    game._registerAllowedGifs(game.session, TEST_GIFS);
    const [p1, p2] = [getClient(room, "p1"), getClient(room, "p2")];

    game.handleInput(p1, { action: "select_gif", gifUrl: TEST_GIFS[0].url });
    expect(room.broadcast).toHaveBeenLastCalledWith("gif_selection_update", { submitted: 1, total: 3, taken: [TEST_GIFS[0].url] });
    game.handleInput(p2, { action: "select_gif", gifUrl: TEST_GIFS[0].url });
    expect(sentOf(p2, "gif_selection_rejected")).toEqual([{ reason: "clip_taken" }]);
    // Picking it again yourself is fine (a refresh, a double tap).
    game.handleInput(p1, { action: "select_gif", gifUrl: TEST_GIFS[0].url });
    expect(sentOf(p1, "gif_selection_rejected")).toEqual([]);
    // p1 changes their mind: the clip is free again.
    game.handleInput(p1, { action: "select_gif", gifUrl: TEST_GIFS[1].url });
    game.handleInput(p2, { action: "select_gif", gifUrl: TEST_GIFS[0].url });
    expect(game.session.selections.get("p2").gifUrl).toBe(TEST_GIFS[0].url);
    expect(room.broadcast).toHaveBeenLastCalledWith("gif_selection_update", {
      submitted: 2,
      total: 3,
      taken: [TEST_GIFS[1].url, TEST_GIFS[0].url],
    });

    // Auto-assign skips held clips.
    const auto = game._autoPickClip(game.session, [TEST_GIFS[0].url, TEST_GIFS[1].url], TEST_GIFS.map((g) => g.url));
    expect(auto).toBe(TEST_GIFS[2].url);
  });

  it("never offers a GIF dubbed in an earlier round", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gifServiceConfigured = () => true;
    game.gifSearch = vi.fn(async () => ({ ok: true, gifs: TEST_GIFS }));
    game.usedClips = new Map([[TEST_GIFS[0].url, 1]]);

    void game.runRound(2);
    const session = game.session;
    game.handleInput(getClient(room, session.categoryChooserId), { action: "select_category", category: "dance" });
    await advanceUntil(() => session.stage === "gif_selection");
    expect(game.roundSync.payload.gifs.map((g: { url: string }) => g.url)).toEqual([TEST_GIFS[1].url, TEST_GIFS[2].url]);

    // A search that turns it up again leaves it out, and it can't be picked.
    await vi.advanceTimersByTimeAsync(1_100);
    const p1 = getClient(room, "p1");
    game.handleInput(p1, { action: "search_gifs", query: "party" });
    await vi.advanceTimersByTimeAsync(10);
    expect(sentOf(p1, "gif_search_results").at(-1).gifs.map((g: { url: string }) => g.url)).toEqual([TEST_GIFS[1].url, TEST_GIFS[2].url]);
    game.handleInput(p1, { action: "select_gif", gifUrl: TEST_GIFS[0].url });
    expect(sentOf(p1, "gif_selection_rejected")).toEqual([{ reason: "unknown_gif" }]);
    game.teardown();
  });

  it("tops the stock clips up with the oldest used ones only when fresh ones run out", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    const ids = STOCK_CLIPS.map((clip) => clip.id);
    // 16 of 18 used: the first six in round 1, the rest in round 2.
    game.usedClips = new Map(ids.slice(0, 16).map((id, i) => [id, i < 6 ? 1 : 2]));
    const { gifs, recycled } = game._stockPool("dance", 3);
    const urls = gifs.map((g: { url: string }) => g.url);
    expect(recycled).toBe(true);
    // Both fresh clips first, then three (3 pickers + 2 spare = 5) from round 1.
    expect(urls.slice(0, 2).sort()).toEqual(ids.slice(16).sort());
    expect(urls).toHaveLength(5);
    expect(urls.slice(2).every((url: string) => game.usedClips.get(url) === 1)).toBe(true);

    // Plenty left: fresh clips only.
    game.usedClips = new Map(ids.slice(0, 6).map((id) => [id, 1]));
    const roomy = game._stockPool("dance", 3);
    expect(roomy.recycled).toBe(false);
    expect(roomy.gifs).toHaveLength(12);
  });

  it("rotates the chooser so everyone picks a category before anyone repeats", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    const players = [...room.state.players.values()];
    const rng = () => 0;
    const picked = [1, 2, 3, 4].map(() => game._pickChooser(players, rng).id);
    expect(new Set(picked.slice(0, 3))).toEqual(new Set(["p1", "p2", "p3"]));
    expect(picked[3]).toBe("p1"); // a new lap
  });

  it("keeps a refreshed player's game totals, chooser turn and round wins", () => {
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.gameTotals = new Map([["p1", 225], ["p2", 75]]);
    game.pastChoosers = ["p1"];
    game.roundHistory = [{ round: 1, category: { id: "dance", name: "Dance", icon: "music" }, winnerIds: ["p1"], winnerNames: ["Alex"], gifUrl: null, gifLabel: null, entryNumber: 1, votes: 1 }];
    migratePlayer(room, "p1", "p1b");
    game.onPlayerReconnected("p1", "p1b", getClient(room, "p1b"));
    expect([...game.gameTotals.entries()]).toEqual([["p2", 75], ["p1b", 225]]);
    expect(game.pastChoosers).toEqual(["p1b"]);
    expect(game.roundHistory[0].winnerIds).toEqual(["p1b"]);
  });
});

describe("Audio Overlay perf: no timers or GIF lists left behind", () => {
  it("an early category pick cancels the category fallback timer", async () => {
    vi.useFakeTimers();
    try {
      const room = createRoomStub();
      const game = new AudioOverlayGame(room) as any;
      game.session = createSession({ chosenCategory: null, stage: "category" });
      const wait = game._waitForCategoryOrTimeout(30_000);
      expect(vi.getTimerCount()).toBe(1);
      game.session.categoryResolve();
      game.session.categoryResolve = null;
      await wait;
      expect(vi.getTimerCount()).toBe(0);
      expect(game._extraTimeouts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an early-ending recording turn cancels its fallback timer", async () => {
    vi.useFakeTimers();
    try {
      const room = createRoomStub();
      const game = new AudioOverlayGame(room) as any;
      game.session = createSession({ stage: "recording" });
      const wait = game._waitForRecordingOrTimeout("p1", 60_000);
      expect(vi.getTimerCount()).toBe(1);
      game._resolveRecordingWait("p1", game.session.recordingWait.turnToken);
      await wait;
      expect(vi.getTimerCount()).toBe(0);
      expect(game._extraTimeouts).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a search answered after selection closed does not refill the allowlist", async () => {
    const room = createRoomStub();
    const game = new AudioOverlayGame(room) as any;
    let release!: () => void;
    game.gifSearch = vi.fn(
      () => new Promise((r) => { release = () => r({ ok: true, gifs: [{ url: "https://gifs.example/late.gif", label: "late" }] }); }),
    );
    game.session = createSession({ stage: "gif_selection" });
    const p1 = getClient(room, "p1");
    game.handleInput(p1, { action: "search_gifs", query: "slow" });
    await flushAsyncWork();
    game.session.stage = "recording";
    release();
    await flushAsyncWork();
    expect(sentOf(p1, "gif_search_results")).toEqual([{ gifs: [], query: "slow", error: "search_closed" }]);
    expect(game.session.allowedGifs.size).toBe(0);
    expect(game.session.gifSearchCache.size).toBe(0);
  });
});

// ── RES-02: a finished dub survives its author dropping out ──────────────────

/** Play a stock-free round to the vote: every player picks and records. */
async function playToVoting(ids: string[]) {
  vi.useFakeTimers();
  const room = createRoomStub(ids);
  const tv = addTv(room);
  const credited: Record<string, number> = {};
  room.creditPoints = (id: string, points: number) => {
    credited[id] = (credited[id] ?? 0) + points;
    return true;
  };
  const game = new AudioOverlayGame(room) as any;
  game.gifSearch = vi.fn(async () => ({ ok: true, gifs: TEST_GIFS }));
  const roundPromise = game.runRound(1);
  const session = game.session;
  game.handleInput(getClient(room, session.categoryChooserId), { action: "select_category", category: "animals" });
  await advanceUntil(() => session.stage === "gif_selection");
  ids.forEach((id, index) => {
    game.handleInput(getClient(room, id), { action: "select_gif", gifUrl: TEST_GIFS[index].url });
  });
  await advanceUntil(() => session.stage === "recording");
  for (let turn = 0; turn < ids.length; turn++) {
    await advanceUntil(
      () => game.roundSync?.type === "recording_turn" && game.roundSync.payload.playerId === session.recordingOrder[turn],
    );
    game.handleInput(getClient(room, session.recordingOrder[turn]), {
      action: "submit_recording",
      audioBase64: MP4_CLIP_BASE64,
      durationSecs: 1,
      mimeType: "audio/mp4",
    });
  }
  await advanceUntil(() => session.stage === "voting");
  return { room, tv, game, session, credited, roundPromise };
}

/** GammaRoom's drop: the game hears about it, then the slot goes. */
function dropPlayer(room: ReturnType<typeof createRoomStub>, game: any, id: string) {
  game.onPlayerDropped(id);
  room.state.players.delete(id);
  room.clients = room.clients.filter((c: { sessionId: string }) => c.sessionId !== id);
}

describe("RES-02: a dropped player's finished dub stays in the round", () => {
  it("is voted on and scored; their own vote stands; the vote ends once everyone left has voted", async () => {
    const { room, game, session, credited, roundPromise } = await playToVoting(["p1", "p2", "p3"]);

    game.handleInput(getClient(room, "p1"), { action: "vote", targetId: "p2" });
    game.handleInput(getClient(room, "p2"), { action: "vote", targetId: "p1" });
    room.broadcast.mockClear();
    // p1 locks the phone during the vote; the grace runs out.
    dropPlayer(room, game, "p1");

    expect(session.assignments.get("p1")?.hasAudio).toBe(true);
    expect(session.votes.get("p2")).toBe("p1");
    expect(session.votes.get("p1")).toBe("p2");
    expect([...session.votingEligibleVoterIds].sort()).toEqual(["p2", "p3"]);
    expect(room.broadcast).toHaveBeenCalledWith("vote_count_update", { votesIn: 1, totalVoters: 2 });

    // Votes for the dropped player's dub are still accepted.
    game.handleInput(getClient(room, "p3"), { action: "vote", targetId: "p1" });
    expect(sentOf(getClient(room, "p3"), "vote_confirmed")).toHaveLength(1);
    // Everyone still here has voted: results within one poll, not the full timer.
    await vi.advanceTimersByTimeAsync(400);
    expect(game.roundSync?.type).toBe("round_result");
    const results = game.roundSync.payload;
    expect(results.winner).toBe("p1");
    expect(results.entries.find((e: { playerId: string }) => e.playerId === "p1")).toMatchObject({
      playerName: "Alex",
      voteCount: 2,
    });
    expect(results.scores).toEqual({ p1: 25 + 2 * 50 + 100, p2: 25 + 50, p3: 25 });

    await vi.advanceTimersByTimeAsync(13_000);
    await roundPromise;
    game.scoreRound(1);
    expect(credited).toEqual({ p1: 225, p2: 75, p3: 25 });
  });

  it("drops an assignment that was never recorded, keeps one that was", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "recording",
      selections: new Map([["p1", createSelection("p1", "Alex")], ["p2", createSelection("p2", "Blair")]]),
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex", { audioBase64: WEBM_CLIP_BASE64, hasAudio: true })],
        ["p2", createAssignment("p2", "Blair")],
      ]),
      recordingOrder: ["p1", "p2", "p3"],
    });

    game.onPlayerDropped("p1");
    game.onPlayerDropped("p2");
    expect(game.session.assignments.has("p1")).toBe(true);
    expect(game.session.assignments.has("p2")).toBe(false);
    expect(game.session.selections.size).toBe(0);
  });

  it("a returning author finds their dub, votes and game total under their new id", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.gameTotals.set("p1", 100);
    game.session = createSession({
      stage: "voting",
      assignments: new Map([
        ["p1", createAssignment("p1", "Alex", { audioBase64: WEBM_CLIP_BASE64, hasAudio: true, entryNumber: 1 })],
        ["p2", createAssignment("p2", "Blair", { audioBase64: WEBM_CLIP_BASE64, hasAudio: true, entryNumber: 2 })],
      ]),
      votes: new Map([["p2", "p1"]]),
      votingEligibleVoterIds: new Set(["p1", "p2", "p3"]),
    });

    dropPlayer(room, game, "p1");
    room.state.players.set("p1b", { ...createPlayer("p1b", "Alex"), sittingOut: true });
    game.onPlayerReturned("p1", "p1b");

    expect(game.session.assignments.get("p1b")).toMatchObject({ playerId: "p1b", hasAudio: true });
    expect(game.session.votes.get("p2")).toBe("p1b");
    expect(game.gameTotals.get("p1b")).toBe(100);
    // Sitting out: not back on the voter roster.
    expect(game.session.votingEligibleVoterIds.has("p1b")).toBe(false);
    // A ballot still naming the old id reaches the new one.
    game.handleInput(getClient(room, "p3"), { action: "vote", targetId: "p1" });
    expect(game.session.votes.get("p3")).toBe("p1b");
  });
});

describe("A TV that rejoins mid-round gets the dub audio it missed", () => {
  function playbackSession(game: any, entries: Record<string, unknown>[]) {
    game.session = createSession({
      stage: "playback",
      assignments: new Map(entries.map((e) => [e.playerId as string, e])),
      entryCount: entries.length,
    });
  }

  it("during the vote: every dub, in entry order, before the phase snapshot", () => {
    const room = createRoomStub(["p1", "p2", "p3"]);
    const tv = addTv(room);
    const game = new AudioOverlayGame(room) as any;
    playbackSession(game, [
      createAssignment("p1", "Alex", { audioBase64: "QUFB", hasAudio: true, entryNumber: 2, audioMimeType: "audio/mp4" }),
      createAssignment("p2", "Blair", { audioBase64: "QkJC", hasAudio: true, entryNumber: 1, audioMimeType: "audio/webm" }),
      createAssignment("p3", "Casey"), // never recorded: nothing to send
    ]);
    game.session.stage = "voting";
    game._setRoundSync("voting_start", { entries: [], durationMs: 30_000, serverTimestamp: 0 });

    game.sendRoundStateSync(tv);
    expect(sentOf(tv, "dub_audio")).toEqual([
      { entryNumber: 1, audioBase64: "QkJC", audioMimeType: "audio/webm" },
      { entryNumber: 2, audioBase64: "QUFB", audioMimeType: "audio/mp4" },
    ]);
    const types = tv.send.mock.calls.map((call: any[]) => call[0]);
    expect(types.indexOf("voting_start")).toBeGreaterThan(types.lastIndexOf("dub_audio"));

    // Phones never get audio.
    const phone = getClient(room, "p1");
    game.sendRoundStateSync(phone);
    expect(sentOf(phone, "dub_audio")).toHaveLength(0);
  });

  it("during playback: the dubs already played, and the current one once its intro is over", () => {
    vi.useFakeTimers();
    vi.setSystemTime(200_000);
    const room = createRoomStub(["p1", "p2"]);
    const tv = addTv(room);
    const game = new AudioOverlayGame(room) as any;
    const first = createAssignment("p1", "Alex", { audioBase64: "QUFB", hasAudio: true, entryNumber: 1, audioDurationSecs: 2 });
    const second = createAssignment("p2", "Blair", { audioBase64: "QkJC", hasAudio: true, entryNumber: 2, audioDurationSecs: 2 });
    playbackSession(game, [first, second]);
    const { viewScreen, player } = game._buildPlaybackEntryPayloads(second, 2_000);
    game._setRoundSync("playback_entry", player, viewScreen);

    vi.setSystemTime(201_000); // intro running: #2's audio rides on the snapshot
    game.sendRoundStateSync(tv);
    expect(sentOf(tv, "dub_audio").map((a: { entryNumber: number }) => a.entryNumber)).toEqual([1]);
    expect(sentOf(tv, "playback_entry")[0].audioBase64).toBe("QkJC");

    tv.send.mockClear();
    vi.setSystemTime(200_000 + viewScreen.introDurationMs + 500); // past the intro
    game.sendRoundStateSync(tv);
    expect(sentOf(tv, "dub_audio").map((a: { entryNumber: number }) => a.entryNumber)).toEqual([1, 2]);
    expect(sentOf(tv, "playback_entry")[0]).not.toHaveProperty("audioBase64");
  });

  it("sends the backlog once: an earlier push of two carries only the dub on screen", () => {
    vi.useFakeTimers();
    vi.setSystemTime(300_000);
    const room = createRoomStub(["p1", "p2", "p3"]);
    const tv = addTv(room);
    const game = new AudioOverlayGame(room) as any;
    const entries = [
      createAssignment("p1", "Alex", { audioBase64: "QUFB", hasAudio: true, entryNumber: 1, audioDurationSecs: 2 }),
      createAssignment("p2", "Blair", { audioBase64: "QkJC", hasAudio: true, entryNumber: 2, audioDurationSecs: 2 }),
      createAssignment("p3", "Casey", { audioBase64: "Q0ND", hasAudio: true, entryNumber: 3, audioDurationSecs: 2 }),
    ];
    playbackSession(game, entries);
    const { viewScreen, player } = game._buildPlaybackEntryPayloads(entries[2], 2_000);
    game._setRoundSync("playback_entry", player, viewScreen);
    vi.setSystemTime(300_000 + viewScreen.introDurationMs + 500); // #3 is playing

    game.sendRoundStateSync(tv, { moreToCome: true });
    expect(sentOf(tv, "dub_audio").map((a: { entryNumber: number }) => a.entryNumber)).toEqual([3]);
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(sentOf(tv, "dub_audio").map((a: { entryNumber: number }) => a.entryNumber)).toEqual([1, 2, 3]);

    // In the vote nothing is on screen: the earlier push sends no audio.
    tv.send.mockClear();
    game.session.stage = "voting";
    game._setRoundSync("voting_start", { entries: [], durationMs: 30_000, serverTimestamp: 0 });
    game.sendRoundStateSync(tv, { moreToCome: true });
    expect(sentOf(tv, "dub_audio")).toHaveLength(0);
    expect(sentOf(tv, "voting_start")).toHaveLength(1);
  });

  it("sends the clip proxy path for offloaded dubs, and nothing once the audio is released", () => {
    const room = createRoomStub(["p1", "p2"]);
    const tv = addTv(room);
    const game = new AudioOverlayGame(room) as any;
    playbackSession(game, [
      createAssignment("p1", "Alex", { audioClipId: "clip-1", hasAudio: true, entryNumber: 1, audioMimeType: "audio/mp4" }),
      createAssignment("p2", "Blair", { audioBase64: "", hasAudio: true, entryNumber: 2 }), // released
    ]);
    game._setRoundSync("round_result", { winner: "p1", scores: {}, entries: [] });

    game.sendRoundStateSync(tv);
    expect(sentOf(tv, "dub_audio")).toEqual([
      { entryNumber: 1, audioClipPath: "/api/audio-overlay/clips/clip-1", audioMimeType: "audio/mp4" },
    ]);

    tv.send.mockClear();
    game._setRoundSync("recording_turn", { playerId: "p2", durationMs: 1000, serverTimestamp: 0 });
    game.sendRoundStateSync(tv);
    expect(sentOf(tv, "dub_audio")).toHaveLength(0);
  });
});

describe("Voting waits like the other games (15 s tolerance)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ends once the only voters left have been quiet for 15 s", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "voting",
      votingEligibleVoterIds: new Set(["p1", "p2", "p3"]),
      votes: new Map([["p1", "p2"], ["p2", "p1"]]),
    });
    const quiet = room.state.players.get("p3");
    quiet.isConnected = false;
    quiet.disconnectedAt = Date.now() - 16_000;
    let done = false;
    void game._waitForAllVotesOrTimeout(30_000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(400);
    expect(done).toBe(true);
  });

  it("keeps waiting for a voter who dropped a moment ago", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "voting",
      votingEligibleVoterIds: new Set(["p1", "p2", "p3"]),
      votes: new Map([["p1", "p2"], ["p2", "p1"]]),
    });
    const blip = room.state.players.get("p3");
    blip.isConnected = false;
    blip.disconnectedAt = Date.now();
    let done = false;
    void game._waitForAllVotesOrTimeout(30_000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(400);
    expect(done).toBe(false);
    game.teardown();
  });

  it("lets the timer run when nobody is connected", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    const game = new AudioOverlayGame(room) as any;
    game.session = createSession({
      stage: "voting",
      votingEligibleVoterIds: new Set(["p1", "p2"]),
      votes: new Map(),
    });
    for (const p of room.state.players.values()) {
      p.isConnected = false;
      p.disconnectedAt = Date.now() - 20_000;
    }
    let done = false;
    void game._waitForAllVotesOrTimeout(30_000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(done).toBe(false);
    game.teardown();
  });
});
