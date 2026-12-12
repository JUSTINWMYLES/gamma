import { describe, expect, it } from "vitest";
import {
  PLAYER_COLORS,
  angleDelta,
  beamPolygon,
  makeTrack,
  parseCoinsMsg,
  parseRoundOverMsg,
  playerColor,
  popScale,
  pushTrack,
  roundLineParts,
  sampleTrack,
} from "./dontGetCaught";

describe("dontGetCaught palette", () => {
  it("has 12 distinct named colours, none in the guard/threat/coin hues", () => {
    expect(PLAYER_COLORS).toHaveLength(12);
    expect(new Set(PLAYER_COLORS.map((c) => c.hex)).size).toBe(12);
    expect(new Set(PLAYER_COLORS.map((c) => c.name)).size).toBe(12);
    const banned = ["#ffd84d", "#ff8a3d", "#ff3b3b", "#ffc94a", "#ef4444", "#f59e0b", "#6366f1"];
    for (const c of PLAYER_COLORS) expect(banned).not.toContain(c.hex);
  });

  it("wraps and sanitises the colour index", () => {
    expect(playerColor(0)).toBe(PLAYER_COLORS[0]);
    expect(playerColor(13)).toBe(PLAYER_COLORS[1]);
    expect(playerColor(-1)).toBe(PLAYER_COLORS[11]);
    expect(playerColor(undefined)).toBe(PLAYER_COLORS[0]);
    expect(playerColor(Number.NaN)).toBe(PLAYER_COLORS[0]);
  });
});

describe("dontGetCaught messages", () => {
  it("parses coin snapshots and drops junk", () => {
    expect(parseCoinsMsg(null)).toBeNull();
    expect(parseCoinsMsg({ coins: "x" })).toBeNull();
    const msg = parseCoinsMsg({
      round: 2,
      start: true,
      coins: [{ id: 1, x: 3.5, y: 4.5 }, { id: 2, x: "bad", y: 1 }, null],
      grab: { id: 9, x: 1.5, y: 1.5, playerId: "p1", points: 10 },
    });
    expect(msg).toEqual({
      round: 2,
      start: true,
      coins: [{ id: 1, x: 3.5, y: 4.5 }],
      grab: { id: 9, x: 1.5, y: 1.5, playerId: "p1", points: 10 },
    });
  });

  it("parses the round-over breakdown and words it", () => {
    const msg = parseRoundOverMsg({
      round: 1,
      practice: false,
      lines: [
        { playerId: "a", survivedSecs: 60, survivalPts: 120, coins: 2, coinPts: 20, catches: 2, penalty: 40, clean: false, cleanPts: 0, out: false, total: 100 },
        { nope: true },
      ],
    });
    expect(msg?.lines).toHaveLength(1);
    const parts = roundLineParts(msg!.lines[0]).map((p) => p.text);
    expect(parts).toEqual(["+120 survived 60s", "+20 coins ×2", "−40 (2 catches)"]);
  });
});

describe("dontGetCaught beams", () => {
  // 5×5 room: walls on the border and a wall tile at (3, 2).
  const W = 5;
  const H = 5;
  const tiles = Array.from({ length: W * H }, (_, i) => {
    const x = i % W;
    const y = Math.floor(i / W);
    return x === 0 || y === 0 || x === W - 1 || y === H - 1 || (x === 3 && y === 2) ? 1 : 0;
  });

  it("stops each ray at the first wall", () => {
    const poly = beamPolygon(tiles, W, H, 1.5, 2.5, 0, Math.PI / 4, 6, 4);
    expect(poly).toHaveLength(5);
    // The middle ray (due east) stops at the wall column x = 3 (row 2).
    const mid = poly[2];
    expect(mid.x).toBeGreaterThan(2.9);
    expect(mid.x).toBeLessThanOrEqual(3);
    expect(mid.y).toBeCloseTo(2.5, 6);
  });
});

describe("dontGetCaught interpolation", () => {
  it("eases toward the newest snapshot over one patch interval", () => {
    const tr = makeTrack(0, 0, 0, 0);
    pushTrack(tr, 1, 0, 0, 50);
    expect(sampleTrack(tr, 50).x).toBeCloseTo(0, 6);
    expect(sampleTrack(tr, 75).x).toBeCloseTo(0.5, 6);
    expect(sampleTrack(tr, 100).x).toBeCloseTo(1, 6);
  });

  it("snaps a teleport (respawn) instead of gliding across the map", () => {
    const tr = makeTrack(2, 2, 0, 0);
    expect(pushTrack(tr, 20, 15, 0, 50)).toBe(true);
    expect(sampleTrack(tr, 51)).toEqual({ x: 20, y: 15, a: 0 });
  });

  it("turns along the shortest arc", () => {
    expect(angleDelta(3, -3)).toBeCloseTo(2 * Math.PI - 6, 6);
    const tr = makeTrack(0, 0, 3, 0);
    pushTrack(tr, 0.1, 0, -3, 50);
    const mid = sampleTrack(tr, 75).a;
    expect(mid).toBeGreaterThan(3);
  });

  it("pops in with a small overshoot", () => {
    expect(popScale(0)).toBe(0);
    expect(popScale(1)).toBe(1);
    expect(Math.max(...[0.6, 0.7, 0.8].map(popScale))).toBeGreaterThan(1);
  });
});
