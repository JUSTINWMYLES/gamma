import { describe, expect, it } from "vitest";
import {
  alsoCountsLine,
  claimLine,
  fragmentFontSize,
  judgeWordsLine,
  otherWords,
  teamNoteText,
  totalsLine,
  judgedByLine,
  mergeClaim,
  phoneOutcome,
  piecesLabel,
  remainingMsAtArrival,
  resultHeadline,
  teamLabel,
  verdictSummary,
} from "./wordBuild";
import type { WbClaim, WbResultMsg, WbTeamResult } from "./wordBuild";

const claim = (c: Partial<WbClaim>): WbClaim => ({
  teamId: "team-a",
  judgeTeamId: "team-b",
  selfJudge: false,
  elapsedMs: 23_400,
  doneByName: "Mia",
  judgeHolderName: "Sam",
  verdict: null,
  source: null,
  byName: null,
  ...c,
});

const team = (r: Partial<WbTeamResult>): WbTeamResult => ({
  teamId: "team-a",
  finished: true,
  completionTimeMs: 1,
  elapsedMs: 23_400,
  verdict: true,
  verdictSource: "judge",
  judgeTeamId: "team-b",
  judgedBy: "Sam",
  points: 0,
  playerIds: [],
  playerNames: [],
  ...r,
});

const result = (teams: Partial<WbTeamResult>[], winnerTeamId: string | null): WbResultMsg => ({
  teamResults: teams.map(team),
  winnerTeamId,
  scores: {},
  correctWord: "PLANET",
  validWords: ["PLANET"],
});

describe("labels", () => {
  it("names teams and pieces without giving a position", () => {
    expect(teamLabel("team-a")).toBe("Team A");
    expect(teamLabel("team-b")).toBe("Team B");
    expect(piecesLabel(4)).toBe("One of 4 pieces");
    expect(piecesLabel(4)).not.toMatch(/\d+ of/);
    expect(piecesLabel(1)).toBe("You hold the whole word");
  });

  it("shrinks the letters as fragments grow", () => {
    expect(fragmentFontSize(2)).not.toBe(fragmentFontSize(3));
    expect(fragmentFontSize(6)).toBe(fragmentFontSize(9));
  });
});

describe("remainingMsAtArrival", () => {
  const now = 1_000_000;

  it("uses the server clock while it agrees with the message", () => {
    // 20.2 s in by the server clock, message says 40 s left of 60.
    expect(remainingMsAtArrival(now, { serverTimestamp: now - 20_200, roundDurationMs: 60_000, remainingMs: 40_000 })).toBe(39_800);
  });

  it("falls back to the message's time left when this clock is off", () => {
    // Device clock 30 s ahead: the timestamp looks 50 s old.
    expect(remainingMsAtArrival(now, { serverTimestamp: now - 50_000, roundDurationMs: 60_000, remainingMs: 40_000 })).toBe(40_000);
    // Wildly off: outside the window entirely.
    expect(remainingMsAtArrival(now, { serverTimestamp: now + 3_600_000, roundDurationMs: 60_000, remainingMs: 12_000 })).toBe(12_000);
  });

  it("never shows 0 at the start of a round (the full time is there at once)", () => {
    expect(remainingMsAtArrival(now, { roundDurationMs: 60_000, remainingMs: 60_000 })).toBe(60_000);
    expect(remainingMsAtArrival(now, { roundDurationMs: 45_000 })).toBe(45_000);
  });

  it("clamps nonsense", () => {
    expect(remainingMsAtArrival(now, { roundDurationMs: 60_000, remainingMs: -5 })).toBe(0);
    expect(remainingMsAtArrival(now, { roundDurationMs: 60_000, remainingMs: 90_000 })).toBe(60_000);
  });
});

describe("judging", () => {
  it("merges a verdict into the claim list by team", () => {
    const list = [claim({}), claim({ teamId: "team-b", judgeTeamId: "team-a" })];
    const next = mergeClaim(list, claim({ verdict: true, source: "judge", byName: "Sam" }));
    expect(next).toHaveLength(2);
    expect(next[0].verdict).toBe(true);
    expect(list[0].verdict).toBeNull();
    expect(mergeClaim([], claim({}))).toHaveLength(1);
  });

  it("says who judges and what they said", () => {
    expect(claimLine(claim({}))).toEqual({ text: "Team B is judging…", tone: "pending" });
    expect(claimLine(claim({ verdict: true, source: "judge" }))).toEqual({ text: "Team B says CORRECT", tone: "correct" });
    expect(claimLine(claim({ verdict: false, source: "judge" }))).toEqual({ text: "Team B says WRONG", tone: "wrong" });
    // One team left: it confirms itself, and the TV shows its claim.
    const self = claim({ judgeTeamId: "team-a", selfJudge: true });
    expect(claimLine(self).text).toBe("Team A is checking their word…");
    expect(claimLine({ ...self, verdict: true, source: "self" }).text).toBe("Team A says CORRECT");
    expect(claimLine(claim({ verdict: true, source: "unchallenged" })).text).toBe("No objection — it counts");
  });
});

