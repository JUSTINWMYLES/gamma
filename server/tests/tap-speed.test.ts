import { afterEach, describe, expect, it, vi } from "vitest";
import TapSpeedGame, { tapSpeedPoints } from "../src/games/registry-03-tap-speed";
import { buildFixedBracket } from "../src/utils/bracket";
import { createReturningPlayerRoom } from "./helpers/returningPlayerRoom";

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

function createRoomStub(playerIds: string[] = ["p1", "p2"], opts: { practice?: boolean } = {}) {
  const names = ["Alex", "Blair", "Casey", "Drew"];
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, names[index] ?? id)]),
  );

  return {
    state: {
      phase: "in_round",
      roomCode: "TAPS",
      selectedGame: "registry-03-tap-speed",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 60,
        practiceRoundEnabled: !!opts.practice,
        matchMode: "1v1_bracket",
      },
      players,
      bracket: buildFixedBracket(playerIds.length >= 2 ? playerIds : ["a", "b"], 7),
    },
    broadcast: vi.fn(),
    clients: playerIds.map((id) => ({ sessionId: id, send: vi.fn() })),
  } as any;
}

type Sent = { type: string; payload: any };

function createEnv(ids: string[], opts: { tv?: boolean; practice?: boolean } = {}) {
  const room = createRoomStub(ids, opts);
  const viewScreens = new Set<string>();
  const all: Array<{ sessionId: string; sent: Sent[]; send: (t: string, p: unknown) => void }> = [];
  const broadcasts: Sent[] = [];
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
    broadcasts.push({ type, payload });
    for (const c of all) c.send(type, payload);
  });
  room.getViewScreenSessionIds = () => viewScreens;
  const game = new TapSpeedGame(room) as any;
  return {
    room,
    game,
    addClient,
    broadcasts,
    client: (id: string) => all.find((c) => c.sessionId === id)!,
  };
}

async function loaded(ids: string[], opts: { tv?: boolean; practice?: boolean } = {}) {
  const env = createEnv(ids, opts);
  await env.game.onLoad();
  return env;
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

function liveHeat(overrides: Record<string, unknown> = {}) {
  return {
    heatId: "heat-1",
    matchId: "heat-1",
    practice: false,
    advancerCount: 1,
    isFinal: true,
    players: [
      { id: "p1", taps: 0, lastTapAt: 0, disconnectedAt: 0 },
      { id: "p2", taps: 0, lastTapAt: 0, disconnectedAt: 0 },
    ],
    startedAt: Date.now() - 1_000,
    durationMs: 8_000,
    endedAt: 0,
    ended: false,
    ...overrides,
  };
}

/** Preview (2.5 s) + countdown (3 s) and a hair, from the start of a wave. */
const TO_TAPPING_MS = 5_600;

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("TapSpeedGame websocket cadence", () => {
  it("coalesces live tap-count broadcasts while keeping private confirmations immediate", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));

    const { game, room, client } = createEnv(["p1", "p2"]);
    game.liveHeats = [liveHeat()];

    game.handleInput({ sessionId: "p1" }, { action: "tap" });
    vi.advanceTimersByTime(60);
    game.handleInput({ sessionId: "p2" }, { action: "tap" });
    vi.advanceTimersByTime(60);
    game.handleInput({ sessionId: "p1" }, { action: "tap" });
    // Faster than the 25 ms debounce: ignored.
    vi.advanceTimersByTime(10);
    game.handleInput({ sessionId: "p1" }, { action: "tap" });

    expect(client("p1").sent).toEqual([
      { type: "tap_confirmed", payload: { matchId: "heat-1", tapCount: 1 } },
      { type: "tap_confirmed", payload: { matchId: "heat-1", tapCount: 2 } },
    ]);
    expect(client("p2").sent).toEqual([
      { type: "tap_confirmed", payload: { matchId: "heat-1", tapCount: 1 } },
    ]);
    expect(room.broadcast).not.toHaveBeenCalled();

    game._flushLiveCountBroadcast();
    expect(room.broadcast).toHaveBeenCalledTimes(1);
    expect(room.broadcast).toHaveBeenCalledWith("tap_counts", {
      heats: [{
        matchId: "heat-1",
        players: [
          { playerId: "p1", taps: 2 },
          { playerId: "p2", taps: 1 },
        ],
      }],
    });

    game._flushLiveCountBroadcast();
    expect(room.broadcast).toHaveBeenCalledTimes(1);
  });

  it("ignores taps from players who are not in a live heat", () => {
    const { game, client } = createEnv(["p1", "p2", "p3"]);
    game.liveHeats = [liveHeat()];
    game.handleInput({ sessionId: "p3" }, { action: "tap" });
    game.handleInput({ sessionId: "p1" }, { action: "nope" });
    game.handleInput({ sessionId: "p1" }, null);
    expect(client("p3").sent).toEqual([]);
    expect(client("p1").sent).toEqual([]);
    expect(game.liveHeats[0].players.map((p: any) => p.taps)).toEqual([0, 0]);
  });

  it("ends a heat whose entrant stays disconnected, without timer-tick broadcasts", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:02:00.000Z"));

    const { game, room } = createEnv(["p1", "p2"]);
    room.state.players.get("p1").isConnected = false;
    const heat = liveHeat({ durationMs: 20_000, startedAt: Date.now() });
    heat.players[0].disconnectedAt = Date.now() - 61_000;
    game.liveHeats = [heat];

    game._waveMonitorTick();

    const types = room.broadcast.mock.calls.map(([type]: [string]) => type);
    expect(types).not.toContain("tap_timer");
    expect(types).toEqual(["tap_heat_result"]);
    expect(heat.ended).toBe(true);
    const result = room.broadcast.mock.calls[0][1];
    expect(result.advancingIds).toEqual(["p2"]);
    expect(result.standings.map((s: any) => [s.playerId, s.forfeited])).toEqual([
      ["p2", false],
      ["p1", true],
    ]);
  });
});

