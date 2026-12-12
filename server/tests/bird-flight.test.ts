import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import BirdFlightGame, {
  FINAL_RESULTS_MS,
  FLAP_MIN_INTERVAL_MS,
  NAMED_MS,
  NAMING_MS,
  PREFLIGHT_MS,
  RESULTS_MS,
} from "../src/games/registry-35-bird-flight";
import {
  BIRD_R,
  CLEAR_START,
  GAP_END,
  GAP_SHIFT_PER_M,
  HALF_WIDTH,
  HIT_SPEED_FACTOR,
  INVULN_MS,
  NEST_BONUS,
  ROUND_WIN_BONUS,
  STEER_DEADZONE,
  STUN_MS,
  TAIL_SHARE,
  V_FLOOR,
  V_MAX,
  V_START,
  clampFlightSecs,
  combineWings,
  dedupeNames,
  flapPower,
  generateCourse,
  joinName,
  makeTeams,
  nestDistance,
  newBird,
  normalizeWord,
  rankFlights,
  rateFactor,
  steerInput,
  stepBird,
  suggestionsFor,
  type Bird,
  type Course,
  type WingInput,
} from "../src/games/registry-35-bird-flight/birdFlightLogic";
import { createReturningPlayerRoom, type FakeClient } from "./helpers/returningPlayerRoom";
import { PlayerState } from "../src/schema/PlayerState";

// ── Helpers ──────────────────────────────────────────────────────────────────

const DT = 0.04;

/** Fly a bird with constant wing powers for `secs` on a course. */
function fly(bird: Bird, L: number, R: number, secs: number, course: Course, startMs = 0) {
  const events = [];
  const steps = Math.round(secs / DT);
  for (let i = 0; i < steps; i++) {
    events.push(...stepBird(bird, L, R, DT, startMs + i * DT * 1000, course));
  }
  return events;
}

/** An empty, very long course. */
function openCourse(nest = 10_000): Course {
  return { seed: 0, halfWidth: HALF_WIDTH, nest, obstacles: [], rows: [] };
}

/** Wing powers that steer towards `target` (an autopilot, for course checks). */
function autopilot(bird: Bird, target: number): { L: number; R: number } {
  const err = target - bird.x;
  const wantVx = Math.max(-4, Math.min(4, err * 2.2));
  const need = Math.max(-1, Math.min(1, (3 * wantVx + 4 * (wantVx - bird.vx)) / 16));
  if (Math.abs(need) < 0.02) return { L: 1, R: 1 };
  const raw = Math.sign(need) * (STEER_DEADZONE + (1 - STEER_DEADZONE) * Math.abs(need));
  return raw > 0 ? { L: 1, R: 1 - raw } : { L: 1 + raw, R: 1 };
}

function seat(p: number, present = true, a = p, r = 2): WingInput {
  return { p, a, r, present };
}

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
    motionPermission: "granted",
  };
}

function createRoomStub(playerIds: string[], opts: { rounds?: number; time?: number; practice?: boolean } = {}) {
  const players = new Map(playerIds.map((id, i) => [id, createPlayer(id, `Player ${i + 1}`)]));
  const clients = [...playerIds, "tv"].map((id) => ({ sessionId: id, send: vi.fn() }));
  return {
    state: {
      phase: "lobby",
      roomCode: "BIRD",
      selectedGame: "registry-35-bird-flight",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 0,
      isPracticeRound: false,
      roundDurationSecs: 45,
      gameConfig: {
        roundCount: opts.rounds ?? 2,
        timeLimitSecs: opts.time ?? 30,
        practiceRoundEnabled: opts.practice ?? false,
        matchMode: "ffa",
        gameMode: "",
      },
      players,
    },
    broadcast: vi.fn(),
    clients,
    getViewScreenSessionIds: () => new Set(["tv"]),
  } as any;
}

function client(room: any, id: string) {
  return room.clients.find((c: { sessionId: string }) => c.sessionId === id);
}

function broadcasts(room: any, type: string): any[] {
  return room.broadcast.mock.calls.filter(([t]: [string]) => t === type).map(([, p]: [string, any]) => p);
}

function sent(c: any, type: string): any[] {
  return c.send.mock.calls.filter(([t]: [string]) => t === type).map(([, p]: [string, any]) => p);
}

function lastTeams(room: any) {
  return broadcasts(room, "bird_teams").at(-1).teams as Array<{
    id: number;
    name: string;
    words: { first: string; middle: string; last: string };
    members: { id: string; role: string }[];
    locks: string[];
  }>;
}

/** Start a game and get through the instructions into naming. */
async function startToNaming(game: any, room: any) {
  const run = game.start();
  await vi.advanceTimersByTimeAsync(10);
  for (const p of room.state.players.values()) p.isReady = true;
  await vi.advanceTimersByTimeAsync(1000);
  // Wrapped: an async function returning a promise would adopt (await) it.
  return { run };
}

