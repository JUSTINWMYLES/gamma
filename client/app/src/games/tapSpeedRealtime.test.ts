import { describe, expect, it } from "vitest";
import {
  advanceRule,
  comboTier,
  describeHeatResult,
  findHeatFor,
  isInBracket,
  getTapSpeedTimeRemainingSecs,
  heatLeaderboard,
  knockoutRound,
  mergeTapCounts,
  ordinal,
  resolveTapSpeedEndsAt,
  tapRate,
  tapRole,
  waveTitle,
  type TapHeatInfo,
  type TapWaveStartPayload,
} from "./tapSpeedRealtime";

const duel: TapHeatInfo = {
  matchId: "left-w0-s0",
  heatId: "left-w0-s0",
  side: "left",
  playerIds: ["a", "b"],
  playerNames: ["Alex", "Blair"],
  advancerCount: 1,
  isFinal: false,
};
const trio: TapHeatInfo = {
  matchId: "right-w0-s0",
  heatId: "right-w0-s0",
  side: "right",
  playerIds: ["c", "d", "e"],
  playerNames: ["Casey", "Drew", "Eli"],
  advancerCount: 2,
  isFinal: false,
};
const wave: TapWaveStartPayload = { wave: 1, totalWaves: 3, practice: false, heats: [duel, trio], byeIds: ["f"] };