describe("TapSpeedGame concurrent waves (P1)", () => {
  it("runs every heat of a wave at once, with one shared countdown and window", async () => {
    vi.useFakeTimers();
    const env = await loaded(ids(8));
    const { game, room, broadcasts } = env;
    const bracket = room.state.bracket;
    const run = game.runRounds();

    // in_round mount (0.5 s) + bracket overview (3 s)
    await vi.advanceTimersByTimeAsync(3_600);
    const waveStart = broadcasts.find((b) => b.type === "tap_wave_start")!;
    expect(waveStart.payload.wave).toBe(1);
    expect(waveStart.payload.heats).toHaveLength(bracket.rounds[0].heats.length);
    expect(waveStart.payload.heats).toHaveLength(4);
    expect(bracket.rounds[0].heats.every((h: any) => h.status === "in_progress")).toBe(true);
    // Later waves wait for this one.
    expect(bracket.rounds[1].heats.every((h: any) => h.status === "pending")).toBe(true);

    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
    expect(game.syncPhase).toBe("tapping");
    expect(broadcasts.filter((b) => b.type === "tap_countdown")).toHaveLength(1);
    expect(broadcasts.filter((b) => b.type === "tap_timer_start")).toHaveLength(1);

    // Every entrant got exactly one tap_go, all with the same window.
    const gos = ids(8).map((id) => env.client(id).sent.filter((m) => m.type === "tap_go"));
    expect(gos.every((g) => g.length === 1)).toBe(true);
    const endsAts = new Set(gos.map((g) => g[0].payload.endsAt));
    expect(endsAts.size).toBe(1);

    // A tap from each heat's first player counts in that player's own heat.
    for (const heat of bracket.rounds[0].heats) {
      const first = heat.playerIds[0];
      game.handleInput({ sessionId: first }, { action: "tap" });
      const last = env.client(first).sent.at(-1)!;
      expect(last).toEqual({ type: "tap_confirmed", payload: { matchId: heat.id, tapCount: 1 } });
    }
    game._flushLiveCountBroadcast();
    const counts = broadcasts.filter((b) => b.type === "tap_counts").at(-1)!;
    expect(counts.payload.heats).toHaveLength(4);

    // The window closes for every heat together; the leader of each advances.
    await vi.advanceTimersByTimeAsync(20_500);
    const results = broadcasts.filter((b) => b.type === "tap_heat_result");
    expect(results).toHaveLength(4);
    for (const heat of bracket.rounds[0].heats) {
      expect(heat.status).toBe("complete");
      expect([...heat.advancingIds]).toEqual([heat.playerIds[0]]);
    }

    // teardown clears the pending delays (they never resolve): don't await.
    game.teardown();
    void run;
  });

  it("plays a 16-player tournament in four waves, far faster than heat-by-heat", async () => {
    vi.useFakeTimers();
    const start = Date.now();
    const env = await loaded(ids(16));
    const { game, room, broadcasts } = env;
    const bracket = room.state.bracket;
    expect(bracket.totalWaves).toBe(4);

    // At each window's start, every pending heat of the wave is live at once.
    const original = room.broadcast;
    room.broadcast = vi.fn((type: string, payload: any) => {
      if (type === "tap_timer_start") {
        const wave = bracket.rounds[bracket.currentRound];
        expect(payload.matchIds).toHaveLength(wave.heats.length);
        expect(wave.heats.every((h: any) => h.status === "in_progress")).toBe(true);
      }
      original(type, payload);
    });

    const run = game.runRounds();
    for (let i = 0; i < 400 && game.syncPhase !== "champion"; i++) {
      await vi.advanceTimersByTimeAsync(500);
    }
    expect(game.syncPhase).toBe("champion");
    const elapsed = Date.now() - start;
    // 4 waves × (preview + countdown + ≤20 s + results) + 3 advances + intro.
    expect(elapsed).toBeLessThan(150_000);

    const waveStarts = broadcasts.filter((b) => b.type === "tap_wave_start");
    expect(waveStarts.map((b) => b.payload.heats.length)).toEqual([8, 4, 2, 1]);
    expect(broadcasts.filter((b) => b.type === "tap_heat_result")).toHaveLength(15);
    expect(bracket.championId).toBeTruthy();
    const champion = room.state.players.get(bracket.championId);
    expect(champion.isEliminated).toBe(false);
    // 4 heat wins + the champion bonus (nobody tapped).
    expect(champion.score).toBe(4 * 100 + 500);
    expect([...room.state.players.values()].filter((p: any) => p.isEliminated)).toHaveLength(15);

    await vi.advanceTimersByTimeAsync(14_000);
    await run;
    expect(room.state.phase).toBe("scoreboard");
  });

  it("lists a waiting finalist as a bye while the other side plays (5 players)", async () => {
    vi.useFakeTimers();
    const { game, room, broadcasts } = await loaded(ids(5));
    const bracket = room.state.bracket;
    const run = game.runRounds();
    for (let i = 0; i < 200 && bracket.currentRound < 1; i++) {
      await vi.advanceTimersByTimeAsync(500);
    }
    await vi.advanceTimersByTimeAsync(4_100); // the between-waves bracket view
    const second = broadcasts.filter((b) => b.type === "tap_wave_start").at(-1)!;
    expect(second.payload.wave).toBe(2);
    expect(second.payload.heats).toHaveLength(1);
    // The finalist already promoted into the grand final waits this wave out.
    const final = bracket.rounds[bracket.totalWaves - 1].heats[0];
    const promoted = [...final.playerIds].filter(Boolean);
    expect(promoted).toHaveLength(1);
    expect(second.payload.byeIds).toEqual(promoted);
    expect(second.payload.heats[0].playerIds).not.toContain(promoted[0]);

    game.teardown();
    void run;
  });
});

