import { afterEach, describe, expect, it, vi } from "vitest";
import TapSpeedGame from "../src/games/registry-03-tap-speed";
import { buildBracket, buildFixedBracket } from "../src/utils/bracket";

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
  const names = ["Alex", "Blair", "Casey", "Drew"];
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, names[index] ?? id)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: "registry-03-tap-speed",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
        matchMode: "1v1_bracket",
      },
      players,
      bracket: buildBracket(playerIds, 7),
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

function getClient(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  return room.clients.find((client: { sessionId: string }) => client.sessionId === sessionId);
}

function createMatch(overrides: Record<string, unknown> = {}) {
  return {
    matchId: "heat-1",
    player1Id: "p1",
    player2Id: "p2",
    player1Taps: 0,
    player2Taps: 0,
    player1LastTapAt: 0,
    player2LastTapAt: 0,
    durationMs: 8_000,
    startedAt: Date.now() - 1_000,
    ended: false,
    player1DisconnectedAt: 0,
    player2DisconnectedAt: 0,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TapSpeedGame websocket cadence", () => {
  it("coalesces live tap-count broadcasts while keeping private confirmations immediate", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new TapSpeedGame(room) as any;
    const player1 = getClient(room, "p1");
    const player2 = getClient(room, "p2");

    game.currentMatch = createMatch();

    game.handleInput(player1, { action: "tap" });
    vi.advanceTimersByTime(60);
    game.handleInput(player2, { action: "tap" });
    vi.advanceTimersByTime(60);
    game.handleInput(player1, { action: "tap" });

    expect(player1.send).toHaveBeenNthCalledWith(1, "tap_confirmed", { tapCount: 1 });
    expect(player1.send).toHaveBeenNthCalledWith(2, "tap_confirmed", { tapCount: 2 });
    expect(player2.send).toHaveBeenNthCalledWith(1, "tap_confirmed", { tapCount: 1 });
    expect(room.broadcast).not.toHaveBeenCalledWith("tap_counts", expect.anything());

    game._flushLiveCountBroadcast();

    expect(room.broadcast).toHaveBeenCalledTimes(1);
    expect(room.broadcast).toHaveBeenCalledWith("tap_counts", {
      matchId: "heat-1",
      player1Id: "p1",
      player1Taps: 2,
      player2Id: "p2",
      player2Taps: 1,
    });

    game._flushLiveCountBroadcast();
    expect(room.broadcast).toHaveBeenCalledTimes(1);
  });

  it("still ends disconnected matches without broadcasting timer ticks", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:02:00.000Z"));

    const room = createRoomStub();
    const game = new TapSpeedGame(room) as any;

    room.state.players.get("p1").isConnected = false;
    game.currentMatch = createMatch({
      player1DisconnectedAt: Date.now() - 61_000,
      durationMs: 20_000,
      startedAt: Date.now(),
    });

    game._matchTimerTick();

    expect(room.broadcast.mock.calls.map(([type]: [string]) => type)).not.toContain("tap_timer");
    expect(room.broadcast).toHaveBeenCalledWith("tap_match_end", {
      matchId: "heat-1",
      player1Id: "p1",
      player1Taps: 0,
      player2Id: "p2",
      player2Taps: 0,
    });
    expect(game.currentMatch.ended).toBe(true);
  });

  it("re-sends active match state when a reconnected phone asks for it (G03-1)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:03:00.000Z"));

    const room = createRoomStub(["old-p1", "p2"]);
    const migratedPlayer = room.state.players.get("old-p1");
    room.state.players.delete("old-p1");
    migratedPlayer.id = "new-p1";
    room.state.players.set("new-p1", migratedPlayer);
    room.state.currentRound = 2;
    room.clients = [
      { sessionId: "new-p1", send: vi.fn() },
      { sessionId: "p2", send: vi.fn() },
    ];

    const game = new TapSpeedGame(room) as any;
    game.currentMatch = createMatch({
      player1Id: "old-p1",
      player1Taps: 4,
      player2Taps: 3,
      durationMs: 9_000,
      startedAt: Date.now() - 1_500,
    });
    game.currentHeat = { heatId: "heat-1", matchId: "heat-1", bracketRound: 2, multi: false, advancerCount: 1 };
    game.syncPhase = "tapping";

    game.onPlayerReconnected("old-p1", "new-p1", { sessionId: "new-p1" });

    const reconnectedClient = getClient(room, "new-p1");
    expect(game.currentMatch.player1Id).toBe("new-p1");
    // Nothing is pushed from onJoin any more: the new client has no handlers yet.
    expect(reconnectedClient.send).not.toHaveBeenCalled();

    game.sendRoundStateSync(reconnectedClient);
    expect(reconnectedClient.send.mock.calls.map(([type]: [string]) => type)).toEqual([
      "tap_match_start",
      "tap_go",
      "tap_confirmed",
      "tap_match_timer_start",
      "tap_counts",
    ]);
    expect(reconnectedClient.send).toHaveBeenCalledWith("tap_go", {
      durationMs: 9_000,
      endsAt: game.currentMatch.startedAt + game.currentMatch.durationMs,
    });
    expect(reconnectedClient.send).toHaveBeenCalledWith("tap_confirmed", { tapCount: 4 });
    expect(reconnectedClient.send).toHaveBeenCalledWith("tap_counts", {
      matchId: "heat-1",
      player1Id: "new-p1",
      player1Taps: 4,
      player2Id: "p2",
      player2Taps: 3,
    });
  });
});

