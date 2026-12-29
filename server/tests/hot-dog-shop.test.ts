import { afterEach, describe, expect, it, vi } from "vitest";
import HotDogShopGame, {
  CHAMPION_BONUS,
  HEAT_WIN_POINTS,
  RUNNER_UP_BONUS,
} from "../src/games/registry-41-hot-dog-shop";
import {
  buildDogQueue,
  compareTallies,
  dogGrade,
  dogMessPct,
  dogPoints,
  heatLengthSecs,
  judgeDog,
  neatnessPct,
  readDogReport,
  DOGS_PER_HEAT,
  MIN_DOG_MS,
  PRACTICE_HEAT_SECS,
} from "../src/games/registry-41-hot-dog-shop/hotDogShopLogic";
import * as clientLogic from "../../client/app/src/games/shared/hotDogShop";
import { buildFixedBracket } from "../src/utils/bracket";
import { clearGameCache, getAvailableGames } from "../src/games/gameLoader";
import { BaseGame } from "../src/games/BaseGame";
import { stringSeed } from "../src/utils/rng";

// ── Harness ───────────────────────────────────────────────────────────────────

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
    micPermission: "unknown",
    motionPermission: "unknown",
  };
}

type Sent = { type: string; payload: any };

function createEnv(ids: string[], opts: { tv?: boolean; practice?: boolean; timeLimitSecs?: number } = {}) {
  const players = new Map(ids.map((id, i) => [id, createPlayer(id, `Player ${i + 1}`)]));
  const room: any = {
    state: {
      phase: "in_round",
      roomCode: "DOGS",
      selectedGame: "registry-41-hot-dog-shop",
      hostSessionId: ids[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: opts.timeLimitSecs ?? 40,
        practiceRoundEnabled: !!opts.practice,
        matchMode: "ffa",
      },
      players,
      bracket: buildFixedBracket(ids.length >= 2 ? ids : ["a", "b"], 7),
    },
  };
  const viewScreens = new Set<string>();
  const all: Array<{ sessionId: string; sent: Sent[]; send: (t: string, p: unknown) => void }> = [];
  const broadcasts: Sent[] = [];
  const addClient = (sessionId: string) => {
    const c = {
      sessionId,
      sent: [] as Sent[],
      send(type: string, payload: unknown) {
        c.sent.push({ type, payload: JSON.parse(JSON.stringify(payload)) });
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
    broadcasts.push({ type, payload: JSON.parse(JSON.stringify(payload)) });
    for (const c of all) c.send(type, payload);
  });
  room.getViewScreenSessionIds = () => viewScreens;
  const game = new HotDogShopGame(room) as any;
  return {
    room,
    game,
    addClient,
    broadcasts,
    client: (id: string) => all.find((c) => c.sessionId === id)!,
  };
}

async function loaded(ids: string[], opts: { tv?: boolean; practice?: boolean; timeLimitSecs?: number } = {}) {
  const env = createEnv(ids, opts);
  await env.game.onLoad();
  return env;
}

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

/** Preview (3 s) + countdown (3 s) and a hair, from the start of a wave. */
const TO_SERVING_MS = 6_100;

const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i + 1}`);

/** The dog `id` is working on right now in its live heat. */
function currentDog(game: any, id: string) {
  const lh = game.liveHeats.find((h: any) => h.players.some((p: any) => p.id === id));
  const pl = lh.players.find((p: any) => p.id === id);
  return { lh, pl, spec: lh.dogs[pl.served], dogIndex: pl.served };
}

/** Serve `id`'s current dog matching its customer order with `overPct` % past the line. */
function serve(game: any, id: string, overPct = 0, extra: Record<string, unknown> = {}) {
  const { lh, spec, dogIndex } = currentDog(game, id);
  const total = spec.target * (1 + overPct / 100);
  const ketchup = spec.order === "mustard" ? 0 : spec.order === "both" ? total * 0.5 : total;
  const mustard = spec.order === "ketchup" ? 0 : spec.order === "both" ? total * 0.5 : total;
  game.handleInput(
    { sessionId: id },
    {
      action: "dog_done",
      matchId: lh.matchId,
      dogIndex,
      ketchup,
      mustard,
      spill: 0,
      ms: 2000,
      ...extra,
    },
  );
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Pure rules ────────────────────────────────────────────────────────────────

describe("Hot Dog Shop plugin contract", () => {
  it("is auto-discovered and declares the statics the room relies on", () => {
    clearGameCache();
    expect(getAvailableGames()).toContain("registry-41-hot-dog-shop");
    expect(HotDogShopGame.prototype).toBeInstanceOf(BaseGame);
    expect(HotDogShopGame.requiresTV).toBe(false);
    expect(HotDogShopGame.supportsBracket).toBe(true);
    expect([HotDogShopGame.minRounds, HotDogShopGame.defaultRoundCount, HotDogShopGame.maxRounds]).toEqual([1, 1, 1]);
    expect(HotDogShopGame.hasInstructionsPhase).toBe(true);
    expect(HotDogShopGame.instructionsDelivery).toBe("broadcast");
    expect(HotDogShopGame.activityLevel).toBe("none");
    expect(HotDogShopGame.defaultTimeLimitSecs).toBe(40);
    const proto = HotDogShopGame.prototype as unknown as Record<string, unknown>;
    for (const m of ["start", "runRound", "scoreRound", "handleInput", "teardown", "sendRoundStateSync"]) {
      expect(typeof proto[m], m).toBe("function");
    }
  });
});

describe("Hot Dog Shop rules", () => {
  it("builds a seeded dog queue: same seed, same dogs/orders/targets; varied targets and orders", () => {
    const a = buildDogQueue(stringSeed("DOGS#1:left-w0-s0:dogs"));
    const b = buildDogQueue(stringSeed("DOGS#1:left-w0-s0:dogs"));
    const c = buildDogQueue(stringSeed("DOGS#1:left-w0-s1:dogs"));
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
    expect(a).toHaveLength(DOGS_PER_HEAT);
    expect(a[0].size).toBe("classic");
    const sizes = new Set(a.map((d) => d.size));
    expect(sizes).toEqual(new Set(["mini", "classic", "footlong"]));
    const orders = new Set(a.map((d) => d.order));
    expect(orders).toEqual(new Set(["ketchup", "mustard", "both"]));
    const targets = new Set(a.map((d) => d.target));
    expect(targets.size).toBeGreaterThan(10);
    for (const d of a) {
      expect(d.target).toBeGreaterThanOrEqual(24);
      expect(d.target).toBeLessThanOrEqual(68);
    }
  });

  it("maps the lobby time limit to a 30–45 s heat", () => {
    expect(heatLengthSecs(10)).toBe(30);
    expect(heatLengthSecs(30)).toBe(30);
    expect(heatLengthSecs(40)).toBe(40);
    expect(heatLengthSecs(45)).toBe(45);
    expect(heatLengthSecs(60)).toBe(45);
    expect(heatLengthSecs(300)).toBe(45);
    expect(heatLengthSecs(Number.NaN)).toBe(40);
    expect(heatLengthSecs("40")).toBe(40);
  });

  it("scores count + neatness: perfect near the line, fewer points the more it overflows", () => {
    expect(dogMessPct(48, 0, 48)).toBe(0);
    expect(dogMessPct(50.4, 0, 48)).toBe(5);
    expect(dogMessPct(48, 4.8, 48)).toBe(10); // a splat on the counter is mess too
    expect(dogPoints(0)).toBe(150);
    expect(dogPoints(5)).toBe(150);
    expect(dogPoints(15)).toBe(125);
    expect(dogPoints(25)).toBe(100);
    expect(dogPoints(50)).toBe(50);
    expect(dogPoints(200)).toBe(10);
    // Monotonic: more mess never scores more.
    for (let m = 0; m < 120; m++) expect(dogPoints(m + 1)).toBeLessThanOrEqual(dogPoints(m));
    expect([0, 5, 6, 15, 16, 40, 41].map(dogGrade)).toEqual([
      "perfect", "perfect", "neat", "neat", "messy", "messy", "sloppy",
    ]);
    expect(neatnessPct(12)).toBe(88);
    expect(neatnessPct(180)).toBe(0);
  });

  it("judges a dog report: customer order, line reached, time per dog, flow budget, sane amounts", () => {
    const bothSpec = { size: "classic" as const, target: 48, order: "both" as const };
    const ketchupSpec = { size: "classic" as const, target: 48, order: "ketchup" as const };
    const mustardSpec = { size: "classic" as const, target: 48, order: "mustard" as const };

    const ok = judgeDog({ ketchup: 30, mustard: 20, spill: 0 }, bothSpec, 2_000);
    expect(ok).toMatchObject({ ok: true, onDog: 50, grade: "perfect", points: 150 });
    // "both" requires at least 25% of each condiment.
    expect(judgeDog({ ketchup: 48, mustard: 0, spill: 0 }, bothSpec, 2_000)).toEqual({ ok: false, reason: "wrong_order" });
    // Single-condiment order ignores wrong condiment toward the line and counts it as mess.
    expect(judgeDog({ ketchup: 0, mustard: 48, spill: 0 }, ketchupSpec, 2_000)).toEqual({ ok: false, reason: "under_line" });
    const withWrongSauce = judgeDog({ ketchup: 48, mustard: 12, spill: 0 }, ketchupSpec, 2_000);
    expect(withWrongSauce).toMatchObject({ ok: true, mess: 25, points: 100 });
    expect(judgeDog({ ketchup: 0, mustard: 48, spill: 0 }, mustardSpec, 2_000)).toMatchObject({ ok: true, grade: "perfect", points: 150 });

    expect(judgeDog({ ketchup: 30, mustard: 10, spill: 0 }, bothSpec, 2_000)).toEqual({ ok: false, reason: "under_line" });
    expect(judgeDog({ ketchup: 48, mustard: 0, spill: 0 }, ketchupSpec, MIN_DOG_MS - 1)).toEqual({ ok: false, reason: "too_fast" });
    // 1 s at ≤ 75 ml/s (+20 ml slack) can't pour 150 ml.
    expect(judgeDog({ ketchup: 150, mustard: 0, spill: 0 }, ketchupSpec, 1_000)).toEqual({ ok: false, reason: "implausible_flow" });
    expect(judgeDog({ ketchup: 500, mustard: 0, spill: 0 }, ketchupSpec, 60_000)).toEqual({ ok: false, reason: "too_much" });
    expect(judgeDog({ ketchup: -1, mustard: 50, spill: 0 }, ketchupSpec, 2_000)).toEqual({ ok: false, reason: "bad_amount" });
    expect(readDogReport({ ketchup: 10, mustard: "x" })).toBeNull();
    expect(readDogReport({ ketchup: 10, mustard: Number.POSITIVE_INFINITY })).toBeNull();
    expect(readDogReport({ ketchup: 10, mustard: 2 })).toEqual({ ketchup: 10, mustard: 2, spill: 0 });
  });

  it("ranks a heat by score, then dogs, then the neater average", () => {
    expect(compareTallies({ served: 5, score: 700, messSum: 0 }, { served: 6, score: 650, messSum: 0 })).toBeLessThan(0);
    expect(compareTallies({ served: 5, score: 700, messSum: 0 }, { served: 6, score: 700, messSum: 0 })).toBeGreaterThan(0);
    expect(compareTallies({ served: 5, score: 700, messSum: 10 }, { served: 5, score: 700, messSum: 50 })).toBeLessThan(0);
    expect(compareTallies({ served: 0, score: 0, messSum: 0 }, { served: 0, score: 0, messSum: 0 })).toBe(0);
  });

  it("client mirror scores exactly like the server", () => {
    for (let m = 0; m <= 200; m += 0.5) {
      expect(clientLogic.dogPoints(m), `points ${m}`).toBe(dogPoints(m));
      expect(clientLogic.dogGrade(m), `grade ${m}`).toBe(dogGrade(m));
      expect(clientLogic.neatnessPct(m), `neat ${m}`).toBe(neatnessPct(m));
    }
    for (const [on, spill, t] of [[48, 0, 48], [55.3, 2.1, 48], [90, 10, 62], [36, 0, 36]]) {
      expect(clientLogic.dogMessPct(on, spill, t)).toBe(dogMessPct(on, spill, t));
    }
    for (const s of [10, 30, 35, 40, 45, 60, 300]) expect(clientLogic.heatLengthSecs(s)).toBe(heatLengthSecs(s));
    // The phone's fastest pour stays inside the server's flow budget.
    expect(clientLogic.FLOW_MAX_ML_S).toBeLessThan(75);
    expect(clientLogic.MIN_FILL_RATIO).toBe(0.98);
  });
});

// ── Game ──────────────────────────────────────────────────────────────────────

describe("HotDogShopGame heats", () => {
  it("runs every heat of a wave at once; both entrants of a heat get the same dog queue", async () => {
    vi.useFakeTimers();
    const env = await loaded(ids(8), { tv: true });
    const { game, room, broadcasts } = env;
    const bracket = room.state.bracket;
    const run = game.runRounds();

    await vi.advanceTimersByTimeAsync(4_100); // mount + bracket overview
    const init = broadcasts.find((b) => b.type === "hds_bracket_init")!;
    expect(init.payload).toEqual({ totalPlayers: 8, totalWaves: 3, heatSecs: 40 });
    const waveStart = broadcasts.find((b) => b.type === "hds_wave_start")!;
    expect(waveStart.payload).toMatchObject({ wave: 1, totalWaves: 3, practice: false, heatSecs: 40 });
    expect(waveStart.payload.heats).toHaveLength(4);
    expect(bracket.rounds[0].heats.every((h: any) => h.status === "in_progress")).toBe(true);

    await vi.advanceTimersByTimeAsync(TO_SERVING_MS);
    expect(game.syncPhase).toBe("serving");
    expect(broadcasts.filter((b) => b.type === "hds_countdown")).toHaveLength(1);
    const timer = broadcasts.find((b) => b.type === "hds_timer_start")!;
    expect(timer.payload.durationMs).toBe(40_000);
    expect(timer.payload.matchIds).toHaveLength(4);

    for (const heat of bracket.rounds[0].heats) {
      const [a, b] = [...heat.playerIds];
      const goA = env.client(a).sent.filter((m) => m.type === "hds_go");
      const goB = env.client(b).sent.filter((m) => m.type === "hds_go");
      expect(goA).toHaveLength(1);
      expect(goA[0].payload.matchId).toBe(heat.id);
      expect(goA[0].payload.dogs).toEqual(goB[0].payload.dogs);
      expect(goA[0].payload).toMatchObject({ served: 0, score: 0, practice: false, durationMs: 40_000 });
      expect(goA[0].payload.remainingMs).toBeGreaterThan(39_000);
    }
    // The TV never gets an entrant's hds_go.
    expect(env.client("tv").sent.some((m) => m.type === "hds_go")).toBe(false);

    game.teardown();
    void run;
  });

  it("scores served dogs live; the higher heat score goes through and gets the win bonus", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"]);
    const { game, room, broadcasts } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS);

    // a: 3 perfect dogs. b: 4 sloppy ones (+60% each → 30 points).
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(2_000);
      if (i < 3) serve(game, a, 2);
      serve(game, b, 60);
    }
    const oks = env.client(a).sent.filter((m) => m.type === "hds_dog_ok");
    expect(oks.map((m) => m.payload.served)).toEqual([1, 2, 3]);
    expect(oks[2].payload).toMatchObject({ points: 150, grade: "perfect", score: 450 });
    expect(room.state.players.get(a).score).toBe(450); // live, before the heat ends
    expect(room.state.players.get(b).score).toBe(4 * 30);
    // Each sloppy dog is shouted to the room.
    expect(broadcasts.filter((m) => m.type === "hds_splat")).toHaveLength(4);
    expect(broadcasts.find((m) => m.type === "hds_splat")!.payload).toMatchObject({ playerId: b, mess: 60 });

    await vi.advanceTimersByTimeAsync(40_000);
    await run;
    const result = broadcasts.find((m) => m.type === "hds_heat_result")!.payload;
    expect(result.advancingIds).toEqual([a]);
    expect(result.standings).toEqual([
      expect.objectContaining({ playerId: a, dogs: 3, score: 450, neat: 98, perfects: 3, advanced: true }),
      expect.objectContaining({ playerId: b, dogs: 4, score: 120, neat: 40, perfects: 0, advanced: false }),
    ]);
    expect(room.state.players.get(a).score).toBe(450 + HEAT_WIN_POINTS);
    expect(room.state.players.get(b).isEliminated).toBe(true);
    expect(heat.status).toBe("complete");
    // The wave's sloppiest dog is b's.
    expect(game.waveSloppiest).toMatchObject({ playerId: b, mess: 60 });
  });

  it("validates reports: order, the line, a minimum time per dog, late reports", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"]);
    const { game, room } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a] = [...heat.playerIds];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS);
    const rejected = () => env.client(a).sent.filter((m) => m.type === "hds_dog_rejected").map((m) => m.payload.reason);

    // Straight after GO: too fast to have slid in and squeezed a dog.
    serve(game, a);
    expect(rejected()).toEqual(["too_fast"]);
    await vi.advanceTimersByTimeAsync(1_500);
    serve(game, a, -10); // under the line
    serve(game, a, 0, { dogIndex: 3 }); // skipping ahead
    serve(game, a, 0, { matchId: "someone-else" }); // ignored silently
    expect(rejected()).toEqual(["too_fast", "under_line", "out_of_order"]);
    serve(game, a);
    expect(currentDog(game, a).pl.served).toBe(1);
    // A second dog 300 ms later is too fast; replaying dog 0 is out of order.
    await vi.advanceTimersByTimeAsync(300);
    serve(game, a);
    serve(game, a, 0, { dogIndex: 0 });
    expect(rejected().slice(-2)).toEqual(["too_fast", "out_of_order"]);
    // Junk payloads are dropped.
    game.handleInput({ sessionId: a }, null);
    game.handleInput({ sessionId: a }, { action: "dog_done", matchId: heat.id, dogIndex: 1, ketchup: "lots" });
    game.handleInput({ sessionId: a }, [1, 2]);
    expect(currentDog(game, a).pl.served).toBe(1);

    // A dog finished at the buzzer still counts within the late grace…
    const { lh } = currentDog(game, a);
    vi.setSystemTime(lh.endsAt + 300);
    serve(game, a);
    expect(currentDog(game, a).pl.served).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await run;
    // …but nothing after the heat has ended.
    const before = room.state.players.get(a).score;
    game.handleInput({ sessionId: a }, { action: "dog_done", matchId: heat.id, dogIndex: 2, ketchup: 60, mustard: 0, spill: 0 });
    expect(room.state.players.get(a).score).toBe(before);
  });

  it("relays live meters (throttled) to everyone, including the TV", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"], { tv: true });
    const { game, room, broadcasts } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS);

    game.handleInput({ sessionId: a }, { action: "fill", matchId: heat.id, dogIndex: 0, fill: 0.42 });
    game.handleInput({ sessionId: a }, { action: "fill", matchId: heat.id, dogIndex: 0, fill: 0.9 }); // < 100 ms later: dropped
    game.handleInput({ sessionId: b }, { action: "fill", matchId: heat.id, dogIndex: 3, fill: 0.5 }); // wrong dog
    game.handleInput({ sessionId: b }, { action: "fill", matchId: heat.id, dogIndex: 0, fill: Number.NaN });
    await vi.advanceTimersByTimeAsync(250);
    const live = broadcasts.filter((m) => m.type === "hds_live").at(-1)!;
    const row = live.payload.heats[0].players;
    expect(row.find((p: any) => p.playerId === a)).toMatchObject({ fill: 0.42, served: 0, score: 0, neat: 100 });
    expect(row.find((p: any) => p.playerId === b)).toMatchObject({ fill: 0 });
    expect(env.client("tv").sent.some((m) => m.type === "hds_live")).toBe(true);

    // Clamped to 0–4.
    await vi.advanceTimersByTimeAsync(150);
    game.handleInput({ sessionId: a }, { action: "fill", matchId: heat.id, dogIndex: 0, fill: 99 });
    expect(currentDog(game, a).pl.fill).toBe(4);

    game.teardown();
    await run;
  });

  it("plays a 16-player bracket in four waves with a sloppiest-dog moment after each", async () => {
    vi.useFakeTimers();
    const env = await loaded(ids(16));
    const { game, room, broadcasts } = env;
    const bracket = room.state.bracket;
    expect(bracket.totalWaves).toBe(4);
    const run = game.runRounds();

    // Everyone serves a dog early in each heat; the first entrant of a heat
    // stays neat, the other overflows by a different amount.
    let servedWave = -1;
    for (let i = 0; i < 1400 && game.syncPhase !== "champion"; i++) {
      await vi.advanceTimersByTimeAsync(250);
      const wave = game.waveMeta?.wave ?? -1;
      if (game.syncPhase === "serving" && wave !== servedWave) {
        await vi.advanceTimersByTimeAsync(2_000);
        game.liveHeats.forEach((lh: any, h: number) => {
          serve(game, lh.players[0].id, 0);
          serve(game, lh.players[1].id, 30 + h * 5 + wave);
        });
        servedWave = wave;
      }
    }
    expect(game.syncPhase).toBe("champion");

    const waveStarts = broadcasts.filter((b) => b.type === "hds_wave_start");
    expect(waveStarts.map((b) => b.payload.heats.length)).toEqual([8, 4, 2, 1]);
    expect(broadcasts.filter((b) => b.type === "hds_heat_result")).toHaveLength(15);
    const sloppiest = broadcasts.filter((b) => b.type === "hds_sloppiest");
    expect(sloppiest).toHaveLength(4);
    // Wave 1: heat 8's second entrant overflowed the most (30 + 35 + 1 = 66%).
    expect(sloppiest[0].payload).toMatchObject({ wave: 1, practice: false });
    expect(sloppiest[0].payload.dog.mess).toBe(66);

    const champ = broadcasts.find((b) => b.type === "hds_tournament_complete")!.payload;
    expect(champ.championId).toBe(bracket.championId);
    expect(champ.topServer).toMatchObject({ playerId: champ.championId, dogs: 4 });
    expect(champ.sloppiest.mess).toBe(66);
    const champion = room.state.players.get(bracket.championId);
    // 4 perfect dogs + 4 heat wins + the champion bonus.
    expect(champion.score).toBe(4 * 150 + 4 * HEAT_WIN_POINTS + CHAMPION_BONUS);
    const runnerUp = room.state.players.get(champ.runnerUpId);
    expect(runnerUp.score).toBeGreaterThanOrEqual(3 * HEAT_WIN_POINTS + RUNNER_UP_BONUS);
    expect([...room.state.players.values()].filter((p: any) => p.isEliminated)).toHaveLength(15);

    await vi.advanceTimersByTimeAsync(14_000);
    await run;
    expect(room.state.phase).toBe("scoreboard");
  });

  it("handles odd counts: a 3-player heat sends its top 2 through, and a waiting finalist is a bye", async () => {
    vi.useFakeTimers();
    const env = await loaded(ids(5));
    const { game, room, broadcasts } = env;
    const bracket = room.state.bracket;
    const three = bracket.rounds[0].heats.find((h: any) => h.playerIds.length === 3)!;
    expect(three.advancerCount).toBe(2);
    const run = game.runRounds();
    await vi.advanceTimersByTimeAsync(4_100 + TO_SERVING_MS);
    expect(game.syncPhase).toBe("serving");
    const [x, y, z] = [...three.playerIds];
    await vi.advanceTimersByTimeAsync(2_000);
    serve(game, x, 0);
    serve(game, y, 30);
    for (let i = 0; i < 200 && bracket.currentRound < 1; i++) await vi.advanceTimersByTimeAsync(500);

    const result = broadcasts.find((m) => m.type === "hds_heat_result" && m.payload.heatId === three.id)!.payload;
    expect(result.advancingIds).toEqual([x, y]);
    expect(room.state.players.get(z).isEliminated).toBe(true);

    await vi.advanceTimersByTimeAsync(4_100);
    const second = broadcasts.filter((b) => b.type === "hds_wave_start").at(-1)!;
    expect(second.payload.wave).toBe(2);
    const final = bracket.rounds[bracket.totalWaves - 1].heats[0];
    const promoted = [...final.playerIds].filter(Boolean);
    expect(second.payload.byeIds).toEqual(promoted);

    game.teardown();
    void run;
  });

  it("practice: a 20 s unscored warm-up of every opening heat, with its own sloppiest dog", async () => {
    vi.useFakeTimers();
    const env = await loaded(ids(4), { practice: true });
    const { game, room, broadcasts } = env;
    const run = game.runRounds();
    await vi.advanceTimersByTimeAsync(4_100);
    const practice = broadcasts.find((b) => b.type === "hds_wave_start")!;
    expect(practice.payload).toMatchObject({ wave: 0, practice: true, heatSecs: PRACTICE_HEAT_SECS, byeIds: [] });
    expect(room.state.isPracticeRound).toBe(true);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS + 2_000);
    for (const lh of game.liveHeats) {
      expect(lh.matchId.startsWith("practice-")).toBe(true);
      serve(game, lh.players[0].id, 80);
    }
    expect([...room.state.players.values()].every((p: any) => p.score === 0)).toBe(true);
    await vi.advanceTimersByTimeAsync(PRACTICE_HEAT_SECS * 1000 + 4_500);
    const sloppy = broadcasts.find((b) => b.type === "hds_sloppiest")!;
    expect(sloppy.payload).toMatchObject({ wave: 0, practice: true });
    expect(sloppy.payload.dog.mess).toBe(80);
    expect([...room.state.players.values()].every((p: any) => p.score === 0 && !p.isEliminated)).toBe(true);
    expect(room.state.bracket.rounds[0].heats.every((h: any) => h.status !== "complete")).toBe(true);

    await vi.advanceTimersByTimeAsync(5_000);
    const real = broadcasts.filter((b) => b.type === "hds_wave_start").at(-1)!;
    expect(real.payload).toMatchObject({ wave: 1, practice: false, heatSecs: 40 });
    expect(room.state.isPracticeRound).toBe(false);

    game.teardown();
    void run;
  });

  it("uses the lobby time limit, clamped, as the heat length", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"], { timeLimitSecs: 120 });
    const heat = env.room.state.bracket.rounds[0].heats[0];
    const run = env.game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS);
    expect(env.game.waveTimer.durationMs).toBe(45_000);
    expect(env.room.state.roundDurationSecs).toBe(45);
    env.game.teardown();
    await run;
  });
});

describe("HotDogShopGame reconnect + forfeits", () => {
  it("a reconnected phone gets its heat back with the dogs it already served", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"], { tv: true });
    const { game, room } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS + 2_000);
    serve(game, a, 10);
    await vi.advanceTimersByTimeAsync(2_000);
    serve(game, a, 0);

    reconnect(room, game, a, `${a}-new`);
    const phone = env.addClient(`${a}-new`);
    expect(phone.sent).toEqual([]);
    game.sendRoundStateSync(phone);
    // (_runWave was called directly, so there is no bracket-init snapshot.)
    expect(phone.sent.map((m) => m.type)).toEqual(["hds_wave_start", "hds_go", "hds_timer_start", "hds_live"]);
    const go = phone.sent.find((m) => m.type === "hds_go")!.payload;
    expect(go).toMatchObject({ matchId: heat.id, served: 2, score: 138 + 150 }); // 10% over = 138
    expect(go.dogs).toHaveLength(DOGS_PER_HEAT);
    expect(phone.sent[0].payload.heats[0].playerIds).toContain(`${a}-new`);

    // The new session carries on with dog #3.
    await vi.advanceTimersByTimeAsync(2_000);
    serve(game, `${a}-new`, 0);
    expect(currentDog(game, `${a}-new`).pl.served).toBe(3);

    // A TV that joins mid-heat gets the shared state, never an entrant's dogs.
    game.sendRoundStateSync(env.client("tv"));
    const tvTypes = env.client("tv").sent.map((m) => m.type);
    expect(tvTypes).toContain("hds_live");
    expect(tvTypes).not.toContain("hds_go");

    await vi.advanceTimersByTimeAsync(40_000);
    await run;
    expect(heat.advancingIds[0]).toBe(`${a}-new`);
    void b;
  });

  it("an entrant disconnected for 10 s forfeits; a dropped one forfeits at once; absent = walkover", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"]);
    const { game, room, broadcasts } = env;
    const heat = room.state.bracket.rounds[0].heats[0];
    const [a, b] = [...heat.playerIds];
    const run = game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS + 2_000);
    serve(game, a, 0); // a leads…
    room.state.players.get(a).isConnected = false; // …then drops off
    await vi.advanceTimersByTimeAsync(10_400);
    await run;
    const live = game.liveHeats[0];
    expect(live.endedAt - live.startedAt).toBeLessThan(live.durationMs);
    const result = broadcasts.find((m) => m.type === "hds_heat_result")!.payload;
    expect(result.advancingIds).toEqual([b]);
    expect(result.standings.find((s: any) => s.playerId === a)).toMatchObject({ forfeited: true, dogs: 1 });

    const env2 = await loaded(["p1", "p2"]);
    const heat2 = env2.room.state.bracket.rounds[0].heats[0];
    const [c, d] = [...heat2.playerIds];
    const run2 = env2.game._runWave(0, [heat2], false);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS);
    env2.game.onPlayerDropped(c);
    env2.room.state.players.delete(c);
    await run2;
    expect(heat2.advancingIds[0]).toBe(d);

    const env3 = await loaded(["p1", "p2"]);
    const heat3 = env3.room.state.bracket.rounds[0].heats[0];
    const [e, f] = [...heat3.playerIds];
    env3.room.state.players.delete(f);
    await env3.game._runWave(0, [heat3], false);
    expect(heat3.advancingIds[0]).toBe(e);
    expect(env3.game.liveHeats).toEqual([]);
    const walk = env3.broadcasts.find((m) => m.type === "hds_heat_result")!.payload;
    expect(walk.walkover).toBe(true);
    expect(env3.room.state.players.get(e).score).toBe(HEAT_WIN_POINTS);
  });

  it("skips with a notice when fewer than two players are left", async () => {
    vi.useFakeTimers();
    const env = createEnv(["p1"]);
    env.room.state.bracket = { totalWaves: 0, rounds: [] };
    const run = env.game.runRounds();
    await vi.advanceTimersByTimeAsync(600);
    expect(env.broadcasts.find((m) => m.type === "round_skipped")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(11_000);
    await run;
    expect(env.room.state.phase).toBe("scoreboard");
  });

  it("teardown mid-heat clears every timer and resolves the wave", async () => {
    vi.useFakeTimers();
    const env = await loaded(["p1", "p2"]);
    const heat = env.room.state.bracket.rounds[0].heats[0];
    const run = env.game._runWave(0, [heat], false);
    await vi.advanceTimersByTimeAsync(TO_SERVING_MS);
    env.game.teardown();
    await run;
    expect(env.game.endTimer).toBeNull();
    expect(env.game.monitorInterval).toBeNull();
    expect(env.game.liveInterval).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });
});