describe("TapSpeedGame practice + results", () => {
  it("P3/P6: practice plays every opening heat (3-player ones too), unscored", async () => {
    vi.useFakeTimers();
    const env = await loaded(ids(5), { practice: true });
    const { game, room, broadcasts } = env;
    const opening = room.state.bracket.rounds[0].heats;
    expect(opening.some((h: any) => h.playerIds.length === 3)).toBe(true);

    const run = game.runRounds();
    await vi.advanceTimersByTimeAsync(3_600);
    const practice = broadcasts.find((b) => b.type === "tap_wave_start")!;
    expect(practice.payload).toMatchObject({ wave: 0, practice: true, byeIds: [] });
    expect(practice.payload.heats.map((h: any) => h.matchId)).toEqual(
      opening.map((h: any) => `practice-${h.id}`),
    );
    expect(room.state.isPracticeRound).toBe(true);

    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
    // Everybody warms up — including all three of a 3-player heat.
    for (const id of ids(5)) {
      expect(env.client(id).sent.filter((m) => m.type === "tap_go")).toHaveLength(1);
      game.handleInput({ sessionId: id }, { action: "tap" });
    }
    await vi.advanceTimersByTimeAsync(20_500);
    const results = broadcasts.filter((b) => b.type === "tap_heat_result");
    expect(results).toHaveLength(opening.length);
    expect(results.every((r) => r.payload.practice && r.payload.matchId.startsWith("practice-"))).toBe(true);
    // Nothing scored, nobody out, the bracket untouched.
    expect([...room.state.players.values()].every((p: any) => p.score === 0 && !p.isEliminated)).toBe(true);
    expect(opening.every((h: any) => h.status !== "complete" && h.advancingIds.length === 0)).toBe(true);

    // After the warm-up the real opening wave starts.
    await vi.advanceTimersByTimeAsync(4_600);
    expect(room.state.isPracticeRound).toBe(false);
    const real = broadcasts.filter((b) => b.type === "tap_wave_start").at(-1)!;
    expect(real.payload).toMatchObject({ wave: 1, practice: false });

    game.teardown();
    void run;
  });

  it("P10: a 3-player heat's result has every standing, the advancers and the duration", async () => {
    vi.useFakeTimers();
    const { game, room, broadcasts } = await loaded(["p1", "p2", "p3"]);
    const heat = room.state.bracket.rounds[0].heats[0];
    expect(heat.playerIds.length).toBe(3);
    const [a, b, c] = [...heat.playerIds];

    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
    const durationMs = game.waveTimer.durationMs;
    for (let i = 0; i < 3; i++) {
      game.handleInput({ sessionId: a }, { action: "tap" });
      if (i < 2) game.handleInput({ sessionId: b }, { action: "tap" });
      if (i < 1) game.handleInput({ sessionId: c }, { action: "tap" });
      vi.advanceTimersByTime(40);
    }
    await vi.advanceTimersByTimeAsync(21_000);
    await run;

    const result = broadcasts.find((m) => m.type === "tap_heat_result")!.payload;
    expect(result.durationMs).toBe(durationMs);
    expect(result.advancingIds).toEqual([a, b]);
    expect(result.standings.map((s: any) => [s.playerId, s.taps, s.advanced])).toEqual([
      [a, 3, true],
      [b, 2, true],
      [c, 1, false],
    ]);
    expect(room.state.players.get(c).isEliminated).toBe(true);
    // The two advancers fill the grand final.
    const final = room.state.bracket.rounds[1].heats[0];
    expect([...final.playerIds]).toEqual([a, b]);
  });

  it("P7: speed points depend on tap rate, not on how long the random timer ran", () => {
    expect(tapSpeedPoints(40, 5_000)).toBe(80);
    expect(tapSpeedPoints(80, 10_000)).toBe(80);
    expect(tapSpeedPoints(160, 20_000)).toBe(80);
    expect(tapSpeedPoints(0, 10_000)).toBe(0);
    expect(tapSpeedPoints(5, 0)).toBe(0);
    // A slow 20 s loser no longer outscores a fast 5 s winner.
    const slowLoser = tapSpeedPoints(120, 20_000);
    const fastWinner = 100 + tapSpeedPoints(45, 5_000);
    expect(fastWinner).toBeGreaterThan(slowLoser);
  });
});