// ── Pairing ──────────────────────────────────────────────────────────────────

describe("makeTeams", () => {
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

  it("pairs an even count into left/right wings", () => {
    const teams = makeTeams(ids(4), 7);
    expect(teams).toHaveLength(2);
    for (const t of teams) expect(t.map((s) => s.role)).toEqual(["left", "right"]);
    expect(new Set(teams.flat().map((s) => s.id)).size).toBe(4);
  });

  it("makes one trio (with a tail) for an odd count", () => {
    const teams = makeTeams(ids(5), 7);
    expect(teams).toHaveLength(2);
    expect(teams.map((t) => t.length).sort()).toEqual([2, 3]);
    expect(teams.find((t) => t.length === 3)!.map((s) => s.role)).toEqual(["left", "right", "tail"]);
    expect(makeTeams(ids(3), 1)).toHaveLength(1);
  });

  it("fits 16 players into 8 teams and is seeded", () => {
    expect(makeTeams(ids(16), 3)).toHaveLength(8);
    expect(makeTeams(ids(15), 3)).toHaveLength(7);
    expect(makeTeams(ids(6), 42)).toEqual(makeTeams(ids(6), 42));
    expect(makeTeams(ids(6), 42)).not.toEqual(makeTeams(ids(6), 43));
  });
});

// ── Names ────────────────────────────────────────────────────────────────────

describe("team names", () => {
  it("accepts one 2–12 letter word and capitalises it", () => {
    expect(normalizeWord("thunder")).toBe("Thunder");
    expect(normalizeWord("  pigeons ")).toBe("Pigeons");
    expect(normalizeWord("O'Malley")).toBe("O'Malley");
    expect(normalizeWord("élan")).toBe("Élan");
    for (const bad of ["", "a", "two words", "abcdefghijklm", "x1", 42, null, "<b>", "-dash"]) {
      expect(normalizeWord(bad), String(bad)).toBeNull();
    }
  });

  it("joins words and de-duplicates names", () => {
    expect(joinName({ first: "Thunder", middle: "", last: "Pigeons" })).toBe("Thunder Pigeons");
    expect(joinName({ first: "Thunder", middle: "Disco", last: "Pigeons" })).toBe("Thunder Disco Pigeons");
    expect(dedupeNames(["A B", "a b", "C", "A B"])).toEqual(["A B", "a b II", "C", "A B III"]);
  });

  it("suggests 8 seeded words from the right pool", () => {
    const left = suggestionsFor("left", 5);
    expect(left).toHaveLength(8);
    expect(suggestionsFor("left", 5)).toEqual(left);
    expect(suggestionsFor("right", 5).every((w) => w.endsWith("s"))).toBe(true);
    for (const w of [...left, ...suggestionsFor("right", 9), ...suggestionsFor("tail", 9)]) {
      expect(normalizeWord(w)).toBe(w);
    }
  });
});

// ── Course ───────────────────────────────────────────────────────────────────

describe("generateCourse", () => {
  it("maps the lobby time to a 30–90 s flight and places the nest at 70 % of a perfect flight", () => {
    expect(clampFlightSecs(10)).toBe(30);
    expect(clampFlightSecs(300)).toBe(90);
    expect(clampFlightSecs("x")).toBe(45);
    expect(nestDistance(45)).toBe(440);
    expect(nestDistance(30)).toBe(290);
  });

  it("is deterministic per seed, new per seed, sorted, with a clear start", () => {
    const a = generateCourse(123, 45);
    expect(generateCourse(123, 45)).toEqual(a);
    expect(generateCourse(124, 45).obstacles).not.toEqual(a.obstacles);
    for (let i = 1; i < a.obstacles.length; i++) expect(a.obstacles[i].d).toBeGreaterThanOrEqual(a.obstacles[i - 1].d);
    expect(a.obstacles[0].d).toBeGreaterThan(CLEAR_START - 2);
    expect(a.obstacles.at(-1)!.d).toBeLessThan(a.nest - 5);
    expect(a.obstacles.length).toBeGreaterThan(30);
  });

  it("leaves every row an open gap that is reachable from the last one", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const course = generateCourse(seed * 7919, 30 + (seed % 4) * 20);
      let prev = { d: 0, centre: 0 };
      for (const row of course.rows) {
        expect(row.width).toBeGreaterThanOrEqual(GAP_END - 1e-9);
        expect(row.width).toBeGreaterThan(2 * BIRD_R);
        expect(Math.abs(row.centre) + row.width / 2).toBeLessThanOrEqual(HALF_WIDTH);
        expect(Math.abs(row.centre - prev.centre)).toBeLessThanOrEqual((row.d - prev.d) * GAP_SHIFT_PER_M + 0.3);
        for (const o of course.obstacles) {
          if (Math.abs(o.d - row.d) > 1.25) continue;
          expect(Math.abs(o.x - row.centre)).toBeGreaterThanOrEqual(row.width / 2 + o.r - 1e-6);
        }
        prev = row;
      }
    }
  });

  it("an autopilot at full power reaches the nest in time with few bonks", () => {
    for (const seed of [11, 222, 3333, 44444, 555555]) {
      for (const secs of [30, 45, 90]) {
        const course = generateCourse(seed, secs);
        const bird = newBird();
        let ms = 0;
        while (!bird.nested && ms < secs * 1000) {
          const next = course.rows.find((r) => r.d > bird.d - 3) ?? { centre: 0 };
          const { L, R } = autopilot(bird, next.centre);
          stepBird(bird, L, R, DT, ms, course);
          ms += DT * 1000;
        }
        expect(bird.nested, `seed ${seed}, ${secs}s: ${bird.d.toFixed(0)}/${course.nest} m, ${bird.collisions} bonks`).toBe(true);
        expect(bird.collisions, `seed ${seed}, ${secs}s`).toBeLessThanOrEqual(2);
      }
    }
  });
});

