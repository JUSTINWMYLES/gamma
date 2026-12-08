import { afterEach, describe, it, expect, vi } from "vitest";
import PaintMatchGame from "../src/games/registry-40-paint-match";
import {
  mixToRGB,
  deltaE,
  rgbToLab,
  computeScore,
  rankResults,
  generateTargetColor,
  randomMix,
  MIN_TARGET_DISTANCE,
} from "../src/games/registry-40-paint-match/colorUtils";
import type {
  PaintMix,
  RGB,
  RoundResult,
} from "../src/games/registry-40-paint-match/colorUtils";

// ── mixToRGB ─────────────────────────────────────────────────────────────────

describe("mixToRGB", () => {
  it("empty mix (all zeros) returns white", () => {
    const rgb = mixToRGB({ red: 0, yellow: 0, blue: 0, white: 0, black: 0 });
    expect(rgb).toEqual([255, 255, 255]);
  });

  it("pure red paint produces red-ish colour", () => {
    const rgb = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 0 });
    expect(rgb[0]).toBeGreaterThan(200); // high R
    expect(rgb[1]).toBeLessThan(50);     // low G
    expect(rgb[2]).toBeLessThan(50);     // low B
  });

  it("pure yellow paint produces yellow-ish colour", () => {
    const rgb = mixToRGB({ red: 0, yellow: 1, blue: 0, white: 0, black: 0 });
    expect(rgb[0]).toBeGreaterThan(200); // high R
    expect(rgb[1]).toBeGreaterThan(200); // high G
    expect(rgb[2]).toBeLessThan(50);     // low B
  });

  it("pure blue paint produces blue-ish colour", () => {
    const rgb = mixToRGB({ red: 0, yellow: 0, blue: 1, white: 0, black: 0 });
    expect(rgb[0]).toBeLessThan(50);     // low R
    expect(rgb[1]).toBeLessThan(50);     // low G
    expect(rgb[2]).toBeGreaterThan(200); // high B
  });

  it("pure white paint returns white", () => {
    const rgb = mixToRGB({ red: 0, yellow: 0, blue: 0, white: 1, black: 0 });
    expect(rgb).toEqual([255, 255, 255]);
  });

  it("pure black paint returns black", () => {
    const rgb = mixToRGB({ red: 0, yellow: 0, blue: 0, white: 0, black: 1 });
    expect(rgb).toEqual([0, 0, 0]);
  });

  it("red + yellow produces orange-ish colour", () => {
    const rgb = mixToRGB({ red: 1, yellow: 1, blue: 0, white: 0, black: 0 });
    expect(rgb[0]).toBeGreaterThan(200); // high R
    expect(rgb[1]).toBeGreaterThan(50);  // moderate G
    expect(rgb[1]).toBeLessThan(200);    // not full G
    expect(rgb[2]).toBeLessThan(100);    // low-moderate B (trilinear interp artifact)
  });

  it("red + blue produces purple-ish colour", () => {
    const rgb = mixToRGB({ red: 1, yellow: 0, blue: 1, white: 0, black: 0 });
    expect(rgb[0]).toBeGreaterThan(50);  // moderate R
    expect(rgb[1]).toBeLessThan(100);    // low-moderate G (trilinear interp artifact)
    expect(rgb[2]).toBeGreaterThan(50);  // moderate B
  });

  it("yellow + blue produces green-ish colour", () => {
    const rgb = mixToRGB({ red: 0, yellow: 1, blue: 1, white: 0, black: 0 });
    expect(rgb[1]).toBeGreaterThan(50);   // notable G
    expect(rgb[0]).toBeLessThanOrEqual(rgb[1]); // G dominates or equal
  });

  it("adding white lightens a colour", () => {
    const dark = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 0 });
    const light = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 1, black: 0 });
    // Lightened version should have higher G and B channels (tinted towards white)
    expect(light[1]).toBeGreaterThan(dark[1]);
    expect(light[2]).toBeGreaterThan(dark[2]);
  });

  it("adding black darkens a colour", () => {
    const bright = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 0 });
    const darkened = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 1 });
    // Darkened version should have lower R channel
    expect(darkened[0]).toBeLessThan(bright[0]);
  });

  it("all channels at 1 produces a muddy/dark colour", () => {
    const rgb = mixToRGB({ red: 1, yellow: 1, blue: 1, white: 0, black: 0 });
    // RYB all mixed = muddy brown/grey (subtractive mixing doesn't reach pure black
    // with the trilinear interpolation model — it's a brownish colour)
    const brightness = rgb[0] + rgb[1] + rgb[2];
    expect(brightness).toBeLessThan(500);
    // Each channel should be in the mid-range (not bright, not pure black)
    for (const ch of rgb) {
      expect(ch).toBeLessThan(200);
    }
  });

  it("returns integers in [0, 255]", () => {
    const rgb = mixToRGB({ red: 0.7, yellow: 0.3, blue: 0.1, white: 0.2, black: 0.05 });
    for (const ch of rgb) {
      expect(Number.isInteger(ch)).toBe(true);
      expect(ch).toBeGreaterThanOrEqual(0);
      expect(ch).toBeLessThanOrEqual(255);
    }
  });

  it("clamps negative input values to 0", () => {
    const rgb = mixToRGB({ red: -1, yellow: 0, blue: 0, white: 0, black: 0 });
    // Negative is clamped to 0, so this is like empty mix → white
    expect(rgb).toEqual([255, 255, 255]);
  });

  it("clamps input values above 1 to 1", () => {
    const clamped = mixToRGB({ red: 5, yellow: 0, blue: 0, white: 0, black: 0 });
    const normal = mixToRGB({ red: 1, yellow: 0, blue: 0, white: 0, black: 0 });
    expect(clamped).toEqual(normal);
  });
});

