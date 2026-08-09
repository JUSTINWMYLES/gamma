/**
 * server/tests/sound-replication.test.ts
 *
 * Coverage for registry-06-sound-replication (Q2) — previously the only
 * registered game with zero server tests.
 *
 * Covers:
 *   - plugin metadata (round limits, instructions, TV requirements)
 *   - input gating: only the current-turn player may submit/retry,
 *     duplicate submits rejected, oversize audio rejected, retry cap
 *   - scoring: empty attempts score 0 with participation bonus only,
 *     real submissions get similarity points, best match gets the bonus
 *   - scoreRound applies pending scores to player state
 *   - full runRound with fake timers: turn order broadcast, per-turn
 *     recording flow, timeout auto-submit, reveal + leaderboard order
 *   - round skipped when no microphone-ready players
 *   - onPlayerReconnected migrates turn order, attempts, pending scores
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import SoundReplicationGame from "../src/games/registry-06-sound-replication";

// ── Stubs (same shape as tap-speed.test.ts) ─────────────────────────────────

function createPlayer(id: string, name: string, micPermission = "granted") {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    currentMatchOpponentId: "",
    micPermission,
    motionPermission: "granted",
  };
}

function createRoomStub(
  playerSpecs: Array<[string, string, string?]> = [
    ["p1", "Alice"],
    ["p2", "Bob"],
  ],
) {
  const players = new Map(
    playerSpecs.map(([id, name, mic]) => [id, createPlayer(id, name, mic ?? "granted")]),
  );

  return {
    roomId: "room-1",
    state: {
      phase: "in_round",
      selectedGame: "registry-06-sound-replication",
      hostSessionId: playerSpecs[0]?.[0] ?? "",
      roomCode: "ABCD",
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
    clients: playerSpecs.map(([id]) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

function getClient(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  return room.clients.find((client: { sessionId: string }) => client.sessionId === sessionId);
}

/** Base64 of pseudo-audio bytes (falls back to chunk-based energy extraction). */
function fakeAudioBase64(size = 2_000): string {
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 37 + 11) % 256;
  return bytes.toString("base64");
}