// ── Flap power and wings ─────────────────────────────────────────────────────

describe("flap power", () => {
  it("is zero at rest and full for big flaps at about 2 Hz", () => {
    expect(flapPower(0, 0)).toBe(0);
    expect(flapPower(0, 2)).toBe(0);
    expect(flapPower(1, 0)).toBe(0);
    expect(flapPower(1, 2)).toBe(1);
    expect(flapPower(0.5, 2)).toBe(0.5);
    expect(flapPower(1, 0.9)).toBeCloseTo(0.5);
    expect(flapPower(Number.NaN, 2)).toBe(0);
  });

  it("counts wrist-shake rates for less", () => {
    expect(rateFactor(3)).toBe(1);
    expect(rateFactor(5)).toBeLessThan(0.7);
    expect(rateFactor(20)).toBe(0.4);
  });
});

describe("combineWings", () => {
  it("passes a pair straight through", () => {
    const w = combineWings(seat(0.8), seat(0.3), null);
    expect(w.L).toBe(0.8);
    expect(w.R).toBe(0.3);
    expect(w.hasTail).toBe(false);
  });

  it("adds the tail's share to the weaker wing", () => {
    const w = combineWings(seat(0.3), seat(0.8), seat(0.5));
    expect(w.L).toBeCloseTo(0.3 + 0.5 * TAIL_SHARE);
    expect(w.R).toBe(0.8);
    const capped = combineWings(seat(0.9), seat(0.95), seat(1));
    expect(capped.L).toBe(1);
  });

  it("lets the tail take an empty wing, else mirrors the partner", () => {
    const tailTakes = combineWings(seat(0.7, false), seat(0.6), seat(0.4));
    expect(tailTakes.leftEmpty).toBe(true);
    expect(tailTakes.L).toBe(0.4);
    expect(tailTakes.tp).toBe(0);
    const mirror = combineWings(seat(0.7), null, null);
    expect(mirror.rightEmpty).toBe(true);
    expect(mirror.R).toBe(0.7);
    const nobody = combineWings(null, null, null);
    expect(nobody.L + nobody.R).toBe(0);
  });
});

// ── Physics ──────────────────────────────────────────────────────────────────

describe("stepBird", () => {
  it("full even flapping heads for top speed and flies straight", () => {
    const bird = newBird();
    fly(bird, 1, 1, 12, openCourse());
    expect(bird.v).toBeGreaterThan(V_MAX * 0.95);
    expect(bird.v).toBeLessThanOrEqual(V_MAX);
    expect(Math.abs(bird.x)).toBeLessThan(1e-9);
  });

  it("gliding slowly loses speed down to the floor", () => {
    const bird = newBird();
    bird.v = V_MAX;
    fly(bird, 0, 0, 1, openCourse());
    expect(bird.v).toBeGreaterThan(V_MAX * 0.6);
    expect(bird.v).toBeLessThan(V_MAX * 0.75);
    fly(bird, 0, 0, 30, openCourse());
    expect(bird.v).toBe(V_FLOOR);
  });

  it("a stronger left flap pushes the bird right, and vice versa", () => {
    const right = newBird();
    fly(right, 1, 0.4, 1, openCourse());
    expect(right.x).toBeGreaterThan(1);
    const left = newBird();
    fly(left, 0.4, 1, 1, openCourse());
    expect(left.x).toBeLessThan(-1);
  });

  it("ignores small imbalances (dead zone)", () => {
    expect(steerInput(0.6, 0.55)).toBe(0);
    expect(steerInput(1, 0)).toBe(1);
    const bird = newBird();
    fly(bird, 0.9, 0.82, 3, openCourse());
    expect(bird.x).toBe(0);
  });

  it("the hedges keep the bird on the course without a penalty", () => {
    const bird = newBird();
    fly(bird, 1, 0, 4, openCourse());
    expect(bird.x).toBeLessThanOrEqual(HALF_WIDTH - BIRD_R);
    expect(bird.collisions).toBe(0);
  });

  it("a collision counts once, slows, stuns and grants invulnerability", () => {
    const course: Course = {
      ...openCourse(),
      obstacles: [{ x: 0, d: 8, r: 1, kind: 0 }, { x: 0.3, d: 10.5, r: 1, kind: 0 }],
    };
    const bird = newBird();
    bird.v = 10;
    const events = fly(bird, 1, 1, 1.6, course);
    const hits = events.filter((e) => e.type === "hit");
    expect(hits).toHaveLength(1);
    expect(bird.collisions).toBe(1);
    expect(bird.stunUntil - bird.invulnUntil).toBe(STUN_MS - INVULN_MS);
    // Knocked sideways, off the obstacle line, and well under the old speed.
    expect(Math.abs(bird.x)).toBeGreaterThan(0.5);
    const fresh = newBird();
    fresh.v = 10;
    fly(fresh, 1, 1, 1.6, openCourse());
    expect(bird.d).toBeLessThan(fresh.d - 4);
    expect(HIT_SPEED_FACTOR).toBeLessThan(0.5);
  });

  it("stops in the nest", () => {
    const bird = newBird();
    const events = fly(bird, 1, 1, 30, openCourse(100));
    expect(events.filter((e) => e.type === "nest")).toHaveLength(1);
    expect(bird.nested).toBe(true);
    expect(bird.d).toBe(100);
    expect(bird.nestMs).toBeGreaterThan(0);
  });

  it("takes off at V_START", () => {
    expect(newBird().v).toBe(V_START);
  });
});