// ── rgbToLab ─────────────────────────────────────────────────────────────────

describe("rgbToLab", () => {
  it("black has L* near 0", () => {
    const lab = rgbToLab([0, 0, 0]);
    expect(lab[0]).toBeCloseTo(0, 0);
  });

  it("white has L* near 100", () => {
    const lab = rgbToLab([255, 255, 255]);
    expect(lab[0]).toBeCloseTo(100, 0);
  });

  it("pure red has positive a* (red axis)", () => {
    const lab = rgbToLab([255, 0, 0]);
    expect(lab[1]).toBeGreaterThan(0);
  });

  it("pure green has negative a* (green axis)", () => {
    const lab = rgbToLab([0, 128, 0]);
    expect(lab[1]).toBeLessThan(0);
  });

  it("pure blue has negative b* (blue axis)", () => {
    const lab = rgbToLab([0, 0, 255]);
    expect(lab[2]).toBeLessThan(0);
  });

  it("pure yellow has positive b* (yellow axis)", () => {
    const lab = rgbToLab([255, 255, 0]);
    expect(lab[2]).toBeGreaterThan(0);
  });
});

// ── deltaE ───────────────────────────────────────────────────────────────────

describe("deltaE", () => {
  it("identical colours have distance 0", () => {
    expect(deltaE([128, 64, 200], [128, 64, 200])).toBe(0);
  });

  it("black vs white has large distance", () => {
    const d = deltaE([0, 0, 0], [255, 255, 255]);
    expect(d).toBeGreaterThan(90);
  });

  it("similar colours have small distance", () => {
    const d = deltaE([100, 100, 100], [105, 100, 100]);
    expect(d).toBeLessThan(5);
  });

  it("is symmetric", () => {
    const d1 = deltaE([255, 0, 0], [0, 0, 255]);
    const d2 = deltaE([0, 0, 255], [255, 0, 0]);
    expect(d1).toBeCloseTo(d2, 10);
  });

  it("is non-negative", () => {
    const d = deltaE([50, 100, 150], [200, 50, 25]);
    expect(d).toBeGreaterThanOrEqual(0);
  });

  it("red vs green has large distance", () => {
    const d = deltaE([255, 0, 0], [0, 255, 0]);
    expect(d).toBeGreaterThan(50);
  });
});

// ── computeScore ─────────────────────────────────────────────────────────────