describe("results", () => {
  it("headlines the winner, or says nobody scored", () => {
    expect(resultHeadline(result([{ points: 100 }, { teamId: "team-b", points: 50 }], "team-a"))).toBe("Team A wins the round!");
    expect(resultHeadline(result([{ verdict: false }, { teamId: "team-b", finished: false }], null))).toBe("No correct words this round");
    expect(resultHeadline(result([{ finished: false }, { teamId: "team-b", finished: false }], null))).toBe("Time's up — nobody locked in");
  });

  it("summarises each team's row", () => {
    expect(verdictSummary(team({}))).toEqual({ icon: "check", text: "Correct · 23.4 s" });
    expect(verdictSummary(team({ verdictSource: "unchallenged" })).text).toBe("Unchallenged · 23.4 s");
    expect(verdictSummary(team({ verdict: false }))).toEqual({ icon: "close", text: "Wrong · 23.4 s" });
    expect(verdictSummary(team({ finished: false, verdict: null }))).toEqual({ icon: "timer", text: "Didn't lock in" });
    expect(judgedByLine(team({}))).toBe("Judged by Team B (Sam)");
    expect(judgedByLine(team({ verdictSource: "self", judgedBy: "Mia" }))).toBe("Checked by Team A (Mia)");
  });

  it("tells each phone how its team did", () => {
    const r = result([{ points: 100 }, { teamId: "team-b", points: 50 }], "team-a");
    expect(phoneOutcome(r, "team-a")).toMatchObject({ tone: "win", points: 100 });
    expect(phoneOutcome(r, "team-b")).toMatchObject({ tone: "second", points: 50 });
    expect(phoneOutcome(r, "")).toMatchObject({ tone: "spectator", points: 0 });
    const lost = result([{ verdict: false }, { teamId: "team-b", finished: false, verdict: null }], null);
    expect(phoneOutcome(lost, "team-a")).toMatchObject({ tone: "lose", headline: "Judged wrong" });
    expect(phoneOutcome(lost, "team-b")).toMatchObject({ tone: "lose", headline: "Didn't lock in" });
  });
});

describe("valid arrangements", () => {
  it("lists the other words that count, per team when the teams' pieces differ", () => {
    expect(alsoCountsLine("PIZZA", { "team-a": ["PIZZA"], "team-b": ["PIZZA"] })).toBe("");
    expect(alsoCountsLine("SPACE", { "team-a": ["SPACE", "CAPES", "PACES"], "team-b": ["SPACE", "CAPES", "PACES"] })).toBe(
      "Also counts: CAPES · PACES",
    );
    expect(alsoCountsLine("OCEAN", { "team-a": ["OCEAN", "CANOE"], "team-b": ["OCEAN"] })).toBe(
      "Team A could also spell CANOE",
    );
    // An older payload with only the union.
    expect(alsoCountsLine("LEMON", undefined, ["LEMON", "MELON"])).toBe("Also counts: MELON");
    expect(otherWords(["OCEAN", "CANOE"], "OCEAN")).toEqual(["CANOE"]);
  });

  it("tells the judges which words count", () => {
    expect(judgeWordsLine(["PLANET"])).toBe("");
    expect(judgeWordsLine(undefined)).toBe("");
    expect(judgeWordsLine(["OCEAN", "CANOE"])).toBe("OCEAN or CANOE — both count.");
    expect(judgeWordsLine(["SPACE", "CAPES", "PACES"])).toBe("SPACE, CAPES or PACES — any of them counts.");
  });
});

describe("fixed teams", () => {
  it("explains a phone's team once, and says nothing when it's unchanged", () => {
    expect(teamNoteText("drawn", "team-a")).toBe("Your team for the whole game");
    expect(teamNoteText("joined", "team-b")).toBe("You've joined Team B");
    expect(teamNoteText("moved", "team-a")).toMatch(/moved to Team A/);
    expect(teamNoteText("kept", "team-a")).toBe("");
    expect(teamNoteText(undefined, "team-a")).toBe("");
  });

  it("formats the game totals", () => {
    expect(totalsLine({ "team-b": 50, "team-a": 150 })).toBe("Team A 150 · Team B 50");
    expect(totalsLine({})).toBe("");
    expect(totalsLine(undefined)).toBe("");
  });
});