// ── Ranking ──────────────────────────────────────────────────────────────────

describe("rankFlights", () => {
  it("scores metres, the nest bonus and the round win; ties go to fewer collisions", () => {
    const ranked = rankFlights(
      [
        { teamId: 0, distance: 312.7, collisions: 1, nested: false, nestMs: 0 },
        { teamId: 1, distance: 440, collisions: 3, nested: true, nestMs: 40_000 },
        { teamId: 2, distance: 440, collisions: 1, nested: true, nestMs: 42_000 },
        { teamId: 3, distance: 312.2, collisions: 0, nested: false, nestMs: 0 },
      ],
      440,
    );
    expect(ranked.map((r) => r.teamId)).toEqual([2, 1, 3, 0]);
    expect(ranked.map((r) => r.place)).toEqual([1, 2, 3, 4]);
    expect(ranked[0].points).toBe(440 + NEST_BONUS + ROUND_WIN_BONUS);
    expect(ranked[1].points).toBe(440 + NEST_BONUS);
    expect(ranked[2].points).toBe(312);
  });

  it("shares a place when fully tied, and gives a lone team no win bonus", () => {
    const tied = rankFlights(
      [
        { teamId: 0, distance: 200.4, collisions: 2, nested: false, nestMs: 0 },
        { teamId: 1, distance: 200.9, collisions: 2, nested: false, nestMs: 0 },
      ],
      440,
    );
    expect(tied.map((r) => r.place)).toEqual([1, 1]);
    expect(tied.every((r) => r.points === 200 + ROUND_WIN_BONUS)).toBe(true);
    expect(rankFlights([{ teamId: 0, distance: 100, collisions: 0, nested: false, nestMs: 0 }], 440)[0].points).toBe(100);
  });
});

// ── The game ─────────────────────────────────────────────────────────────────

