import { describe, expect, it } from "vitest";
import {
  MAZE_ART,
  RUNNER_COLORS,
  TEAM_COLORS,
  contrastRatio,
  directionAngle,
  fanOffsets,
  fanRadius,
  initialOf,
  isMazeDirection,
  medalIcon,
  mixHex,
  parseMazeLayout,
  runnerColor,
  teamColor,
} from "./escapeMaze";
import { isIconName } from "../../lib/icons";

describe("Escape Maze art (P4)", () => {
  it("raised walls stand out from the floor at 4:1 or better", () => {
    expect(contrastRatio(MAZE_ART.wallTop, MAZE_ART.floor)).toBeGreaterThanOrEqual(4);
    expect(contrastRatio(MAZE_ART.wallHighlight, MAZE_ART.floor)).toBeGreaterThanOrEqual(4);
    // The old navy corridors were 1.6:1 against the walls.
    expect(contrastRatio("#24345f", "#0f0f1a")).toBeLessThan(2);
  });

  it("every runner colour reads on the floor and carries a readable initial", () => {
    for (const c of [...RUNNER_COLORS, ...TEAM_COLORS]) {
      expect(contrastRatio(c.fill, MAZE_ART.floor), c.name).toBeGreaterThanOrEqual(3);
      expect(contrastRatio(c.fill, c.ink), c.name).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("has 16 distinctly named runner colours (the server's slot count)", () => {
    expect(RUNNER_COLORS).toHaveLength(16);
    expect(new Set(RUNNER_COLORS.map((c) => c.name)).size).toBe(16);
    expect(new Set(RUNNER_COLORS.map((c) => c.fill)).size).toBe(16);
  });

  it("maps slots and team ids to colours, with a neutral fallback", () => {
    expect(runnerColor(0)).toBe(RUNNER_COLORS[0]);
    expect(runnerColor(17)).toBe(RUNNER_COLORS[1]);
    expect(runnerColor(undefined).name).toBe("Grey");
    expect(runnerColor(-1).name).toBe("Grey");
    expect(teamColor(1)).toBe(TEAM_COLORS[1]);
    expect(teamColor(Number.NaN).name).toBe("Grey");
  });

  it("mixes colours like color-mix(in srgb)", () => {
    expect(mixHex("#ffffff", "#000000", 0.5)).toBe("#808080");
    expect(mixHex("#ff0000", "#0000ff", 1)).toBe("#ff0000");
  });
});

describe("Escape Maze wire parsing", () => {
  it("accepts a well-formed maze_generated payload", () => {
    const tiles = new Array(5 * 3).fill(0);
    tiles[6] = 3;
    tiles[8] = 2;
    expect(parseMazeLayout({ width: 5, height: 3, startX: 1, startY: 1, exitX: 3, exitY: 1, tiles })).toEqual({
      width: 5, height: 3, startX: 1, startY: 1, exitX: 3, exitY: 1, tiles,
    });
  });

  it("rejects payloads whose tile count doesn't match", () => {
    expect(parseMazeLayout({ width: 5, height: 3, tiles: [0, 1] })).toBeNull();
    expect(parseMazeLayout(null)).toBeNull();
    expect(parseMazeLayout({ width: -1, height: 3, tiles: [] })).toBeNull();
  });

  it("knows the four directions and their arrow angles", () => {
    expect(["up", "down", "left", "right"].every(isMazeDirection)).toBe(true);
    expect(isMazeDirection("__proto__")).toBe(false);
    expect(["up", "right", "down", "left"].map(directionAngle)).toEqual([0, 90, 180, 270]);
  });
});

describe("Escape Maze runners on the TV (P1 / V1)", () => {
  it("fans out runners sharing a tile and shrinks the discs to fit", () => {
    expect(fanOffsets(1)).toEqual([{ dx: 0, dy: 0 }]);
    const four = fanOffsets(4);
    expect(four).toHaveLength(4);
    const keys = new Set(four.map((o) => `${o.dx.toFixed(2)},${o.dy.toFixed(2)}`));
    expect(keys.size).toBe(4);
    expect(fanRadius(1)).toBeCloseTo(0.42);
    expect(fanRadius(16)).toBeLessThan(fanRadius(4));
  });

  it("takes the first letter for the disc", () => {
    expect(initialOf("  alex")).toBe("A");
    expect(initialOf("")).toBe("?");
  });

  it("uses real medal icons for the podium", () => {
    for (const order of [1, 2, 3]) {
      const name = medalIcon(order);
      expect(name).not.toBeNull();
      expect(isIconName(name ?? "")).toBe(true);
    }
    expect(medalIcon(4)).toBeNull();
    expect(["walk", "flag", "timer", "strike", "dpad", "team", "motion", "tv"].every(isIconName)).toBe(true);
  });
});