function broadcastCalls(room: ReturnType<typeof createRoomStub>, type: string) {
  return room.broadcast.mock.calls.filter((call: unknown[]) => call[0] === type);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Metadata ─────────────────────────────────────────────────────────────────

describe("SoundReplicationGame metadata", () => {
  it("requiresTV is false", () => {
    expect(SoundReplicationGame.requiresTV).toBe(false);
  });

  it("supportsBracket is false", () => {
    expect(SoundReplicationGame.supportsBracket).toBe(false);
  });

  it("round count bounds are 1..5 with default 2", () => {
    expect(SoundReplicationGame.defaultRoundCount).toBe(2);
    expect(SoundReplicationGame.minRounds).toBe(1);
    expect(SoundReplicationGame.maxRounds).toBe(5);
  });

  it("has broadcast instructions phase", () => {
    expect(SoundReplicationGame.hasInstructionsPhase).toBe(true);
    expect(SoundReplicationGame.instructionsDelivery).toBe("broadcast");
  });
});

// ── Input gating ────────────────────────────────────────────────────────────

describe("handleInput gating", () => {
  function gameAtTurn(playerIds: string[] = ["p1", "p2"], turnIndex = 0) {
    const room = createRoomStub(playerIds.map((id, i) => [id, `Player${i}`] as [string, string]));
    const game = new SoundReplicationGame(room) as any;
    game.turnOrder = [...playerIds];
    game.currentTurnIndex = turnIndex;
    game.currentRetries = 0;
    game.currentSubmitted = false;
    return { room, game };
  }

  it("ignores submissions from players whose turn it is not", () => {
    const { room, game } = gameAtTurn();
    const bystander = getClient(room, "p2");

    game.handleInput(bystander, { action: "submit_recording", audioBase64: "AAAA", durationSecs: 1 });

    expect(game.attempts.has("p2")).toBe(false);
    expect(bystander.send).not.toHaveBeenCalledWith("sound_submit_confirmed", expect.anything());
  });

  it("accepts submission from the current-turn player and confirms it", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    game.handleInput(current, { action: "submit_recording", audioBase64: "AAAA", durationSecs: 1.2 });

    expect(game.attempts.has("p1")).toBe(true);
    expect(game.attempts.get("p1").durationSecs).toBe(1.2);
    expect(current.send).toHaveBeenCalledWith("sound_submit_confirmed", {});
    expect(room.broadcast).toHaveBeenCalledWith("sound_player_submitted", {
      playerId: "p1",
      playerName: "Player0",
    });
  });

  it("ignores a duplicate submission after the first is accepted", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    game.handleInput(current, { action: "submit_recording", audioBase64: "AAAA", durationSecs: 1 });
    const firstSubmittedAt = game.attempts.get("p1").submittedAt;
    game.handleInput(current, { action: "submit_recording", audioBase64: "BBBB", durationSecs: 2 });

    expect(game.attempts.get("p1").audioBase64).toBe("AAAA");
    expect(game.attempts.get("p1").submittedAt).toBe(firstSubmittedAt);
  });

  it("rejects audio over the size cap with sound_submit_rejected", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");
    const tooLarge = "A".repeat(500_001);

    game.handleInput(current, { action: "submit_recording", audioBase64: tooLarge, durationSecs: 1 });

    expect(game.attempts.has("p1")).toBe(false);
    expect(current.send).toHaveBeenCalledWith("sound_submit_rejected", { reason: "Audio too large" });
  });

  it("allows exactly one retry (MAX_RETRIES) and ignores further retries", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    game.handleInput(current, { action: "retry_recording" });
    expect(game.currentRetries).toBe(1);
    expect(current.send).toHaveBeenCalledWith("sound_record_start", expect.objectContaining({ retriesUsed: 1 }));

    game.handleInput(current, { action: "retry_recording" });
    expect(game.currentRetries).toBe(1);
  });

  it("ignores retry after the player has submitted", () => {
    const { room, game } = gameAtTurn();
    const current = getClient(room, "p1");

    game.handleInput(current, { action: "submit_recording", audioBase64: "AAAA", durationSecs: 1 });
    game.handleInput(current, { action: "retry_recording" });

    expect(game.currentRetries).toBe(0);
  });

  it("ignores malformed input without throwing", () => {
    const { room, game } = gameAtTurn();
    expect(() => game.handleInput(getClient(room, "p1"), null)).not.toThrow();
    expect(() => game.handleInput(getClient(room, "p1"), {})).not.toThrow();
    expect(() => game.handleInput(getClient(room, "p1"), { action: "nonsense" })).not.toThrow();
  });
});

// ── Scoring ─────────────────────────────────────────────────────────────────

