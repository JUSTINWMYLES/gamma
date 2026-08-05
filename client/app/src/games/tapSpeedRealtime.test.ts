import { describe, expect, it } from "vitest";
import {
  getTapSpeedPerspectiveCounts,
  getTapSpeedPlayerCounts,
  getTapSpeedTimeRemainingSecs,
  resolveTapSpeedEndsAt,
} from "./tapSpeedRealtime";

describe("tapSpeedRealtime", () => {
  it("prefers the server end timestamp when provided", () => {
    expect(resolveTapSpeedEndsAt(5_000, 12_345, 1_000)).toBe(12_345);
  });

  it("falls back to a local timer origin when no end timestamp is provided", () => {
    expect(resolveTapSpeedEndsAt(5_000, undefined, 1_000)).toBe(6_000);
  });

  it("computes non-negative remaining seconds from an end timestamp", () => {
    expect(getTapSpeedTimeRemainingSecs(10_000, 7_500)).toBe(2.5);
    expect(getTapSpeedTimeRemainingSecs(10_000, 11_000)).toBe(0);
  });

  it("maps live tap counts into the current player's perspective", () => {
    expect(
      getTapSpeedPerspectiveCounts("p1", {
        matchId: "heat-1",
        player1Id: "p1",
        player1Taps: 6,
        player2Id: "p2",
        player2Taps: 4,
      }),
    ).toEqual({ myTaps: 6, opponentTaps: 4 });

    expect(
      getTapSpeedPerspectiveCounts("p2", {
        matchId: "heat-1",
        player1Id: "p1",
        player1Taps: 6,
        player2Id: "p2",
        player2Taps: 4,
      }),
    ).toEqual({ myTaps: 4, opponentTaps: 6 });
  });

  it("returns null for non-participants", () => {
    expect(
      getTapSpeedPerspectiveCounts("spectator", {
        matchId: "heat-1",
        player1Id: "p1",
        player1Taps: 6,
        player2Id: "p2",
        player2Taps: 4,
      }),
    ).toBeNull();
  });

  it("maps a multi-heat players[] payload into a participant's perspective", () => {
    const multi = {
      matchId: "heat-m",
      players: [
        { playerId: "a", taps: 3 },
        { playerId: "b", taps: 9 },
        { playerId: "c", taps: 6 },
      ],
    };
    expect(getTapSpeedPerspectiveCounts("c", multi)).toEqual({ myTaps: 6, opponentTaps: 9 });
    expect(getTapSpeedPerspectiveCounts("a", multi)).toEqual({ myTaps: 3, opponentTaps: 9 });
  });

  it("returns null for a non-participant in a multi heat", () => {
    expect(
      getTapSpeedPerspectiveCounts("spectator", {
        matchId: "heat-m",
        players: [
          { playerId: "a", taps: 3 },
          { playerId: "b", taps: 9 },
        ],
      }),
    ).toBeNull();
  });

  it("extracts a uniform roster from both tap_counts shapes", () => {
    expect(
      getTapSpeedPlayerCounts({
        matchId: "h1",
        player1Id: "a",
        player1Taps: 6,
        player2Id: "b",
        player2Taps: 4,
      }),
    ).toEqual([
      { playerId: "a", taps: 6 },
      { playerId: "b", taps: 4 },
    ]);

    expect(
      getTapSpeedPlayerCounts({
        matchId: "h2",
        players: [
          { playerId: "a", taps: 6 },
          { playerId: "b", taps: 4 },
          { playerId: "c", taps: 5 },
        ],
      }),
    ).toEqual([
      { playerId: "a", taps: 6 },
      { playerId: "b", taps: 4 },
      { playerId: "c", taps: 5 },
    ]);
  });
});
