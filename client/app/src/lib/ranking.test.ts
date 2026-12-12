import { describe, expect, it } from "vitest";
import { teamWinName } from "./ranking";
import { DEFAULT_PLAYER_STATE, type PlayerState } from "../../../shared/types";

const p = (id: string, score: number, teamName = ""): PlayerState => ({ ...DEFAULT_PLAYER_STATE, id, name: id, score, teamName });

describe("teamWinName", () => {
  it("names the team when every top scorer is on it", () => {
    expect(teamWinName([p("a", 300, "Zoomy Hawks"), p("b", 300, "Zoomy Hawks"), p("c", 90, "Sky Pals")])).toBe("Zoomy Hawks");
  });
  it("is null for a solo winner", () => {
    expect(teamWinName([p("a", 300, "Team A"), p("b", 200, "Team A")])).toBeNull();
  });
  it("is null when the tied players are on different teams or none", () => {
    expect(teamWinName([p("a", 300, "Team A"), p("b", 300, "Team B")])).toBeNull();
    expect(teamWinName([p("a", 300), p("b", 300)])).toBeNull();
    expect(teamWinName([p("a", 300, "Team A"), p("b", 300)])).toBeNull();
  });
});
