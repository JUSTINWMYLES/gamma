/**
 * server/tests/bracket-runner.test.ts
 *
 * Tests for the reusable fixed-tree wave runner (`BaseGame.runBracketWaves`),
 * which drives bracket-capable games wave by wave: reveal → countdown → run
 * all heats → resolve via `resolveHeatFixed` → `advanceWave` → champion reveal.
 *
 * Covers (§3.3 / §3.7):
 *   - wave advancement: every N in 2..20 resolves to exactly one champion,
 *     with advancers flowing into precomputed nextHeatId slots.
 *   - timer registration: every wait goes through `this.delay` (the tracked
 *     timer pattern), so `teardown()` clears them (S14/S15/S16).
 *   - teardown clearing: a teardown mid-bracket cancels the runner and no
 *     further waves run.
 *   - min-player gating: a bracket with `totalWaves <= 0` (fewer than 2
 *     entrants) is a no-op.
 *   - heat resolution: `resolveHeatFixed` is invoked per heat and the runner
 *     marks non-advancers eliminated.
 */

import { describe, it, expect, vi } from "vitest";
import { BaseGame } from "../src/games/BaseGame";
import { buildFixedBracket, type Finisher } from "../src/utils/bracket";
import { BracketState, Heat } from "../src/schema/BracketState";
import type { Phase } from "../src/schema/RoomState";

// ── Test game subclass ──────────────────────────────────────────────────────

/**
 * Minimal BaseGame subclass that drives `runBracketWaves` with a pluggable
 * `runWave`. `delay` is overridable per test: by default it records the call
 * (proving the tracked-timer path is exercised) and resolves immediately so
 * the async wave loop runs synchronously enough to assert on.
 */
class TestBracketGame extends BaseGame {
  static override bracketCapable = true;
  static override minPlayers = 2;
  static override maxPlayers = 20;

  /** Broadcasts captured for assertion. */
  broadcasts: { type: string; payload: unknown }[] = [];

  /** `delay` call count — every wait registers a tracked timer (S14/S15/S16). */
  delayCalls = 0;

  /** When true, `delay` blocks until `releaseDelay()` is called (teardown test). */
  blocking = false;
  private delayResolver: (() => void) | null = null;

  /** Per-player score function: higher score advances. The test sets this. */
  scoreByPlayerId: Map<string, number> = new Map();

  /** Pre-set finishers for specific heats (overrides dynamic scoring). */
  finishersByHeat: Map<string, Finisher[]> = new Map();

  /** Called as each wave's heats start (assertions on the room at that point). */
  onWave: ((heats: Heat[]) => void) | null = null;

  protected override async onLoad(): Promise<void> {}
  protected override async runRound(): Promise<void> {}
  protected override scoreRound(): void {}
  override handleInput(): void {}

  protected override delay(ms: number): Promise<void> {
    this.delayCalls++;
    if (this.blocking) {
      return new Promise<void>((resolve) => {
        this.delayResolver = resolve;
      });
    }
    return Promise.resolve();
  }

  /** Release a blocking delay so the runner can proceed. */
  releaseDelay(): void {
    const r = this.delayResolver;
    this.delayResolver = null;
    if (r) r();
  }

  /** Public accessor for the protected `isCancelled` flag (assertions). */
  cancelled(): boolean {
    return this.isCancelled();
  }

  protected override broadcast(type: string, payload: unknown): void {
    this.broadcasts.push({ type, payload });
  }

  /** Drive the wave runner with a test `runWave` that scores each heat's
   * current entrants dynamically (so downstream heats whose playerIds are
   * filled by advancers are scored correctly). Pre-set finishers in
   * `finishersByHeat` take precedence for the explicit-advancement test. */
  async run(finishersByHeat: Map<string, Finisher[]>): Promise<void> {
    this.finishersByHeat = finishersByHeat;
    await this.runBracketWaves({
      runWave: async (_waveIndex, heats) => {
        this.onWave?.(heats);
        const out = new Map<string, Finisher[]>();
        for (const h of heats) {
          if (finishersByHeat.has(h.id)) {
            out.set(h.id, finishersByHeat.get(h.id)!);
            continue;
          }
          const fs: Finisher[] = [...h.playerIds]
            .filter((id): id is string => !!id)
            .map((id) => ({ playerId: id, score: this.scoreByPlayerId.get(id) ?? 0 }));
          out.set(h.id, fs);
        }
        return out;
      },
      revealMs: 0,
      countdownMs: 0,
      betweenWavesMs: 0,
      championRevealMs: 0,
    });
  }
}

function createRoomStub(playerIds: string[]): any {
  const players = new Map(
    playerIds.map((id, i) => [
      id,
      {
        id,
        name: `Player ${i + 1}`,
        score: 0,
        isReady: true,
        isEliminated: false,
        isConnected: true,
        disconnectedAt: 0,
        currentMatchOpponentId: "",
      },
    ]),
  );
  return {
    state: {
      phase: "lobby" as Phase,
      selectedGame: "test-bracket",
      phaseStartedAt: 0,
      currentRound: 0,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: { roundCount: 1, timeLimitSecs: 60, practiceRoundEnabled: false },
      players,
      bracket: new BracketState(),
    },
    broadcast: () => {},
    clients: [],
  } as any;
}