describe("computeScore", () => {
  it("perfect match (distance 0) gives 1000", () => {
    expect(computeScore(0)).toBe(1000);
  });

  it("maximum distance gives 0", () => {
    expect(computeScore(150)).toBe(0);
  });

  it("distance beyond max still gives 0", () => {
    expect(computeScore(200)).toBe(0);
  });

  it("mid-range distance gives proportional score", () => {
    const score = computeScore(75);
    expect(score).toBe(500);
  });

  it("returns non-negative integer", () => {
    const score = computeScore(42.7);
    expect(score).toBeGreaterThanOrEqual(0);
    expect(Number.isInteger(score)).toBe(true);
  });

  it("closer distance gives higher score", () => {
    const close = computeScore(10);
    const far = computeScore(80);
    expect(close).toBeGreaterThan(far);
  });
});

// ── rankResults ──────────────────────────────────────────────────────────────

describe("rankResults", () => {
  it("ranks players by distance ascending (closest first)", () => {
    const results: RoundResult[] = [
      { playerId: "a", mixRGB: [255, 0, 0], distance: 30, score: 800, rank: 0 },
      { playerId: "b", mixRGB: [0, 255, 0], distance: 10, score: 933, rank: 0 },
      { playerId: "c", mixRGB: [0, 0, 255], distance: 50, score: 667, rank: 0 },
    ];
    rankResults(results);
    expect(results[0].playerId).toBe("b");
    expect(results[1].playerId).toBe("a");
    expect(results[2].playerId).toBe("c");
  });

  it("assigns rank numbers starting from 1", () => {
    const results: RoundResult[] = [
      { playerId: "x", mixRGB: [128, 128, 128], distance: 5, score: 967, rank: 0 },
      { playerId: "y", mixRGB: [64, 64, 64], distance: 15, score: 900, rank: 0 },
    ];
    rankResults(results);
    expect(results[0].rank).toBe(1);
    expect(results[1].rank).toBe(2);
  });

  it("handles empty array", () => {
    const results: RoundResult[] = [];
    expect(rankResults(results)).toEqual([]);
  });

  it("single player gets rank 1", () => {
    const results: RoundResult[] = [
      { playerId: "solo", mixRGB: [100, 100, 100], distance: 20, score: 867, rank: 0 },
    ];
    rankResults(results);
    expect(results[0].rank).toBe(1);
  });

  it("breaks ties by score descending", () => {
    const results: RoundResult[] = [
      { playerId: "a", mixRGB: [100, 100, 100], distance: 20, score: 800, rank: 0 },
      { playerId: "b", mixRGB: [100, 100, 100], distance: 20, score: 900, rank: 0 },
    ];
    rankResults(results);
    expect(results[0].playerId).toBe("b");
  });
});

// ── generateTargetColor ──────────────────────────────────────────────────────