describe("BirdFlightGame", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("declares the lobby metadata", () => {
    expect(BirdFlightGame.requiresTV).toBe(true);
    expect(BirdFlightGame.requiresSameRoom).toBe(true);
    expect(BirdFlightGame.activityLevel).toBe("full");
    expect(BirdFlightGame.minPlayers).toBe(2);
    expect(BirdFlightGame.maxPlayers).toBe(16);
    expect(BirdFlightGame.defaultTimeLimitSecs).toBe(45);
  });

  it("names teams live, ends naming once everyone locks in, and fills missing words", async () => {
    const room = createRoomStub(["a", "b", "c", "d", "e"]);
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);

    expect(room.state.phase).toBe("in_round");
    expect(broadcasts(room, "bird_phase").at(-1).phase).toBe("naming");
    const teams = lastTeams(room);
    expect(teams).toHaveLength(2);
    const trio = teams.find((t) => t.members.length === 3)!;
    const pair = teams.find((t) => t.members.length === 2)!;
    const id = (t: typeof trio, role: string) => t.members.find((m) => m.role === role)!.id;
    // Every phone got its role and suggestions.
    for (const t of teams) {
      for (const m of t.members) {
        const you = sent(client(room, m.id), "bird_you").at(-1);
        expect(you.role).toBe(m.role);
        expect(you.suggestions).toHaveLength(8);
      }
    }

    game.handleInput(client(room, id(trio, "left")), { action: "name_word", word: "thunder" });
    game.handleInput(client(room, id(trio, "right")), { action: "name_word", word: "Pigeons" });
    game.handleInput(client(room, id(trio, "tail")), { action: "name_word", word: "disco" });
    expect(lastTeams(room).find((t) => t.id === trio.id)!.name).toBe("Thunder Disco Pigeons");
    // Bad words and wrong-slot tricks are ignored.
    game.handleInput(client(room, id(trio, "left")), { action: "name_word", word: "two words" });
    game.handleInput(client(room, id(trio, "left")), { action: "name_word", word: { toString: "x" } });
    expect(lastTeams(room).find((t) => t.id === trio.id)!.words.first).toBe("Thunder");
    // The tail may drop the middle word.
    game.handleInput(client(room, id(trio, "tail")), { action: "name_word", word: "" });
    expect(lastTeams(room).find((t) => t.id === trio.id)!.name).toBe("Thunder Pigeons");
    // Wings may not send an empty word.
    game.handleInput(client(room, id(trio, "left")), { action: "name_word", word: "" });
    expect(lastTeams(room).find((t) => t.id === trio.id)!.words.first).toBe("Thunder");

    // Locks; a word change clears the team's locks.
    for (const m of trio.members) game.handleInput(client(room, m.id), { action: "name_lock", locked: true });
    expect(lastTeams(room).find((t) => t.id === trio.id)!.locks).toHaveLength(3);
    game.handleInput(client(room, id(trio, "tail")), { action: "name_word", word: "Jazz" });
    expect(lastTeams(room).find((t) => t.id === trio.id)!.locks).toHaveLength(0);
    for (const m of trio.members) game.handleInput(client(room, m.id), { action: "name_lock", locked: true });

    // The pair locks without picking: their first suggestions are used.
    for (const m of pair.members) game.handleInput(client(room, m.id), { action: "name_lock", locked: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(broadcasts(room, "bird_phase").at(-1).phase).toBe("named");
    const named = lastTeams(room).find((t) => t.id === pair.id)!;
    const leftSugg = sent(client(room, id(pair, "left")), "bird_you").at(-1).suggestions[0];
    const rightSugg = sent(client(room, id(pair, "right")), "bird_you").at(-1).suggestions[0];
    expect(named.name).toBe(`${leftSugg} ${rightSugg}`);
    expect(lastTeams(room).find((t) => t.id === trio.id)!.name).toBe("Thunder Jazz Pigeons");

    // Names can't change after naming.
    game.handleInput(client(room, id(trio, "left")), { action: "name_word", word: "Sneaky" });
    expect(lastTeams(room).find((t) => t.id === trio.id)!.words.first).toBe("Thunder");
    game.teardown();
  });

  it("naming times out and auto-fills every wing", async () => {
    const room = createRoomStub(["a", "b"]);
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);
    await vi.advanceTimersByTimeAsync(NAMING_MS + 500);
    expect(broadcasts(room, "bird_phase").at(-1).phase).toBe("named");
    const team = lastTeams(room)[0];
    expect(team.words.first).not.toBe("");
    expect(team.words.last).not.toBe("");
    game.teardown();
  });

  it("gives duplicate names a suffix", async () => {
    const room = createRoomStub(["a", "b", "c", "d"]);
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);
    const teams = lastTeams(room);
    for (const t of teams) {
      for (const m of t.members) {
        game.handleInput(client(room, m.id), { action: "name_word", word: m.role === "left" ? "Mighty" : "Ducks" });
      }
    }
    // Locks after the words: a word change unlocks the team.
    for (const t of teams) for (const m of t.members) game.handleInput(client(room, m.id), { action: "name_lock", locked: true });
    await vi.advanceTimersByTimeAsync(300);
    expect(lastTeams(room).map((t) => t.name).sort()).toEqual(["Mighty Ducks", "Mighty Ducks II"]);
    game.teardown();
  });

  it("plays a whole game: flights, bonks buzz the team, results and shared team points", async () => {
    const room = createRoomStub(["a", "b", "c", "d"], { rounds: 2, time: 30 });
    const game = new BirdFlightGame(room) as any;
    const { run } = await startToNaming(game, room);
    for (const t of lastTeams(room)) for (const m of t.members) game.handleInput(client(room, m.id), { action: "name_lock" });
    await vi.advanceTimersByTimeAsync(300 + NAMED_MS);
    expect(room.state.phase).toBe("countdown");
    const teamsBefore = broadcasts(room, "bird_teams").length;
    await vi.advanceTimersByTimeAsync(3000 + 500 + 10);
    expect(room.state.phase).toBe("in_round");
    expect(broadcasts(room, "bird_phase").at(-1).phase).toBe("preflight");
    // The TV remounted after the countdown and can't ask: the teams go out again.
    expect(broadcasts(room, "bird_teams").length).toBe(teamsBefore + 1);
    const course = sent(client(room, "tv"), "bird_course").at(-1);
    expect(course.nest).toBe(nestDistance(30));
    expect(course.obstacles.length).toBeGreaterThan(10);
    // The course goes to the TV only.
    expect(sent(client(room, "a"), "bird_course")).toHaveLength(0);

    const [t0, t1] = lastTeams(room);
    // Team 0 flaps hard and evenly; team 1 only flaps one wing a little.
    const flapAll = () => {
      for (const m of t0.members) game.handleInput(client(room, m.id), { action: "flap", a: 1, r: 2, m: "motion" });
      const lone = t1.members.find((m) => m.role === "left")!;
      game.handleInput(client(room, lone.id), { action: "flap", a: 0.4, r: 2, m: "tap" });
    };
    // Wings respond in preflight already (the TV shows them) while the bird waits.
    for (let i = 0; i < 10; i++) {
      flapAll();
      await vi.advanceTimersByTimeAsync(100);
    }
    const preTick = sent(client(room, "tv"), "bird_tick").at(-1);
    const preRow = preTick.b.find((row: number[]) => row[0] === t0.id);
    expect(preRow[5]).toBeGreaterThan(50); // left power
    expect(preRow[2]).toBe(0); // not moved yet
    await vi.advanceTimersByTimeAsync(PREFLIGHT_MS - 1000);
    expect(broadcasts(room, "bird_phase").at(-1).phase).toBe("flight");

    for (let i = 0; i < 300; i++) {
      flapAll();
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(broadcasts(room, "bird_phase").at(-1).phase).toBe("results");
    const results = broadcasts(room, "bird_results").at(-1);
    expect(results.practice).toBe(false);
    expect(results.final).toBe(false);
    expect(results.ranking).toHaveLength(2);
    const r0 = results.ranking.find((r: any) => r.teamId === t0.id);
    const r1 = results.ranking.find((r: any) => r.teamId === t1.id);
    expect(r0.distance).toBeGreaterThan(r1.distance);
    expect(r0.place).toBe(1);
    // Team 1's lopsided bird scraped the hedge; any bonk went to everyone with its team id.
    for (const bonk of broadcasts(room, "bird_bonk")) expect([t0.id, t1.id]).toContain(bonk.teamId);

    // Scores land after the results; both partners get the team's points.
    await vi.advanceTimersByTimeAsync(RESULTS_MS + 10);
    expect(room.state.phase).toBe("round_end");
    for (const m of t0.members) expect(room.state.players.get(m.id).score).toBe(r0.points);
    for (const m of t1.members) expect(room.state.players.get(m.id).score).toBe(r1.points);

    // Round 2 is a new course and the last round.
    await vi.advanceTimersByTimeAsync(4000 + 3000 + 500 + 10);
    const course2 = sent(client(room, "tv"), "bird_course").at(-1);
    expect(course2.obstacles).not.toEqual(course.obstacles);
    await vi.advanceTimersByTimeAsync(PREFLIGHT_MS + 30_000 + 200);
    const final = broadcasts(room, "bird_results").at(-1);
    expect(final.final).toBe(true);
    expect(final.totals[0].total).toBeGreaterThanOrEqual(final.totals[1].total);
    await vi.advanceTimersByTimeAsync(FINAL_RESULTS_MS + 4000 + 6000 + 100);
    await run;
    expect(room.state.phase).toBe("game_over");
  });

  it("ends a flight early once every bird is in the nest", async () => {
    const room = createRoomStub(["a", "b"], { rounds: 1, time: 30 });
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);
    await vi.advanceTimersByTimeAsync(NAMING_MS + NAMED_MS + 3500 + 100);
    expect(broadcasts(room, "bird_phase").at(-1).phase).toBe("preflight");
    await vi.advanceTimersByTimeAsync(PREFLIGHT_MS);
    // Put the bird just short of the nest and let it fly in.
    const bird = game.birds.get(0);
    bird.d = game.course.nest - 1;
    game.course.obstacles = [];
    await vi.advanceTimersByTimeAsync(400);
    expect(broadcasts(room, "bird_nest")).toEqual([expect.objectContaining({ teamId: 0, order: 1 })]);
    await vi.advanceTimersByTimeAsync(2000);
    expect(broadcasts(room, "bird_phase").at(-1).phase).toBe("results");
    const ranking = broadcasts(room, "bird_results").at(-1).ranking;
    expect(ranking[0].nested).toBe(true);
    expect(ranking[0].points).toBe(game.course.nest + NEST_BONUS);
    game.teardown();
  });

  it("validates and rate-limits flaps", async () => {
    const room = createRoomStub(["a", "b"], { rounds: 1 });
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);
    // Not accepted during naming.
    game.handleInput(client(room, "a"), { action: "flap", a: 1, r: 2 });
    expect(game.inputs.size).toBe(0);
    await vi.advanceTimersByTimeAsync(NAMING_MS + NAMED_MS + 3500 + 100);
    game.handleInput(client(room, "a"), { action: "flap", a: 5, r: 99, m: "rocket" });
    expect(game.inputs.get("a")).toMatchObject({ a: 1, r: 6, m: "motion" });
    game.handleInput(client(room, "a"), { action: "flap", a: 0.2, r: 1 });
    expect(game.inputs.get("a").a).toBe(1); // too soon: dropped
    await vi.advanceTimersByTimeAsync(FLAP_MIN_INTERVAL_MS);
    game.handleInput(client(room, "a"), { action: "flap", a: 0.2, r: 1, m: "tap" });
    expect(game.inputs.get("a")).toMatchObject({ a: 0.2, r: 1, m: "tap" });
    for (const bad of [{ a: "1", r: 2 }, { a: Number.NaN, r: 2 }, { a: 1 }, null, "flap"]) {
      await vi.advanceTimersByTimeAsync(FLAP_MIN_INTERVAL_MS);
      game.handleInput(client(room, "a"), bad === null || typeof bad === "string" ? bad : { action: "flap", ...bad });
    }
    expect(game.inputs.get("a")).toMatchObject({ a: 0.2, r: 1 });
    // Strangers are ignored.
    game.handleInput({ sessionId: "zz", send: vi.fn() }, { action: "flap", a: 1, r: 2 });
    expect(game.inputs.has("zz")).toBe(false);
    game.teardown();
  });

  it("practice rounds score nothing", async () => {
    const room = createRoomStub(["a", "b"], { rounds: 1, time: 30, practice: true });
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);
    await vi.advanceTimersByTimeAsync(NAMING_MS + NAMED_MS + 3500 + 100 + PREFLIGHT_MS);
    expect(room.state.isPracticeRound).toBe(true);
    for (let i = 0; i < 310; i++) {
      game.handleInput(client(room, "a"), { action: "flap", a: 1, r: 2 });
      game.handleInput(client(room, "b"), { action: "flap", a: 1, r: 2 });
      await vi.advanceTimersByTimeAsync(100);
    }
    const res = broadcasts(room, "bird_results").at(-1);
    expect(res.practice).toBe(true);
    expect(res.ranking[0].points).toBe(0);
    await vi.advanceTimersByTimeAsync(RESULTS_MS + 100);
    expect(room.state.players.get("a").score).toBe(0);
    game.teardown();
  });

  it("migrates a reconnecting player and resyncs phones and TVs", async () => {
    const room = createRoomStub(["a", "b", "c"], { rounds: 1, time: 30 });
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);
    const team = lastTeams(room)[0];
    const left = team.members.find((m) => m.role === "left")!.id;
    game.handleInput(client(room, left), { action: "name_word", word: "Rocket" });
    game.handleInput(client(room, left), { action: "name_lock" });

    // Reconnect during naming: membership, lock and suggestions move.
    room.state.players.set("new", { ...room.state.players.get(left), id: "new" });
    room.state.players.delete(left);
    const newClient = { sessionId: "new", send: vi.fn() };
    room.clients.push(newClient);
    game.onPlayerReconnected(left, "new", newClient);
    game.sendRoundStateSync(newClient);
    const you = sent(newClient, "bird_you").at(-1);
    expect(you.role).toBe("left");
    expect(you.suggestions).toHaveLength(8);
    expect(sent(newClient, "bird_teams").at(-1).teams[0].locks).toContain("new");
    expect(sent(newClient, "bird_phase").at(-1).phase).toBe("naming");

    // During the flight the TV gets the course and a tick snapshot.
    await vi.advanceTimersByTimeAsync(NAMING_MS + NAMED_MS + 3500 + 100 + PREFLIGHT_MS + 200);
    game.handleInput(newClient, { action: "flap", a: 1, r: 2 });
    expect(game.inputs.has("new")).toBe(true);
    const tv = client(room, "tv");
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(sent(tv, "bird_course")).toHaveLength(1);
    expect(sent(tv, "bird_tick")).toHaveLength(1);
    expect(sent(tv, "bird_you")).toHaveLength(0);
    expect(sent(tv, "bird_phase")[0].phase).toBe("flight");
    game.teardown();
  });

  it("a trio's tail takes over a dropped wing", async () => {
    const room = createRoomStub(["a", "b", "c"], { rounds: 1 });
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);
    const team = lastTeams(room)[0];
    const right = team.members.find((m) => m.role === "right")!.id;
    const tail = team.members.find((m) => m.role === "tail")!.id;
    game.handleInput(client(room, tail), { action: "name_word", word: "Disco" });
    room.state.players.delete(right);
    game.onPlayerDropped(right);
    const after = lastTeams(room)[0];
    expect(after.members).toEqual(expect.arrayContaining([{ id: tail, role: "right" }]));
    expect(after.members).toHaveLength(2);
    // The tail's middle word becomes the missing last word; it gets right-wing suggestions.
    expect(after.words.last).toBe("Disco");
    expect(sent(client(room, tail), "bird_you").at(-1).role).toBe("right");
    game.teardown();
  });

  it("a pair's missing wing mirrors the partner so the bird flies straight", async () => {
    const room = createRoomStub(["a", "b"], { rounds: 1, time: 30 });
    const game = new BirdFlightGame(room) as any;
    await startToNaming(game, room);
    await vi.advanceTimersByTimeAsync(NAMING_MS + NAMED_MS + 3500 + 100 + PREFLIGHT_MS);
    const team = lastTeams(room)[0];
    const right = team.members.find((m) => m.role === "right")!.id;
    const left = team.members.find((m) => m.role === "left")!.id;
    game.course.obstacles = [];
    const p = room.state.players.get(right);
    p.isConnected = false;
    p.disconnectedAt = Date.now();
    for (let i = 0; i < 80; i++) {
      game.handleInput(client(room, left), { action: "flap", a: 1, r: 2 });
      await vi.advanceTimersByTimeAsync(100);
    }
    const bird = game.birds.get(team.id);
    expect(game.wings.get(team.id).rightEmpty).toBe(true);
    expect(bird.v).toBeGreaterThan(10);
    // It drifted right while the partner was "away" (< 3 s), then flew straight.
    expect(Math.abs(bird.vx)).toBeLessThan(0.5);
    game.teardown();
  });
});