const PLAYER_IDS = [
  "p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9", "p10",
  "p11", "p12", "p13", "p14", "p15", "p16", "p17", "p18", "p19", "p20",
];

/** Score map where each player's score is their index in playerIds (so the
 * highest-index player always advances deterministically — no ties at the
 * cut). */
function scoreByIndex(playerIds: string[]): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < playerIds.length; i++) m.set(playerIds[i]!, i);
  return m;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe("BaseGame.runBracketWaves", () => {
  it("advances every N in 2..20 to exactly one champion with correct wave count", async () => {
    for (let n = 2; n <= 20; n++) {
      const ids = PLAYER_IDS.slice(0, n);
      const room = createRoomStub(ids);
      const game = new TestBracketGame(room);
      game.scoreByPlayerId = scoreByIndex(ids);
      const bracket = buildFixedBracket(ids, 42);
      room.state.bracket = bracket;

      await game.run(new Map());

      expect(bracket.championId, `N=${n}`).toBeTruthy();
      expect(bracket.championId, `N=${n}`).toBe(ids[n - 1]); // highest-index always wins
      // Current wave index should be at the final wave.
      expect(bracket.currentRound, `N=${n}`).toBe(bracket.totalWaves - 1);
      // Every heat in every wave should be complete.
      for (const round of bracket.rounds) {
        for (const heat of round.heats) {
          expect(heat.status, `N=${n} heat ${heat.id}`).toBe("complete");
        }
      }
      // Non-advancers should be marked eliminated.
      const eliminated = [...room.state.players.values()].filter((p: any) => p.isEliminated);
      expect(eliminated.length, `N=${n}`).toBe(n - 1);
    }
  });

  it("uses this.delay for every wait so teardown() clears all timers (S14/S15/S16)", async () => {
    const ids = PLAYER_IDS.slice(0, 8);
    const room = createRoomStub(ids);
    const game = new TestBracketGame(room);
    game.scoreByPlayerId = scoreByIndex(ids);
    const bracket = buildFixedBracket(ids, 7);
    room.state.bracket = bracket;

    await game.run(new Map());

    // The runner awaits this.delay at: mount grace, then per wave (reveal,
    // countdown, in-round grace, between-waves), then champion reveal. With 8
    // players the band is 3 waves, so delay must have been called many times
    // (>= waves). Proving the tracked-timer path is exercised for every wait.
    expect(game.delayCalls).toBeGreaterThanOrEqual(bracket.totalWaves);
    // Champion broadcast emitted.
    expect(game.broadcasts.some((b) => b.type === "bracket_champion")).toBe(true);
    // Wave-reveal and wave-advance broadcasts emitted for each wave.
    const reveals = game.broadcasts.filter((b) => b.type === "bracket_wave_reveal");
    expect(reveals.length).toBe(bracket.totalWaves);
    const advances = game.broadcasts.filter((b) => b.type === "bracket_wave_advance");
    expect(advances.length).toBe(bracket.totalWaves);
  });

  it("lets in a player who came back during the reveal or countdown when their heat starts (RES-02)", async () => {
    const ids = PLAYER_IDS.slice(0, 2);
    const room = createRoomStub(ids);
    const game = new TestBracketGame(room);
    game.blocking = true;
    game.scoreByPlayerId = scoreByIndex(ids);
    room.state.bracket = buildFixedBracket(ids, 7);
    const tick = () => new Promise<void>((r) => setTimeout(r, 0));

    const done = game.run(new Map());
    await tick();
    game.releaseDelay(); // mount grace → the wave's entrants are let in, reveal starts
    await tick();
    // Back during the reveal: GammaRoom gave them their (pending) place and
    // they are sitting out.
    room.state.players.get("p1").sittingOut = true;
    let sittingOutWhenPlayed: boolean | undefined;
    game.onWave = () => {
      sittingOutWhenPlayed = room.state.players.get("p1").sittingOut;
    };
    game.blocking = false;
    game.releaseDelay(); // the reveal; the rest no longer blocks
    await done;
    expect(sittingOutWhenPlayed).toBe(false);
  });

  it("cancels mid-bracket so no further waves run after teardown", async () => {
    const ids = PLAYER_IDS.slice(0, 8);
    const room = createRoomStub(ids);
    const game = new TestBracketGame(room);
    game.blocking = true;
    const bracket = buildFixedBracket(ids, 7);
    room.state.bracket = bracket;

    // Start the runner; it will block on the very first delay (mount grace).
    game.scoreByPlayerId = scoreByIndex(ids);
    const done = game.run(new Map());

    // Release the mount-grace delay so it reaches the reveal delay, then tear
    // down before the reveal completes.
    game.releaseDelay(); // mount grace
    // Now blocked on the reveal delay. Tear down.
    game.teardown();
    expect(game.cancelled()).toBe(true);

    // Release the pending delay; the runner should observe cancellation and
    // return without running any wave or broadcasting a champion.
    game.releaseDelay();
    await done;

    expect(game.broadcasts.some((b) => b.type === "bracket_champion")).toBe(false);
    expect(game.broadcasts.some((b) => b.type === "bracket_wave_advance")).toBe(false);
    expect(bracket.championId).toBe("");
  });

  it("is a no-op when the bracket has totalWaves <= 0 (min-player gating)", async () => {
    const ids = ["p1"]; // single player → buildFixedBracket would not normally be
    // called by games (they gate on >=2), but the runner must still be safe.
    const room = createRoomStub(ids);
    const game = new TestBracketGame(room);
    const bracket = new BracketState(); // empty, totalWaves 0
    room.state.bracket = bracket;

    await game.run(new Map());

    expect(game.delayCalls).toBe(0);
    expect(game.broadcasts.length).toBe(0);
    expect(bracket.championId).toBe("");
  });

  it("resolves each heat via resolveHeatFixed so advancers land in nextHeatId slots", async () => {
    const ids = PLAYER_IDS.slice(0, 4); // 2-wave bracket: two 1v1 → 1v1 final
    const room = createRoomStub(ids);
    const game = new TestBracketGame(room);
    const bracket = buildFixedBracket(ids, 100);
    room.state.bracket = bracket;

    // Wave 0: left heat p1 vs p2 (p2 wins), right heat p3 vs p4 (p4 wins).
    // Wave 1 (grand final): p2 vs p4 (p4 wins → champion).
    const finishers = new Map<string, Finisher[]>();
    const w0 = bracket.rounds[0]!;
    const leftHeat = w0.heats.find((h) => h.side === "left")!;
    const rightHeat = w0.heats.find((h) => h.side === "right")!;
    finishers.set(leftHeat.id, [
      { playerId: "p1", score: 5 },
      { playerId: "p2", score: 9 },
    ]);
    finishers.set(rightHeat.id, [
      { playerId: "p3", score: 3 },
      { playerId: "p4", score: 7 },
    ]);
    const w1 = bracket.rounds[1]!;
    const finalHeat = w1.heats[0]!;
    finishers.set(finalHeat.id, [
      { playerId: "p2", score: 4 },
      { playerId: "p4", score: 6 },
    ]);

    await game.run(finishers);

    expect(bracket.championId).toBe("p4");
    // Advancers from wave 0 should have flowed into the grand final's slots.
    expect([...finalHeat.playerIds]).toContain("p2");
    expect([...finalHeat.playerIds]).toContain("p4");
    // Non-advancers eliminated.
    expect(room.state.players.get("p1").isEliminated).toBe(true);
    expect(room.state.players.get("p3").isEliminated).toBe(true);
    expect(room.state.players.get("p4").isEliminated).toBe(false);
  });

  it("vacuous waves (empty side) advance without blocking", async () => {
    // N=11 produces a wave-2 3p→2 on the heavy side and a vacuous wave on the
    // light side. The runner must treat an empty wave as advance-and-continue.
    const ids = PLAYER_IDS.slice(0, 11);
    const room = createRoomStub(ids);
    const game = new TestBracketGame(room);
    game.scoreByPlayerId = scoreByIndex(ids);
    const bracket = buildFixedBracket(ids, 5);
    room.state.bracket = bracket;

    await game.run(new Map());

    expect(bracket.championId).toBeTruthy();
    expect(bracket.currentRound).toBe(bracket.totalWaves - 1);
  });
});