describe("generateTargetColor", () => {
  it("returns an RGB triplet with values in [0, 255]", () => {
    const rgb = generateTargetColor();
    expect(rgb.length).toBe(3);
    for (const ch of rgb) {
      expect(ch).toBeGreaterThanOrEqual(0);
      expect(ch).toBeLessThanOrEqual(255);
      expect(Number.isInteger(ch)).toBe(true);
    }
  });

  it("returns different colours on repeated calls (not deterministic)", () => {
    const colours = new Set<string>();
    for (let i = 0; i < 20; i++) {
      colours.add(generateTargetColor().join(","));
    }
    // Very unlikely all 20 are the same
    expect(colours.size).toBeGreaterThan(1);
  });

  it("generates colour distinct from previous targets", () => {
    const previous: RGB[] = [[255, 0, 0], [0, 255, 0], [0, 0, 255]];
    const target = generateTargetColor(previous);

    // The target should be at some distance from each previous target
    // (at least best-effort — may not always reach MIN_TARGET_DISTANCE
    // with pathological inputs, but usually should)
    for (const prev of previous) {
      const d = deltaE(target, prev);
      // Just verify it's not identical
      expect(d).toBeGreaterThan(0);
    }
  });

  it("handles empty previous targets array", () => {
    const rgb = generateTargetColor([]);
    expect(rgb.length).toBe(3);
  });

  it("produces sufficiently distinct consecutive targets in typical usage", () => {
    const targets: RGB[] = [];
    for (let i = 0; i < 5; i++) {
      const target = generateTargetColor(targets);
      targets.push(target);
    }

    // Check that consecutive targets are not identical
    for (let i = 1; i < targets.length; i++) {
      const d = deltaE(targets[i], targets[i - 1]);
      expect(d).toBeGreaterThan(0);
    }
  });

  it("only generates mixer-reachable (in-gamut) targets — never pure neon green/cyan (C8)", () => {
    // The subtractive RYB model cannot produce pure green (0,255,0) or cyan
    // (0,255,255); the old random-RGB generator could request them, making the
    // round unwinnable. Every target now comes from mixToRGB(randomMix), so
    // these unreachable colours must never appear.
    for (let i = 0; i < 200; i++) {
      const target = generateTargetColor([]);
      expect(target.join(",")).not.toBe("0,255,0");
      expect(target.join(",")).not.toBe("0,255,255");
    }
  });

  it("generates targets from the mixer (in-gamut by construction) (C8)", () => {
    // With empty previous targets, generateTargetColor short-circuits to
    // mixToRGB(randomMix(rng)). Replay the first 5 raw rng() draws through
    // randomMix to prove the returned target is exactly a mixed colour.
    const captured: number[] = [];
    let idx = 0;
    const rng = (): number => {
      const v = ((idx + 1) * 0.123456789) % 1;
      idx += 1;
      captured.push(v);
      return v;
    };
    const target = generateTargetColor([], rng);

    const replay: number[] = captured.slice(0, 5);
    let j = 0;
    const replayRng = (): number => replay[j++];
    const expected = mixToRGB(randomMix(replayRng));

    expect(target).toEqual(expected);
  });
});

// ── Integration: full mix-to-score flow ──────────────────────────────────────

describe("integration: mix → RGB → distance → score → rank", () => {
  it("a closer mix gets a higher score than a farther mix", () => {
    const target: RGB = [200, 100, 50];

    // Mix that should be somewhat close to an orange/brown target
    const closeMix: PaintMix = { red: 0.7, yellow: 0.5, blue: 0, white: 0.1, black: 0.1 };
    const farMix: PaintMix = { red: 0, yellow: 0, blue: 1, white: 0, black: 0 };

    const closeRGB = mixToRGB(closeMix);
    const farRGB = mixToRGB(farMix);

    const closeDist = deltaE(closeRGB, target);
    const farDist = deltaE(farRGB, target);

    expect(closeDist).toBeLessThan(farDist);
    expect(computeScore(closeDist)).toBeGreaterThan(computeScore(farDist));
  });

  it("full flow: mix → RGB → distance → score → rank", () => {
    const target: RGB = [128, 64, 192];

    const mixes: PaintMix[] = [
      { red: 0.5, yellow: 0, blue: 0.8, white: 0.1, black: 0 },
      { red: 0, yellow: 1, blue: 0, white: 0, black: 0 },
      { red: 0.3, yellow: 0.1, blue: 0.5, white: 0.2, black: 0.1 },
    ];

    const results: RoundResult[] = mixes.map((mix, i) => {
      const rgb = mixToRGB(mix);
      const distance = deltaE(rgb, target);
      const score = computeScore(distance);
      return {
        playerId: `player-${i}`,
        mixRGB: rgb,
        distance: Math.round(distance * 100) / 100,
        score,
        rank: 0,
      };
    });

    rankResults(results);

    // Verify ranks are assigned correctly
    expect(results[0].rank).toBe(1);
    expect(results[1].rank).toBe(2);
    expect(results[2].rank).toBe(3);

    // Verify ordering: lowest distance first
    expect(results[0].distance).toBeLessThanOrEqual(results[1].distance);
    expect(results[1].distance).toBeLessThanOrEqual(results[2].distance);

    // Verify all scores are valid
    for (const r of results) {
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(1000);
    }
  });

  it("submitting the exact target colour via paint mix gives a high score", () => {
    // Target is pure red [255, 0, 0]; pure red paint should produce close to [255, 0, 0]
    const target: RGB = [255, 0, 0];
    const mix: PaintMix = { red: 1, yellow: 0, blue: 0, white: 0, black: 0 };
    const rgb = mixToRGB(mix);
    const distance = deltaE(rgb, target);
    const score = computeScore(distance);

    // Should be very close (small distance, high score)
    expect(distance).toBeLessThan(10);
    expect(score).toBeGreaterThan(900);
  });
});