describe("_computeScores", () => {
  function gameWithAttempts(attempts: Array<Partial<{ playerId: string; audioBase64: string; durationSecs: number }>>) {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    for (const [index, a] of attempts.entries()) {
      const playerId = a.playerId ?? `p${index + 1}`;
      game.attempts.set(playerId, {
        playerId,
        playerName: playerId,
        audioBase64: a.audioBase64 ?? "",
        durationSecs: a.durationSecs ?? 0,
        similarityScore: 0,
        energyProfile: [],
        alignmentOffset: 0,
        retries: 0,
        submittedAt: Date.now(),
      });
    }
    return { room, game };
  }

  it("empty submissions score 0 and earn only the participation bonus", () => {
    const { game } = gameWithAttempts([{ playerId: "p1" }]);
    game._computeScores();

    expect(game.attempts.get("p1").similarityScore).toBe(0);
    expect(game.pendingScores.get("p1")).toBe(50); // PARTICIPATION_BONUS only, no best-match bonus
  });

  it("a real submission earns participation + similarity points and the best-match bonus", () => {
    const { game } = gameWithAttempts([
      { playerId: "p1", audioBase64: fakeAudioBase64(), durationSecs: 1.5 },
      { playerId: "p2" },
    ]);
    game._computeScores();

    const similarity = game.attempts.get("p1").similarityScore;
    expect(similarity).toBeGreaterThanOrEqual(0);
    expect(similarity).toBeLessThanOrEqual(100);
    expect(game.pendingScores.get("p1")).toBe(50 + similarity * 10 + 200);
    // p2 (empty) still gets participation but never the best-match bonus.
    expect(game.pendingScores.get("p2")).toBe(50);
  });

  it("similarity scores stay clamped to 0–100 for arbitrary audio", () => {
    const { game } = gameWithAttempts([
      { playerId: "p1", audioBase64: fakeAudioBase64(50_000), durationSecs: 30 },
      { playerId: "p2", audioBase64: Buffer.alloc(10).toString("base64"), durationSecs: 0.01 },
    ]);
    game._computeScores();

    for (const attempt of game.attempts.values()) {
      expect(attempt.similarityScore).toBeGreaterThanOrEqual(0);
      expect(attempt.similarityScore).toBeLessThanOrEqual(100);
    }
  });
});

// ── MP4 container parsing (§8.2) ─────────────────────────────────────────────

/** Build a minimal MP4: ftyp box + moov→trak→mdia→minf→stbl→stsz. */
function buildBox(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "latin1");
  return Buffer.concat([header, body]);
}

function buildFakeMP4(sampleSizes: number[]): Buffer {
  const stszBody = Buffer.alloc(12 + sampleSizes.length * 4);
  stszBody.writeUInt32BE(0, 0); // version/flags
  stszBody.writeUInt32BE(0, 4); // sample_size = 0 → per-sample table
  stszBody.writeUInt32BE(sampleSizes.length, 8); // sample_count
  sampleSizes.forEach((s, i) => stszBody.writeUInt32BE(s, 12 + i * 4));
  const stsz = buildBox("stsz", stszBody);
  const stbl = buildBox("stbl", stsz);
  const minf = buildBox("minf", stbl);
  const mdia = buildBox("mdia", minf);
  const trak = buildBox("trak", mdia);
  const moov = buildBox("moov", trak);
  const ftyp = buildBox("ftyp", Buffer.from("M4A     ", "latin1"));
  return Buffer.concat([ftyp, moov]);
}

describe("mp4 container parsing (§8.2)", () => {
  it("extracts sample sizes from an mp4 recording by magic bytes", () => {
    const game = new SoundReplicationGame(createRoomStub()) as any;
    const sizes = game._extractFrameSizes(buildFakeMP4([100, 200, 300, 400, 500, 600]));
    expect(sizes).toEqual([100, 200, 300, 400, 500, 600]);
  });

  it("detects mp4 by mimeType even without ftyp magic", () => {
    const game = new SoundReplicationGame(createRoomStub()) as any;
    const sizes = game._extractFrameSizes(buildFakeMP4([100, 200, 300, 400, 500, 600]), "audio/mp4");
    expect(sizes).toEqual([100, 200, 300, 400, 500, 600]);
  });

  it("falls back to chunk-based energy for unknown containers", () => {
    const game = new SoundReplicationGame(createRoomStub()) as any;
    const bytes = Buffer.alloc(2_000);
    for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) % 256;
    const sizes = game._extractFrameSizes(bytes, undefined);
    expect(sizes.length).toBeGreaterThanOrEqual(5);
  });

  it("scores an mp4 submission end-to-end", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.attempts.set("p1", {
      playerId: "p1",
      playerName: "p1",
      audioBase64: buildFakeMP4([100, 200, 300, 400, 500, 600]).toString("base64"),
      mimeType: "audio/mp4",
      durationSecs: 1.5,
      similarityScore: 0,
      energyProfile: [],
      alignmentOffset: 0,
      retries: 0,
      submittedAt: Date.now(),
    });
    game.attempts.set("p2", {
      playerId: "p2",
      playerName: "p2",
      audioBase64: "",
      durationSecs: 0,
      similarityScore: 0,
      energyProfile: [],
      alignmentOffset: 0,
      retries: 0,
      submittedAt: Date.now(),
    });
    game._computeScores();

    const attempt = game.attempts.get("p1");
    expect(attempt.energyProfile.length).toBe(20);
    expect(attempt.similarityScore).toBeGreaterThanOrEqual(0);
    expect(attempt.similarityScore).toBeLessThanOrEqual(100);
    expect(game.pendingScores.get("p1")).toBeGreaterThan(50);
  });
});