// ── Audit fixes (G03-1..5, GX-02/08/11) ─────────────────────────────────────

describe("TapSpeedGame audit fixes", () => {
  it("G03-1: a reconnected phone gets its heat back, under its new id", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"]);
    const { game, room } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
    for (let i = 0; i < 4; i++) {
      game.handleInput({ sessionId: a }, { action: "tap" });
      vi.advanceTimersByTime(30);
    }
    game.handleInput({ sessionId: b }, { action: "tap" });

    reconnect(room, game, a, `${a}-new`);
    const phone = env.addClient(`${a}-new`);
    // Nothing is pushed from onJoin: the new client has no handlers yet.
    expect(phone.sent).toEqual([]);

    game.sendRoundStateSync(phone);
    expect(phone.sent.map((m) => m.type)).toEqual([
      "tap_wave_start",
      "tap_go",
      "tap_confirmed",
      "tap_timer_start",
      "tap_counts",
    ]);
    const { durationMs, endsAt } = game.waveTimer;
    expect(phone.sent[1].payload).toEqual({ matchId: heat.id, durationMs, endsAt });
    expect(phone.sent[2].payload).toEqual({ matchId: heat.id, tapCount: 4 });
    expect(phone.sent[0].payload.heats[0].playerIds).toContain(`${a}-new`);
    expect(phone.sent[4].payload.heats[0].players).toEqual(
      expect.arrayContaining([{ playerId: `${a}-new`, taps: 4 }, { playerId: b, taps: 1 }]),
    );

    game.teardown();
    await run;
  });

  it("G03-2: a reconnect during the wave preview plays the heat under the new session id", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"]);
    const { game, room } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];

    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(1_000); // inside the preview
    reconnect(room, game, a, `${a}-new`);
    env.addClient(`${a}-new`);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS - 1_000);

    const live = game.liveHeats[0];
    expect(live.players.map((p: any) => p.id)).toEqual(expect.arrayContaining([`${a}-new`, b]));
    expect(live.players.map((p: any) => p.id)).not.toContain(a);

    // The new session's taps count.
    game.handleInput({ sessionId: `${a}-new` }, { action: "tap" });
    const newSent = env.client(`${a}-new`).sent;
    expect(newSent.at(-1)).toEqual({ type: "tap_confirmed", payload: { matchId: heat.id, tapCount: 1 } });

    await vi.advanceTimersByTimeAsync(21_000);
    await run;
    expect(heat.advancingIds[0]).toBe(`${a}-new`);
  });

  it("G03-3: scores are live and the champion screen is held before the scoreboard", async () => {
    vi.useFakeTimers();
    const { game, room } = await loaded(["p1", "p2"]);
    const tournament = game.runRounds();

    // in_round mount (0.5 s) + bracket init (3 s) + preview (2.5 s) + countdown (3 s)
    await vi.advanceTimersByTimeAsync(9_100);
    expect(game.syncPhase).toBe("tapping");
    const durationMs = game.waveTimer.durationMs;
    game.handleInput({ sessionId: "p1" }, { action: "tap" });
    for (let i = 0; i < 80 && game.syncPhase !== "champion"; i++) {
      await vi.advanceTimersByTimeAsync(500);
    }

    expect(game.syncPhase).toBe("champion");
    expect(room.state.phase).toBe("in_round");
    // 100 win + speed points for 1 tap + 500 champion, applied before the scoreboard.
    expect(room.state.players.get("p1").score).toBe(100 + tapSpeedPoints(1, durationMs) + 500);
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

  it("G03-4: an entrant disconnected for 5 s forfeits within the heat", async () => {
    vi.useFakeTimers();
    const { game, room, broadcasts } = await loaded(["p1", "p2"]);
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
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

    const live = game.liveHeats[0];
    expect(live.ended).toBe(true);
    // Ended by the forfeit, well before the wave's own timer.
    expect(live.endedAt - live.startedAt).toBeLessThan(live.durationMs);
    expect(heat.advancingIds[0]).toBe(b);
    const result = broadcasts.find((m) => m.type === "tap_heat_result")!.payload;
    expect(result.advancingIds).toEqual([b]);
    expect(result.standings.find((s: any) => s.playerId === a)).toMatchObject({ forfeited: true, taps: 5 });
  });

  it("a wave that ends early doesn't leave its timer armed for the next wave", async () => {
    vi.useFakeTimers();
    const { game, room } = await loaded(["p1", "p2"]);
    const heat = room.state.bracket.rounds[0].heats[0];
    const first = game._runWave(0, [heat], true);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS + 1_000);
    game._endAllHeats(); // e.g. every entrant forfeited
    await first;
    expect(game.matchEndTimer).toBeNull();
    expect(game.matchMonitorInterval).toBeNull();
    expect(game.liveCountInterval).toBeNull();

    const second = game._runWave(0, [heat], true);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
    const live = game.liveHeats[0];
    await vi.advanceTimersByTimeAsync(live.durationMs - 600);
    expect(live.ended).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await second;
    expect(live.ended).toBe(true);
  });

  it("G03-4: a dropped entrant forfeits immediately, and a heat with an absent entrant is a walkover", async () => {
    vi.useFakeTimers();
    const { game, room, broadcasts } = await loaded(["p1", "p2"]);
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
    game.onPlayerDropped(a);
    room.state.players.delete(a);
    await vi.advanceTimersByTimeAsync(0);
    await run;
    expect(heat.advancingIds[0]).toBe(b);
    const result = broadcasts.find((m) => m.type === "tap_heat_result")!.payload;
    expect(result.standings[1].name).not.toBe("Unknown");

    // Walkover: entrant already gone when the wave starts.
    const env2 = await loaded(["p1", "p2"]);
    const heat2 = env2.room.state.bracket.rounds[0].heats[0];
    const [c, d] = [...heat2.playerIds];
    env2.room.state.players.delete(d);
    await env2.game._runWave(0, [heat2], false);
    expect(heat2.advancingIds[0]).toBe(c);
    expect(env2.game.liveHeats).toEqual([]);
    const walkover = env2.broadcasts.find((m) => m.type === "tap_heat_result")!.payload;
    expect(walkover).toMatchObject({ walkover: true, advancingIds: [c] });
    expect(env2.room.state.players.get(c).score).toBe(100);
  });

  it("G03-5: teardown mid-wave ends the runner without a TypeError", async () => {
    vi.useFakeTimers();
    const { game, room } = await loaded(["p1", "p2"]);
    const heat = room.state.bracket.rounds[0].heats[0];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
    expect(game.liveHeats).toHaveLength(1);
    game.teardown();
    await expect(run).resolves.toBeUndefined();
    expect(heat.status).not.toBe("complete");
  });

  it("G03-1: a 3-player heat entrant who remounts gets tap_go + their count; the TV gets a display snapshot", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2", "p3"], { tv: true });
    const { game, room } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    expect(heat.playerIds.length).toBe(3);

    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_TAPPING_MS);
    expect(game.syncPhase).toBe("tapping");
    const entrant = heat.playerIds[1];
    game.handleInput({ sessionId: entrant }, { action: "tap" });

    const phone = env.client(entrant);
    phone.sent = [];
    game.sendRoundStateSync(phone);
    expect(phone.sent.map((m) => m.type)).toEqual([
      "tap_wave_start",
      "tap_go",
      "tap_confirmed",
      "tap_timer_start",
      "tap_counts",
    ]);
    expect(phone.sent[2].payload).toEqual({ matchId: heat.id, tapCount: 1 });

    const tv = env.client("tv");
    tv.sent = [];
    game.sendRoundStateSync(tv);
    expect(tv.sent.map((m) => m.type)).toEqual(["tap_wave_start", "tap_timer_start", "tap_counts"]);

    await vi.advanceTimersByTimeAsync(21_000);
    await run;
    tv.sent = [];
    game.sendRoundStateSync(tv);
    expect(tv.sent.map((m) => m.type)).toEqual(["tap_wave_start", "tap_heat_result"]);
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

describe("TapSpeedGame: a player back after a drop (RES-02)", () => {
  it("plays the heat not yet played that GammaRoom gave back to them", async () => {
    vi.useFakeTimers();
    const env = createReturningPlayerRoom("TAPS");
    ["Alex", "Blair", "Casey", "Drew", "Ellis", "Finley", "Gray", "Harper"].forEach((name, i) =>
      env.join(`p${i + 1}`, name),
    );
    env.state.gameConfig.practiceRoundEnabled = false;
    const game = env.startGame(new TapSpeedGame(env.room) as any);
    await game.onLoad();
    const bracket = env.state.bracket;
    void game.runRounds();

    // Wave 1: each heat's first entrant taps once and goes through.
    await vi.advanceTimersByTimeAsync(3_600 + TO_TAPPING_MS);
    expect(game.syncPhase).toBe("tapping");
    for (const heat of bracket.rounds[0]!.heats) env.input(heat.playerIds[0]!, { action: "tap" });
    await vi.advanceTimersByTimeAsync(20_500);
    const next = bracket.rounds[1]!.heats[0]!;
    expect(next.status).toBe("pending");
    const [leaver, rival] = [...next.playerIds] as string[];
    const name = env.state.players.get(leaver)!.name;

    // During the results one of them drops out past the grace, and comes back.
    env.dropPastGrace(leaver);
    env.join("back", name);
    const back = env.state.players.get("back")!;
    expect([...next.playerIds]).toEqual(["back", rival]);
    expect(back.sittingOut).toBe(true);
    const handleInput = vi.spyOn(game, "handleInput");
    env.input("back", { action: "tap" });
    expect(handleInput).not.toHaveBeenCalled();

    // Wave 2: they play that heat, and their taps count.
    for (let i = 0; i < 200 && !(game.syncPhase === "tapping" && game.waveMeta?.waveIndex === 1); i++) {
      await vi.advanceTimersByTimeAsync(250);
    }
    expect(back.sittingOut).toBe(false);
    const live = game.liveHeats.find((lh: any) => lh.heatId === next.id);
    expect(live.players.map((p: any) => p.id)).toEqual(["back", rival]);
    for (let i = 0; i < 5; i++) {
      env.input("back", { action: "tap" });
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(live.players.find((p: any) => p.id === "back").taps).toBe(5);
    await vi.advanceTimersByTimeAsync(20_500);
    expect([...next.advancingIds]).toEqual(["back"]);
    game.teardown();
  });
});