describe("tapSpeedRealtime", () => {
  it("prefers the server end timestamp when provided", () => {
    expect(resolveTapSpeedEndsAt(5_000, 12_345, 1_000)).toBe(12_345);
    expect(resolveTapSpeedEndsAt(5_000, undefined, 1_000)).toBe(6_000);
  });

  it("computes non-negative remaining seconds from an end timestamp", () => {
    expect(getTapSpeedTimeRemainingSecs(10_000, 7_500)).toBe(2.5);
    expect(getTapSpeedTimeRemainingSecs(10_000, 11_000)).toBe(0);
  });

  it("merges live counts per heat and never lets a late packet rewind them", () => {
    let table = mergeTapCounts({}, {
      heats: [
        { matchId: duel.matchId, players: [{ playerId: "a", taps: 6 }, { playerId: "b", taps: 4 }] },
        { matchId: trio.matchId, players: [{ playerId: "c", taps: 1 }, { playerId: "d", taps: 2 }, { playerId: "e", taps: 0 }] },
      ],
    });
    table = mergeTapCounts(table, { heats: [{ matchId: duel.matchId, players: [{ playerId: "a", taps: 5 }, { playerId: "b", taps: 7 }] }] });
    expect(table[duel.matchId]).toEqual({ a: 6, b: 7 });
    expect(table[trio.matchId]).toEqual({ c: 1, d: 2, e: 0 });
  });

  it("finds a player's heat and role in the wave", () => {
    expect(findHeatFor(wave.heats, "d")).toBe(trio);
    expect(findHeatFor(wave.heats, "z")).toBeNull();
    expect(tapRole(wave, "a", false)).toBe("entrant");
    expect(tapRole(wave, "f", false)).toBe("bye");
    expect(tapRole(wave, "g", true)).toBe("out");
    expect(tapRole(wave, "late", false)).toBe("watching");
    expect(tapRole(null, "a", false)).toBe("watching");
  });

  it("ranks a heat's live rows, sharing a rank on a tie", () => {
    const rows = heatLeaderboard(trio, { c: 3, d: 9, e: 3 });
    expect(rows.map((r) => [r.playerId, r.rank, r.lane])).toEqual([
      ["d", 1, 1],
      ["c", 2, 0],
      ["e", 2, 2],
    ]);
    expect(heatLeaderboard(duel, undefined).map((r) => r.taps)).toEqual([0, 0]);
  });

  it("reads the round a player was knocked out in from the bracket", () => {
    const bracket = {
      rounds: [
        { heats: [
          { playerIds: ["a", "b"], advancingIds: ["a"], status: "complete", level: 0 },
          { playerIds: ["c", "d", "e"], advancingIds: ["c", "d"], status: "complete", level: 0 },
        ] },
        { heats: [{ playerIds: ["a", "c"], advancingIds: ["c"], status: "complete", level: 1 }] },
        { heats: [{ playerIds: ["c", "d"], advancingIds: [], status: "in_progress", level: 2 }] },
      ],
    };
    expect(knockoutRound(bracket, "b")).toBe(1);
    expect(knockoutRound(bracket, "e")).toBe(1);
    expect(knockoutRound(bracket, "a")).toBe(2);
    expect(knockoutRound(bracket, "c")).toBe(0);
    expect(knockoutRound(undefined, "a")).toBe(0);
  });

  it("measures the tap rate over the last second and maps it to a combo tier", () => {
    const now = 10_000;
    const taps = [8_000, 9_100, 9_300, 9_500, 9_700, 9_900];
    expect(tapRate(taps, now)).toBe(5);
    expect(tapRate([], now)).toBe(0);
    expect(comboTier(5)).toBe(0);
    expect(comboTier(8)).toBe(1);
    expect(comboTier(12.5)).toBe(2);
  });

  it("words the wave and heat rules", () => {
    expect(waveTitle(0, 3, true)).toBe("Practice");
    expect(waveTitle(2, 3, false)).toBe("Round 2 of 3");
    expect(waveTitle(3, 3, false)).toBe("Final");
    expect(advanceRule(1)).toBe("Winner goes through");
    expect(advanceRule(2)).toBe("Top 2 go through");
    expect([1, 2, 3, 4, 11, 12, 13, 21].map(ordinal)).toEqual(["1st", "2nd", "3rd", "4th", "11th", "12th", "13th", "21st"]);
  });

  it("knows who was drawn into the bracket", () => {
    const bracket = { rounds: [{ heats: [{ playerIds: ["a", "b"] }] }, { heats: [{ playerIds: ["", ""] }] }] };
    expect(isInBracket(bracket, "a")).toBe(true);
    expect(isInBracket(bracket, "late")).toBe(false);
    expect(isInBracket(null, "a")).toBe(false);
  });

  it("describes a decided heat neutrally for spectators", () => {
    const base = { matchId: "m", heatId: "m", wave: 1, practice: false, isFinal: false, advancerCount: 1, durationMs: 9000, walkover: false };
    const s = (playerId: string, name: string, taps: number, advanced: boolean) => ({ playerId, name, taps, advanced, forfeited: false });
    expect(describeHeatResult({ ...base, advancingIds: ["a"], standings: [s("a", "Alex", 9, true), s("b", "Blair", 7, false)] }))
      .toBe("Alex beats Blair");
    expect(describeHeatResult({ ...base, advancerCount: 2, advancingIds: ["c", "d"], standings: [s("c", "Casey", 9, true), s("d", "Drew", 8, true), s("e", "Eli", 2, false)] }))
      .toBe("Casey and Drew go through");
    expect(describeHeatResult({ ...base, advancingIds: ["c"], standings: [s("c", "Casey", 9, true), s("d", "Drew", 8, false), s("e", "Eli", 2, false)] }))
      .toBe("Casey wins the heat");
    expect(describeHeatResult({ ...base, isFinal: true, advancingIds: ["a"], standings: [s("a", "Alex", 9, true), s("b", "Blair", 7, false)] }))
      .toBe("Alex wins the final");
    expect(describeHeatResult({ ...base, practice: true, advancingIds: ["b"], standings: [s("b", "Blair", 9, true), s("a", "Alex", 7, false)] }))
      .toBe("Blair was fastest");
    expect(describeHeatResult({ ...base, walkover: true, advancingIds: ["a"], standings: [s("a", "Alex", 0, true), s("b", "Blair", 0, false)] }))
      .toBe("Alex goes through on a walkover");
  });
});