describe("scoreRound", () => {
  it("applies pending scores to player state and clears the map", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.pendingScores.set("p1", 500);
    game.pendingScores.set("p2", 50);
    game.pendingScores.set("ghost", 999); // no matching player — skipped

    game.scoreRound(1);

    expect(room.state.players.get("p1").score).toBe(500);
    expect(room.state.players.get("p2").score).toBe(50);
    expect(game.pendingScores.size).toBe(0);
  });
});

// ── Full round flow (fake timers) ───────────────────────────────────────────

describe("runRound", () => {
  it("skips the round when no players have mic permission", async () => {
    const room = createRoomStub([
      ["p1", "Alice", "denied"],
      ["p2", "Bob", "prompt"],
    ]);
    const game = new SoundReplicationGame(room) as any;

    await game.runRound(1);

    expect(room.broadcast).toHaveBeenCalledWith("round_skipped", {
      reason: "No microphone-ready players",
    });
    expect(broadcastCalls(room, "sound_target_play")).toHaveLength(0);
  });

  it("auto-submits empty attempts on timeout and still reveals results", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;

    const roundPromise = game.runRound(1);
    // Nobody submits — each turn runs to the recording+review timeout.
    await vi.advanceTimersByTimeAsync(120_000);
    await roundPromise;

    // Turn order broadcast contains every mic-ready player exactly once.
    const targetPlay = broadcastCalls(room, "sound_target_play");
    expect(targetPlay).toHaveLength(1);
    const turnOrder = targetPlay[0][1].turnOrder.map((t: { id: string }) => t.id);
    expect(turnOrder.sort()).toEqual(["p1", "p2"]);

    // Both players got a turn; both timed out into empty attempts.
    expect(broadcastCalls(room, "sound_turn_start")).toHaveLength(2);
    expect(broadcastCalls(room, "sound_turn_complete")).toHaveLength(2);

    // Scoring + reveal happened for both players (worst-first).
    expect(broadcastCalls(room, "sound_scoring")).toHaveLength(1);
    const reveals = broadcastCalls(room, "sound_result_reveal");
    expect(reveals).toHaveLength(2);
    for (const [, payload] of reveals) {
      expect(payload.similarityScore).toBe(0);
      expect(payload.hasAudio).toBe(false);
    }

    const leaderboard = broadcastCalls(room, "sound_round_leaderboard");
    expect(leaderboard).toHaveLength(1);
    expect(leaderboard[0][1].results).toHaveLength(2);

    game.teardown();
  });

  it("accepts mid-round submissions and reveals best-last", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;

    const roundPromise = game.runRound(1);

    // Step the clock; whenever a player receives sound_record_start and has
    // not yet submitted, submit on their behalf.
    for (let elapsed = 0; elapsed < 120_000 && game.attempts.size < 2; elapsed += 250) {
      await vi.advanceTimersByTimeAsync(250);
      const currentPlayerId = game.turnOrder[game.currentTurnIndex];
      const client = currentPlayerId ? getClient(room, currentPlayerId) : null;
      if (!client || game.currentSubmitted || game.attempts.has(currentPlayerId)) continue;
      const recordStarted = client.send.mock.calls.some(
        (call: unknown[]) => call[0] === "sound_record_start",
      );
      if (recordStarted) {
        game.handleInput(client, {
          action: "submit_recording",
          audioBase64: fakeAudioBase64(),
          durationSecs: 1.5,
        });
      }
    }
    await vi.advanceTimersByTimeAsync(120_000);
    await roundPromise;

    expect(game.attempts.size).toBe(2);
    for (const attempt of game.attempts.values()) {
      expect(attempt.audioBase64.length).toBeGreaterThan(0);
    }

    const reveals = broadcastCalls(room, "sound_result_reveal");
    expect(reveals).toHaveLength(2);
    // Worst revealed first, best last (isLast flag on the final reveal).
    expect(reveals[0][1].isLast).toBe(false);
    expect(reveals[1][1].isLast).toBe(true);
    expect(reveals[1][1].similarityScore).toBeGreaterThanOrEqual(reveals[0][1].similarityScore);
    expect(reveals[1][1].rank).toBe(1);

    game.teardown();
  });

  it("produces a deterministic turn order for the same room code and round", async () => {
    vi.useFakeTimers();
    const orders: string[][] = [];
    for (let run = 0; run < 2; run++) {
      const room = createRoomStub([
        ["p1", "Alice"],
        ["p2", "Bob"],
        ["p3", "Cleo"],
        ["p4", "Drew"],
      ]);
      const game = new SoundReplicationGame(room) as any;
      const roundPromise = game.runRound(1);
      await vi.advanceTimersByTimeAsync(300_000);
      await roundPromise;
      const targetPlay = broadcastCalls(room, "sound_target_play");
      orders.push(targetPlay[0][1].turnOrder.map((t: { id: string }) => t.id));
      game.teardown();
    }
    expect(orders[0]).toEqual(orders[1]);
    expect([...orders[0]].sort()).toEqual(["p1", "p2", "p3", "p4"]);
  });
});