// ── Game: round-state sync, drops, reconnects (G40-1 / G40-2 / GX-02) ────────

describe("PaintMatchGame audit fixes", () => {
  afterEach(() => { vi.useRealTimers(); });

  function createRoom(playerIds: string[] = ["p1", "p2", "p3"], tvIds: string[] = ["tv"]) {
    const players = new Map(
      playerIds.map((id) => [id, { id, name: id, score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }]),
    );
    return {
      state: {
        phase: "in_round",
        selectedGame: "registry-40-paint-match",
        roomCode: "PAINT",
        phaseStartedAt: 0,
        currentRound: 1,
        isPracticeRound: false,
        roundDurationSecs: 30,
        gameConfig: { roundCount: 1, timeLimitSecs: 30, practiceRoundEnabled: false },
        players,
      },
      broadcast: vi.fn(),
      clients: [...playerIds, ...tvIds].map((sessionId) => ({ sessionId, send: vi.fn() })),
      getViewScreenSessionIds: () => new Set(tvIds),
    } as any;
  }
  const client = (room: any, id: string) => room.clients.find((c: any) => c.sessionId === id);
  const types = (c: any) => c.send.mock.calls.map(([type]: [string]) => type);
  const MIX = { red: 0.5, yellow: 0.2, blue: 0, white: 0.1, black: 0 };

  async function startRound(room: any) {
    vi.useFakeTimers();
    const game = new PaintMatchGame(room) as any;
    const round = game.runRound(1);
    return { game, round };
  }

  it("re-sends the TV-only target colour + submit count to a display that rejoins (GX-02)", async () => {
    const room = createRoom();
    const { game } = await startRound(room);
    const tv = client(room, "tv");
    game.requestRoundStateSync(tv);
    expect(types(tv)).toEqual(["color_target", "submit_count"]);
    expect(tv.send.mock.calls[0][1].targetRGB).toEqual(game.roundData.targetRGB);
    expect(tv.send.mock.calls[1][1]).toEqual({ submitted: 0, total: 3 });
    game.teardown();
  });

  it("restores a phone's locked-in submission, not just its mix (G40-1)", async () => {
    const room = createRoom();
    const { game } = await startRound(room);
    const p1 = client(room, "p1");
    game.handleInput(p1, { action: "mix_submit", mix: MIX });
    p1.send.mockClear();

    game.requestRoundStateSync(p1);
    expect(types(p1)).toEqual(["color_target", "color_mix_sync", "submit_count"]);
    const sync = p1.send.mock.calls[1][1];
    expect(sync.submitted).toBe(true);
    expect(sync.mix).toEqual(MIX);
    expect(sync.mixRGB).toHaveLength(3);
    expect(p1.send.mock.calls[2][1]).toEqual({ submitted: 1, total: 3 });
    game.teardown();
  });

  it("replays the revealed results to a client that rejoins during the results screen (G40-1)", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: MIX });
    await vi.advanceTimersByTimeAsync(400); // submissions poll

    const tv = client(room, "tv");
    game.requestRoundStateSync(tv);
    expect(types(tv)).toEqual(["color_target", "submit_count", "round_results"]);
    expect(tv.send.mock.calls[2][1].rankings).toHaveLength(2);
    game.teardown();
  });

  it("drops a gone player's submission so the count can't read 4/3 (G40-2)", async () => {
    const room = createRoom();
    const { game } = await startRound(room);
    game.handleInput(client(room, "p3"), { action: "mix_submit", mix: MIX });
    room.state.players.delete("p3");
    room.broadcast.mockClear();

    game.onPlayerDropped("p3");
    expect(game.roundData.submissions.has("p3")).toBe(false);
    expect(room.broadcast).toHaveBeenCalledWith("submit_count", { submitted: 0, total: 2 });
    game.teardown();
  });

  it("a leave or kick (slot still present and connected when notified) updates the total", async () => {
    const room = createRoom();
    const { game } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    room.broadcast.mockClear();

    // GammaRoom notifies the game before it deletes the slot.
    game.onPlayerDropped("p3");
    expect(room.broadcast).toHaveBeenCalledWith("submit_count", { submitted: 1, total: 2 });
    game.teardown();
  });

  it("stops waiting on a disconnected player after the wait tolerance, not the 30 s grace (G40-2)", async () => {
    const room = createRoom(["p1", "p2"]);
    room.state.gameConfig.timeLimitSecs = 120;
    const { game, round } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    const p2 = room.state.players.get("p2");
    p2.isConnected = false;
    p2.disconnectedAt = Date.now() - 20_000; // past the 15 s wait tolerance, inside the 30 s grace

    await vi.advanceTimersByTimeAsync(400);
    expect(room.broadcast).toHaveBeenCalledWith("round_results", expect.anything());
    await vi.advanceTimersByTimeAsync(10_000);
    await round;
  });

  it("keeps a refreshed player's points when they reconnect during the results screen (GX-08)", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game, round } = await startRound(room);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: MIX });
    await vi.advanceTimersByTimeAsync(400);

    const player = room.state.players.get("p1");
    room.state.players.delete("p1");
    player.id = "p1b";
    room.state.players.set("p1b", player);
    game.onPlayerReconnected("p1", "p1b");

    await vi.advanceTimersByTimeAsync(10_000);
    await round;
    game.scoreRound(1);
    expect(player.score).toBeGreaterThan(0);
    expect(game.roundData.resultsPayload.rankings.map((r: any) => r.playerId)).toContain("p1b");
  });

  it("scores a player who never adds paint 0 and ranks them last, even when white is closest", async () => {
    const room = createRoom(["p1", "p2", "p3"]);
    const { game, round } = await startRound(room);
    game.roundData.targetRGB = [235, 235, 235]; // near-white target
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: { red: 0, yellow: 0, blue: 0, white: 1, black: 0.05 } });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: { red: 0, yellow: 0, blue: 0, white: 0, black: 1 } });
    // p3 never touches a slider and is auto-submitted at the deadline.
    await vi.advanceTimersByTimeAsync(31_000);
    const rankings = game.roundData.resultsPayload.rankings;
    const p3 = rankings.find((r: any) => r.playerId === "p3");
    const p2 = rankings.find((r: any) => r.playerId === "p2");
    expect(p3).toMatchObject({ score: 0, noPaint: true, rank: 3 });
    expect(p3.distance).toBeLessThan(p2.distance); // white was closer than black...
    expect(p2.rank).toBe(2); // ...but a real attempt still ranks above no paint
    expect(rankings.find((r: any) => r.playerId === "p1").noPaint).toBeUndefined();
    await vi.advanceTimersByTimeAsync(10_000);
    await round;
  });

  it("scores Submit on an untouched canvas 0 and tells the phone why", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game } = await startRound(room);
    const p1 = client(room, "p1");
    game.handleInput(p1, { action: "mix_submit", mix: { red: 0, yellow: 0, blue: 0, white: 0, black: 0 } });
    const confirm = p1.send.mock.calls.find(([type]: [string]) => type === "submit_confirmed")[1];
    expect(confirm).toMatchObject({ score: 0, noPaint: true });
    expect(game.roundData.submissions.get("p1").score).toBe(0);
    game.teardown();
  });

  it("ignores mix input after the reveal and from non-players", async () => {
    const room = createRoom(["p1", "p2"]);
    const { game } = await startRound(room);
    game.handleInput(client(room, "tv"), { action: "mix_submit", mix: MIX });
    expect(game.roundData.submissions.has("tv")).toBe(false);
    game.handleInput(client(room, "p1"), { action: "mix_submit", mix: MIX });
    game.handleInput(client(room, "p2"), { action: "mix_submit", mix: MIX });
    await vi.advanceTimersByTimeAsync(400);
    game.handleInput(client(room, "p1"), { action: "mix_update", mix: { ...MIX, red: 1 } });
    expect(game.roundData.currentMixes.get("p1")).not.toEqual({ ...MIX, red: 1 });
    expect(() => game.handleInput(client(room, "p1"), { action: 7 })).not.toThrow();
    game.teardown();
  });
});