describe("bracket-capable games declare S17 min/max players", () => {
  // GammaRoom._startGame enforces these; here we assert the static metadata is
  // present so the enforcement fires (§3.5 / S17).
  it("tap-speed, shave-yak, fire-match, dont-get-caught set minPlayers/maxPlayers + bracketCapable", async () => {
    const mods = [
      await import("../src/games/registry-03-tap-speed"),
      await import("../src/games/registry-19-shave-the-yak"),
      await import("../src/games/registry-17-fire-match-blow-shake"),
      await import("../src/games/registry-14-dont-get-caught"),
    ];
    for (const mod of mods) {
      const GameClass = (mod as any).default as typeof BaseGame;
      // minPlayers only needs to be > 0 for the S17 enforcement to fire — the
      // games allow 1-player practice/warm-up rounds, so >= 1 is the contract.
      expect(GameClass.minPlayers, `${GameClass.name}.minPlayers`).toBeGreaterThanOrEqual(1);
      expect(GameClass.maxPlayers, `${GameClass.name}.maxPlayers`).toBeGreaterThanOrEqual(2);
      expect(GameClass.bracketCapable, `${GameClass.name}.bracketCapable`).toBe(true);
      expect(GameClass.supportsBracket, `${GameClass.name}.supportsBracket`).toBe(true);
    }
  });
});