// ── Audit fixes (G03-1..5, GX-02/08/11) ─────────────────────────────────────

describe("TapSpeedGame audit fixes", () => {
  type Sent = { type: string; payload: any };

  function createEnv(ids: string[], opts: { tv?: boolean } = {}) {
    const room = createRoomStub(ids);
    room.state.roomCode = "TAPS";
    const viewScreens = new Set<string>();
    const all: Array<{ sessionId: string; sent: Sent[]; send: (t: string, p: unknown) => void }> = [];
    const addClient = (sessionId: string) => {
      const c = {
        sessionId,
        sent: [] as Sent[],
        send(type: string, payload: unknown) {
          c.sent.push({ type, payload });
        },
      };
      all.push(c);
      return c;
    };
    for (const id of ids) addClient(id);
    if (opts.tv) {
      viewScreens.add("tv");
      addClient("tv");
    }
    room.clients = all;
    room.broadcast = vi.fn((type: string, payload: unknown) => {
      for (const c of all) c.send(type, payload);
    });
    room.getViewScreenSessionIds = () => viewScreens;
    const game = new TapSpeedGame(room) as any;
    return { room, game, addClient, client: (id: string) => all.find((c) => c.sessionId === id)! };
  }

  /** Simulate GammaRoom's reclaim: migrate the slot + bracket tree, then notify the game. */
  function reconnect(room: any, game: any, oldId: string, newId: string) {
    const slot = room.state.players.get(oldId);
    room.state.players.delete(oldId);
    slot.id = newId;
    room.state.players.set(newId, slot);
    for (const round of room.state.bracket.rounds) {
      for (const heat of round.heats) {
        heat.playerIds.forEach((id: string, i: number) => {
          if (id === oldId) heat.playerIds[i] = newId;
        });
      }
    }
    game.onPlayerReconnected(oldId, newId, { sessionId: newId });
  }

  async function loaded(ids: string[], opts: { tv?: boolean } = {}) {
    const env = createEnv(ids, opts);
    await env.game.onLoad();
    return env;
  }

  it("G03-2: a reconnect during the heat preview plays the match under the new session id", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"]);
    const { game, room } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];

    const run = game._run1v1Heat(heat, 0, false);
    await vi.advanceTimersByTimeAsync(1_000); // inside the 2 s preview
    reconnect(room, game, a, `${a}-new`);
    env.addClient(`${a}-new`);
    await vi.advanceTimersByTimeAsync(4_100);

    expect(game.currentMatch).not.toBeNull();
    expect([game.currentMatch.player1Id, game.currentMatch.player2Id]).toEqual(
      expect.arrayContaining([`${a}-new`, b]),
    );
    expect(game.currentMatch.player1Id).not.toBe(a);
    expect(game.currentMatch.player2Id).not.toBe(a);

    // The new session's taps count.
    game.handleInput({ sessionId: `${a}-new` }, { action: "tap" });
    const newSent = env.client(`${a}-new`).sent;
    expect(newSent[newSent.length - 1]).toEqual({ type: "tap_confirmed", payload: { tapCount: 1 } });

    await vi.advanceTimersByTimeAsync(21_000);
    await run;
    expect(heat.advancingIds[0]).toBe(`${a}-new`);
  });

  it("G03-3: scores are live and the champion screen is held before the scoreboard", async () => {
    vi.useFakeTimers();
    const { game, room } = await loaded(["p1", "p2"]);
    const tournament = game.runRounds();

    // bracket init (0.5 + 3 s) + preview (2 s) + countdown (3 s)
    await vi.advanceTimersByTimeAsync(8_600);
    expect(game.syncPhase).toBe("tapping");
    game.handleInput({ sessionId: "p1" }, { action: "tap" });
    for (let i = 0; i < 80 && game.syncPhase !== "champion"; i++) {
      await vi.advanceTimersByTimeAsync(500);
    }

    expect(game.syncPhase).toBe("champion");
    expect(room.state.phase).toBe("in_round");
    // 100 win + 1 tap + 500 champion, applied before the scoreboard.
    expect(room.state.players.get("p1").score).toBe(601);
    expect(room.state.players.get("p2").score).toBe(200);
    expect(room.broadcast).toHaveBeenCalledWith(
      "tap_tournament_complete",
      expect.objectContaining({ championId: "p1", runnerUpId: "p2" }),
    );

    await vi.advanceTimersByTimeAsync(5_000);
    expect(room.state.phase).toBe("in_round");
    await vi.advanceTimersByTimeAsync(1_500);
    expect(room.state.phase).toBe("scoreboard");
    await vi.advanceTimersByTimeAsync(6_000);
    await tournament;
  });

  it("G03-4: an entrant disconnected for 5 s forfeits within the match", async () => {
    vi.useFakeTimers();
    const { game, room } = await loaded(["p1", "p2"]);
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._run1v1Heat(heat, 0, false);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(game.syncPhase).toBe("tapping");

    // `a` builds a lead, then drops off.
    for (let i = 0; i < 5; i++) {
      vi.advanceTimersByTime(30);
      game.handleInput({ sessionId: a }, { action: "tap" });
    }
    room.state.players.get(a).isConnected = false;
    room.state.players.get(a).disconnectedAt = Date.now();
    await vi.advanceTimersByTimeAsync(5_300);
    await run;

    expect(game.currentMatch.ended).toBe(true);
    // Ended by the forfeit, well before the heat's own timer.
    expect(Date.now() - game.currentMatch.startedAt).toBeLessThan(game.currentMatch.durationMs);
    expect(heat.advancingIds[0]).toBe(b);
    expect(game.lastResult.payload).toMatchObject({ winnerId: b, loserId: a, forfeitedPlayerId: a });
  });

  it("a match that ends early doesn't leave its timer to cut the next match short", async () => {
    vi.useFakeTimers();
    const { game } = await loaded(["p1", "p2"]);
    // Durations are seeded per match id: m-a runs 13.2 s, m-c 17.9 s.
    const first = game._runMatch("m-a", "p1", "p2");
    await vi.advanceTimersByTimeAsync(1_000);
    game._endMatch(); // e.g. a forfeit
    await first;

    const second = game._runMatch("m-c", "p1", "p2");
    await vi.advanceTimersByTimeAsync(0);
    const match = game.currentMatch;
    expect(match.durationMs).toBeGreaterThan(15_000);
    // m-a's stale timer would have fired ~12.2 s into this match.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(match.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(match.durationMs);
    await second;
    expect(match.ended).toBe(true);
  });

  it("G03-4: a dropped entrant forfeits immediately, and a later heat with an absent entrant is a walkover", async () => {
    vi.useFakeTimers();
    const { game, room } = await loaded(["p1", "p2"]);
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._run1v1Heat(heat, 0, false);
    await vi.advanceTimersByTimeAsync(5_100);
    game.onPlayerDropped(a);
    room.state.players.delete(a);
    await vi.advanceTimersByTimeAsync(0);
    await run;
    expect(heat.advancingIds[0]).toBe(b);
    expect(game.lastResult.payload.loserName).not.toBe("Unknown");

    // Walkover: entrant already gone when the heat starts.
    const env2 = await loaded(["p1", "p2"]);
    const heat2 = env2.room.state.bracket.rounds[0].heats[0];
    const [c, d] = [...heat2.playerIds];
    env2.room.state.players.delete(d);
    await env2.game._run1v1Heat(heat2, 0, false);
    expect(heat2.advancingIds[0]).toBe(c);
    expect(env2.game.currentMatch).toBeNull();
  });

  it("G03-5: teardown mid-match ends the heat runner without a TypeError", async () => {
    vi.useFakeTimers();
    const { game, room } = await loaded(["p1", "p2"]);
    const heat = room.state.bracket.rounds[0].heats[0];
    const run = game._run1v1Heat(heat, 0, false);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(game.currentMatch).not.toBeNull();
    game.teardown();
    await expect(run).resolves.toBeUndefined();
    expect(heat.status).not.toBe("complete");
  });

  it("G03-1: a 3-player heat entrant who remounts gets tap_go + their count; the TV gets a display snapshot", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2", "p3"], { tv: true });
    const { game, room } = env;
    const bracketHeat = room.state.bracket.rounds[0].heats.find((h: any) => h.playerIds.length === 3);
    // Not every seed draws a 3p opener — build one if needed.
    const heat = bracketHeat ?? (() => {
      room.state.bracket = buildFixedBracket(["p1", "p2", "p3"], 99);
      return room.state.bracket.rounds[0].heats[0];
    })();
    expect(heat.playerIds.length).toBe(3);

    const run = game._runMultiHeat(heat, 0);
    await vi.advanceTimersByTimeAsync(5_100);
    expect(game.syncPhase).toBe("tapping");
    const entrant = heat.playerIds[1];
    game.handleInput({ sessionId: entrant }, { action: "tap" });

    const phone = env.client(entrant);
    phone.sent = [];
    game.sendRoundStateSync(phone);
    expect(phone.sent.map((m) => m.type)).toEqual([
      "tap_multi_start",
      "tap_go",
      "tap_confirmed",
      "tap_match_timer_start",
      "tap_counts",
    ]);
    expect(phone.sent[2].payload).toEqual({ tapCount: 1 });

    const tv = env.client("tv");
    tv.sent = [];
    game.sendRoundStateSync(tv);
    const tvTypes = tv.sent.map((m) => m.type);
    expect(tvTypes).toEqual(["tap_multi_start", "tap_match_timer_start", "tap_counts"]);

    await vi.advanceTimersByTimeAsync(21_000);
    await run;
    tv.sent = [];
    game.sendRoundStateSync(tv);
    expect(tv.sent.map((m) => m.type)).toEqual(["tap_multi_start", "tap_multi_result"]);
  });

  it("GX-11: a bracket that could not be built tells clients the round was skipped", async () => {
    vi.useFakeTimers();
    const env = createEnv(["p1", "p2"]);
    env.room.state.bracket = { totalWaves: 0, rounds: [], currentRound: 0, championId: "" };
    const run = env.game.runRounds();
    await vi.advanceTimersByTimeAsync(600);
    expect(env.room.broadcast).toHaveBeenCalledWith("round_skipped", expect.objectContaining({ reason: expect.any(String) }));
    await vi.advanceTimersByTimeAsync(11_000);
    await run;
    expect(env.room.state.phase).toBe("scoreboard");
  });

  it("does not reset cumulative scores on load (GX-06)", async () => {
    const env = createEnv(["p1", "p2"]);
    env.room.state.players.get("p1").score = 321;
    await env.game.onLoad();
    expect(env.room.state.players.get("p1").score).toBe(321);
  });
});