describe("BirdFlightGame: a player back after a drop (RES-02)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Players joined, birds paired and named; the first round is next. */
  async function namedGame(names: string[]) {
    const env = createReturningPlayerRoom("BIRD");
    names.forEach((name, i) => env.join(`p${i + 1}`, name));
    env.state.gameConfig.timeLimitSecs = 30;
    env.state.gameConfig.roundCount = 2;
    const game = env.startGame(new BirdFlightGame(env.room) as any);
    await game.onLoad();
    game.namingDone = true;
    env.state.phase = "round_end";
    return { ...env, game };
  }

  const flap = { action: "flap", a: 0.8, r: 2, m: "tap" };
  const lastOf = (c: FakeClient, type: string) => [...c.sent].reverse().find((m) => m.type === type)?.payload;

  it("flies their bird again, in their own seat, from the next round", async () => {
    const env = await namedGame(["Alex", "Blair", "Casey", "Drew"]);
    const { game, state } = env;
    const bird = game.teams[0];
    const wing = bird.members.find((m: any) => m.role === "right");
    const name = state.players.get(wing.id)!.name;

    void game._runConfiguredRound(1, 1, true);
    await vi.advanceTimersByTimeAsync(3_600 + PREFLIGHT_MS + 1_000); // mid-flight
    env.dropPastGrace(wing.id);
    expect(bird.members.map((m: any) => m.id)).not.toContain(wing.id);

    env.join("back", name);
    const back = state.players.get("back")!;
    expect(back.sittingOut).toBe(true);
    const handleInput = vi.spyOn(game, "handleInput");
    env.input("back", flap);
    expect(handleInput).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(30_000 + RESULTS_MS + 4_000); // round 1 ends
    void game._runConfiguredRound(2, 2, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(back.sittingOut).toBe(false);
    expect(bird.members).toContainEqual({ id: "back", role: "right" });

    await vi.advanceTimersByTimeAsync(3_600); // preflight: wings respond
    env.input("back", flap);
    expect(game.inputs.has("back")).toBe(true);
    game.sendRoundStateSync(env.client("back"));
    expect(lastOf(env.client("back"), "bird_you")).toMatchObject({ teamId: bird.id, role: "right" });
    game.teardown();
  });

  it("takes the tail when a trio's tail has taken their wing", async () => {
    const env = await namedGame(["Alex", "Blair", "Casey", "Drew", "Ellis"]);
    const { game, state } = env;
    const trio = game.teams.find((t: any) => t.members.length === 3);
    const wing = trio.members.find((m: any) => m.role === "left");
    const tail = trio.members.find((m: any) => m.role === "tail");

    const name = state.players.get(wing.id)!.name;
    env.dropPastGrace(wing.id);
    expect(tail.role).toBe("left");
    env.join("back", name);
    game.clearSittingOut();
    expect(state.players.get("back")!.sittingOut).toBe(false);
    expect(trio.members).toContainEqual({ id: "back", role: "tail" });
    expect(trio.members.filter((m: any) => m.role === "left")).toEqual([{ id: tail.id, role: "left" }]);
  });

  it("a returner who never had a seat in this game keeps watching", async () => {
    const env = await namedGame(["Alex", "Blair", "Casey", "Drew"]);
    const { game, state } = env;
    const stranger = new PlayerState();
    stranger.id = "p9";
    stranger.name = "Harper";
    stranger.isConnected = true;
    stranger.sittingOut = true;
    state.players.set("p9", stranger);
    game.onPlayerReturned("old-game-id", "p9");

    game.clearSittingOut();
    expect(stranger.sittingOut).toBe(true);
    expect(game.teams.some((t: any) => t.members.some((m: any) => m.id === "p9"))).toBe(false);
  });
});