// ── Reconnect migration ─────────────────────────────────────────────────────

describe("onPlayerReconnected", () => {
  it("migrates turn order, in-flight attempt, and pending score to the new session id", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.turnOrder = ["p1", "p2"];
    game.attempts.set("p1", {
      playerId: "p1",
      playerName: "Alice",
      audioBase64: "AAAA",
      durationSecs: 1,
      similarityScore: 42,
      energyProfile: [],
      alignmentOffset: 0,
      retries: 0,
      submittedAt: Date.now(),
    });
    game.pendingScores.set("p1", 470);

    game.onPlayerReconnected("p1", "p1-new");

    expect(game.turnOrder).toEqual(["p1-new", "p2"]);
    expect(game.attempts.has("p1")).toBe(false);
    expect(game.attempts.get("p1-new").playerId).toBe("p1-new");
    expect(game.pendingScores.has("p1")).toBe(false);
    expect(game.pendingScores.get("p1-new")).toBe(470);
  });

  it("merges pending scores when the new id already has some", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.turnOrder = [];
    game.pendingScores.set("p1", 100);
    game.pendingScores.set("p1-new", 50);

    game.onPlayerReconnected("p1", "p1-new");

    expect(game.pendingScores.get("p1-new")).toBe(150);
  });
});

// ── Teardown ────────────────────────────────────────────────────────────────

describe("teardown", () => {
  it("clears attempts and pending scores", () => {
    const room = createRoomStub();
    const game = new SoundReplicationGame(room) as any;
    game.attempts.set("p1", { playerId: "p1" });
    game.pendingScores.set("p1", 100);

    game.teardown();

    expect(game.attempts.size).toBe(0);
    expect(game.pendingScores.size).toBe(0);
    expect(game.isCancelled()).toBe(true);
  });
});
