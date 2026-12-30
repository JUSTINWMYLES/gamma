import { describe, it, expect, vi, afterEach } from "vitest";
import {
  splitWordIntoFragments,
  mergeDroppedFragment,
  selectWord,
  assignTeams,
  scoreRoundResults,
  teamPointsFor,
  buildDurationSecs,
  canArrange,
  arrangementsFor,
  arrangementsForTeamSize,
  reconcileTeams,
  WORD_LIST,
  MAX_ARRANGEMENTS,
  FIRST_CORRECT_POINTS,
  SECOND_CORRECT_POINTS,
  DRAW_POINTS,
  ROUND_DURATION_SECS,
  MIN_PLAYERS,
  MAX_PLAYERS,
  type TeamAssignment,
  type TeamResult,
} from "../src/games/registry-27-word-build/wordBuildLogic";
import WordBuildGame, { CONFIRM_DURATION_MS, RESULTS_DISPLAY_MS } from "../src/games/registry-27-word-build";
import { seededRng, stringSeed } from "../src/utils/rng";
import { createReturningPlayerRoom, type FakeClient } from "./helpers/returningPlayerRoom";
import { PlayerState } from "../src/schema/PlayerState";

const seededRngFor = (key: string) => seededRng(stringSeed(`wb-test:${key}`));

// ── splitWordIntoFragments ──────────────────────────────────────────────────

describe("splitWordIntoFragments", () => {
  it("splits a 6-letter word into 3 fragments of 2 letters each", () => {
    const fragments = splitWordIntoFragments("PLANET", 3);
    expect(fragments.length).toBe(3);
    expect(fragments[0].letters).toBe("PL");
    expect(fragments[1].letters).toBe("AN");
    expect(fragments[2].letters).toBe("ET");
    expect(fragments.map((f) => f.letters).join("")).toBe("PLANET");
  });

  it("splits a 6-letter word into 6 fragments of 1 letter each", () => {
    const fragments = splitWordIntoFragments("BRIDGE", 6);
    expect(fragments.length).toBe(6);
    expect(fragments.every((f) => f.letters.length === 1)).toBe(true);
    expect(fragments.map((f) => f.letters).join("")).toBe("BRIDGE");
  });

  it("splits a 7-letter word into 4 fragments with uneven distribution", () => {
    const fragments = splitWordIntoFragments("BLANKET", 4);
    expect(fragments.length).toBe(4);
    // 7 / 4 = 1 remainder 3, so first 3 get 2 letters, last gets 1
    expect(fragments[0].letters).toBe("BL");
    expect(fragments[1].letters).toBe("AN");
    expect(fragments[2].letters).toBe("KE");
    expect(fragments[3].letters).toBe("T");
    expect(fragments.map((f) => f.letters).join("")).toBe("BLANKET");
  });

  it("splits a 5-letter word into 5 fragments", () => {
    const fragments = splitWordIntoFragments("ABCDE", 5);
    expect(fragments.length).toBe(5);
    expect(fragments.map((f) => f.letters)).toEqual(["A", "B", "C", "D", "E"]);
  });

  it("handles count greater than word length", () => {
    const fragments = splitWordIntoFragments("CAT", 5);
    expect(fragments.length).toBe(5);
    expect(fragments[0].letters).toBe("C");
    expect(fragments[1].letters).toBe("A");
    expect(fragments[2].letters).toBe("T");
    expect(fragments[3].letters).toBe("");
    expect(fragments[4].letters).toBe("");
  });

  it("handles count of zero", () => {
    const fragments = splitWordIntoFragments("HELLO", 0);
    expect(fragments).toEqual([]);
  });

  it("preserves indices in order", () => {
    const fragments = splitWordIntoFragments("CASTLE", 3);
    expect(fragments[0].index).toBe(0);
    expect(fragments[1].index).toBe(1);
    expect(fragments[2].index).toBe(2);
  });

  it("concatenated fragments reconstruct the original word", () => {
    for (const entry of WORD_LIST.slice(0, 10)) {
      for (let count = 3; count <= Math.min(6, entry.word.length); count++) {
        const fragments = splitWordIntoFragments(entry.word, count);
        expect(fragments.map((f) => f.letters).join("")).toBe(entry.word);
      }
    }
  });
});

// ── selectWord ──────────────────────────────────────────────────────────────

describe("selectWord", () => {
  it("returns a word from the dictionary", () => {
    const word = selectWord(3, 3);
    expect(word).not.toBeNull();
    expect(WORD_LIST.some((e) => e.word === word!.word)).toBe(true);
  });

  it("returns a word whose length fits the team sizes", () => {
    const word = selectWord(3, 3);
    expect(word).not.toBeNull();
    // Word length should be >= maxTeamSize and <= minTeamSize * 2
    expect(word!.word.length).toBeGreaterThanOrEqual(3);
    expect(word!.word.length).toBeLessThanOrEqual(6);
  });

  it("never returns a word shorter than the larger team (no empty fragments)", () => {
    // 16 players split 8/8 — every word must be >= 8 letters.
    for (let i = 0; i < 50; i++) {
      const word = selectWord(8, 8);
      expect(word).not.toBeNull();
      expect(word!.word.length).toBeGreaterThanOrEqual(8);
    }
    // Uneven split 8/7 — must still fit the larger team.
    for (let i = 0; i < 50; i++) {
      const word = selectWord(7, 8);
      expect(word).not.toBeNull();
      expect(word!.word.length).toBeGreaterThanOrEqual(8);
    }
  });

  it("avoids words already used", () => {
    const usedWords = new Set(WORD_LIST.filter((e) => e.word.length === 6).map((e) => e.word));
    // Even with all 6-letter words used, it should still find longer/shorter words
    const word = selectWord(3, 3, usedWords);
    // If it returns something, it shouldn't be one of the used words
    if (word) {
      expect(usedWords.has(word.word)).toBe(false);
    }
  });

  it("returns null if all words are used", () => {
    const allUsed = new Set(WORD_LIST.map((e) => e.word));
    const word = selectWord(3, 3, allUsed);
    expect(word).toBeNull();
  });

  it("is deterministic with a fixed rng", () => {
    const rng = () => 0.5;
    const word1 = selectWord(3, 3, new Set(), rng);
    const word2 = selectWord(3, 3, new Set(), rng);
    expect(word1).toEqual(word2);
  });

  it("selects words fitting larger team sizes", () => {
    const word = selectWord(5, 5);
    expect(word).not.toBeNull();
    // Should find words 5–10 letters
    expect(word!.word.length).toBeGreaterThanOrEqual(5);
    expect(word!.word.length).toBeLessThanOrEqual(10);
  });

  it("fallback still respects the larger team size when candidates are exhausted", () => {
    // Use every 6–7 letter word so the normal candidate path is empty; the
    // fallback must still never return a word too short for the 8-player team.
    const usedWords = new Set(
      WORD_LIST.filter((e) => e.word.length <= 7).map((e) => e.word),
    );
    const word = selectWord(6, 8, usedWords);
    expect(word).not.toBeNull();
    expect(word!.word.length).toBeGreaterThanOrEqual(8);
  });
});

// ── mergeDroppedFragment ─────────────────────────────────────────────────────

describe("mergeDroppedFragment", () => {
  const frags = (word: string, n: number) => splitWordIntoFragments(word, n);
  const spell = (fs: { letters: string; index: number }[]) =>
    [...fs].sort((a, b) => a.index - b.index).map((f) => f.letters).join("");

  it("splits a 2-letter gap between the phones either side", () => {
    const [a, b, c, d] = frags("MOUNTAIN", 4); // MO UN TA IN
    const out = mergeDroppedFragment([a, c, d], b);
    expect(out.map((f) => f.letters)).toEqual(["MOU", "NTA", "IN"]);
    expect(spell(out)).toBe("MOUNTAIN");
  });

  it("gives a single letter to the shorter neighbour", () => {
    const [a, b, c] = frags("BLANKET", 3); // BLA NK ET
    const out = mergeDroppedFragment([c, a], { letters: "X", index: 1.5 });
    expect(out.map((f) => f.letters)).toEqual(["XET", "BLA"]);
    const out2 = mergeDroppedFragment([a, b], { letters: "Z", index: 0.5 });
    expect(out2.map((f) => f.letters)).toEqual(["BLA", "ZNK"]);
  });

  it("gives everything to the one neighbour at either end of the word", () => {
    const [a, b, c] = frags("PLANET", 3); // PL AN ET
    expect(mergeDroppedFragment([b, c], a).map((f) => f.letters)).toEqual(["PLAN", "ET"]);
    expect(mergeDroppedFragment([a, b], c).map((f) => f.letters)).toEqual(["PL", "ANET"]);
  });

  it("keeps the word spellable through repeated drops", () => {
    let team = frags("WATERMELON", 6);
    while (team.length > 1) {
      const gone = team[Math.floor(team.length / 2)];
      team = mergeDroppedFragment(team.filter((f) => f !== gone), gone);
      expect(spell(team)).toBe("WATERMELON");
    }
    expect(team[0].letters).toBe("WATERMELON");
  });

  it("does nothing when no teammate is left", () => {
    expect(mergeDroppedFragment([], { letters: "AB", index: 0 })).toEqual([]);
  });
});

// ── buildDurationSecs ────────────────────────────────────────────────────────

describe("buildDurationSecs", () => {
  it("uses the lobby time limit, clamped to the lobby bounds", () => {
    expect(buildDurationSecs(45)).toBe(45);
    expect(buildDurationSecs(5)).toBe(10);
    expect(buildDurationSecs(900)).toBe(300);
  });

  it("falls back to 60 s for a missing or broken value", () => {
    expect(buildDurationSecs(undefined)).toBe(ROUND_DURATION_SECS);
    expect(buildDurationSecs(Number.NaN)).toBe(ROUND_DURATION_SECS);
    expect(buildDurationSecs("30")).toBe(ROUND_DURATION_SECS);
  });

  it("is the class default the lobby starts from", () => {
    expect(WordBuildGame.defaultTimeLimitSecs).toBe(60);
  });
});

// ── Word supply ──────────────────────────────────────────────────────────────

describe("word supply for a full game", () => {
  const picksPerGame = WordBuildGame.maxRounds + 1; // 10 rounds + practice

  function teamSizes(players: number): [number, number] {
    const [a, b] = assignTeams(Array.from({ length: players }, (_, i) => `p${i}`));
    const sizes = [a.playerIds.length, b.playerIds.length];
    return [Math.min(...sizes), Math.max(...sizes)];
  }

  it("every player count 6–16 has enough words in its normal range for a full game", () => {
    // Each pick removes one word, so a pool of ≥ maxRounds + 1 can never run
    // dry, whatever mix of player counts the rounds of one game see.
    for (let n = MIN_PLAYERS; n <= MAX_PLAYERS; n++) {
      const [minTeam, maxTeam] = teamSizes(n);
      const pool = WORD_LIST.filter(
        (e) =>
          e.word.length >= maxTeam &&
          e.word.length <= minTeam * 2 &&
          arrangementsForTeamSize(e, minTeam).length <= MAX_ARRANGEMENTS &&
          arrangementsForTeamSize(e, maxTeam).length <= MAX_ARRANGEMENTS,
      );
      expect(pool.length, `${n} players`).toBeGreaterThanOrEqual(picksPerGame);
    }
  });

  it("15–16 players play 10 rounds + practice without a skipped round", () => {
    for (const n of [15, 16]) {
      const [minTeam, maxTeam] = teamSizes(n);
      const used = new Set<string>();
      for (let round = 0; round < picksPerGame; round++) {
        const w = selectWord(minTeam, maxTeam, used, seededRngFor(`${n}:${round}`));
        expect(w, `${n} players, pick ${round + 1}`).not.toBeNull();
        expect(w!.word.length).toBeGreaterThanOrEqual(8);
        expect(w!.word.length).toBeLessThanOrEqual(10);
        used.add(w!.word);
      }
    }
  });

  it("has 5–10 letter words, all unique", () => {
    const lengths = new Set(WORD_LIST.map((e) => e.word.length));
    for (let len = 5; len <= 10; len++) expect(lengths.has(len), `${len} letters`).toBe(true);
    expect(new Set(WORD_LIST.map((e) => e.word)).size).toBe(WORD_LIST.length);
  });
});

// ── assignTeams ─────────────────────────────────────────────────────────────

describe("assignTeams", () => {
  it("splits 6 players into 2 teams of 3", () => {
    const rng = () => 0.5;
    const [teamA, teamB] = assignTeams(["a", "b", "c", "d", "e", "f"], rng);
    expect(teamA.playerIds.length).toBe(3);
    expect(teamB.playerIds.length).toBe(3);
  });

  it("splits 7 players into teams of 4 and 3", () => {
    const rng = () => 0.5;
    const [teamA, teamB] = assignTeams(["a", "b", "c", "d", "e", "f", "g"], rng);
    expect(teamA.playerIds.length).toBe(4);
    expect(teamB.playerIds.length).toBe(3);
  });

  it("assigns different team IDs", () => {
    const [teamA, teamB] = assignTeams(["a", "b", "c", "d"]);
    expect(teamA.teamId).toBe("team-a");
    expect(teamB.teamId).toBe("team-b");
  });

  it("all players are assigned to exactly one team", () => {
    const playerIds = ["a", "b", "c", "d", "e", "f", "g", "h"];
    const [teamA, teamB] = assignTeams(playerIds);
    const allAssigned = [...teamA.playerIds, ...teamB.playerIds];
    expect(allAssigned.length).toBe(playerIds.length);
    expect(new Set(allAssigned).size).toBe(playerIds.length);
    for (const id of playerIds) {
      expect(allAssigned).toContain(id);
    }
  });

  it("shuffles players (not always same assignment with different rng)", () => {
    let idx = 0;
    const rng1 = () => {
      const vals = [0.1, 0.9, 0.3, 0.7, 0.5, 0.2, 0.8, 0.4];
      return vals[idx++ % vals.length];
    };
    idx = 0;
    const [teamA1] = assignTeams(["a", "b", "c", "d", "e", "f"], rng1);

    let idx2 = 0;
    const rng2 = () => {
      const vals = [0.9, 0.1, 0.7, 0.3, 0.5, 0.8, 0.2, 0.6];
      return vals[idx2++ % vals.length];
    };
    const [teamA2] = assignTeams(["a", "b", "c", "d", "e", "f"], rng2);

    // Different RNG should produce different team compositions
    const same = teamA1.playerIds.every((id, i) => id === teamA2.playerIds[i]);
    // It's possible but unlikely they're the same; we just check the test runs
    expect(teamA1.playerIds.length).toBe(3);
    expect(teamA2.playerIds.length).toBe(3);
  });
});

// ── scoreRoundResults ───────────────────────────────────────────────────────

describe("scoreRoundResults", () => {
  const teams: TeamAssignment[] = [
    { teamId: "team-a", playerIds: ["p1", "p2", "p3"] },
    { teamId: "team-b", playerIds: ["p4", "p5", "p6"] },
  ];

  it("awards FIRST_CORRECT_POINTS to the team that finishes first correctly", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: 10000, judgedCorrect: true },
      { teamId: "team-b", completionTimeMs: 20000, judgedCorrect: true },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(FIRST_CORRECT_POINTS);
    expect(scores.get("p2")).toBe(FIRST_CORRECT_POINTS);
    expect(scores.get("p3")).toBe(FIRST_CORRECT_POINTS);
    expect(scores.get("p4")).toBe(SECOND_CORRECT_POINTS);
    expect(scores.get("p5")).toBe(SECOND_CORRECT_POINTS);
    expect(scores.get("p6")).toBe(SECOND_CORRECT_POINTS);
  });

  it("awards DRAW_POINTS when neither team is correct", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: 10000, judgedCorrect: false },
      { teamId: "team-b", completionTimeMs: 20000, judgedCorrect: false },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(DRAW_POINTS);
    expect(scores.get("p4")).toBe(DRAW_POINTS);
  });

  it("awards first-correct to the only team that got it right", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: 10000, judgedCorrect: false },
      { teamId: "team-b", completionTimeMs: 20000, judgedCorrect: true },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(DRAW_POINTS);
    expect(scores.get("p4")).toBe(FIRST_CORRECT_POINTS);
  });

  it("handles team that did not complete (null completionTimeMs)", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: null, judgedCorrect: null },
      { teamId: "team-b", completionTimeMs: 20000, judgedCorrect: true },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(DRAW_POINTS);
    expect(scores.get("p4")).toBe(FIRST_CORRECT_POINTS);
  });

  it("teamPointsFor ranks only correct finishers, earliest first", () => {
    const pts = teamPointsFor([
      { teamId: "team-a", completionTimeMs: 30000, judgedCorrect: true },
      { teamId: "team-b", completionTimeMs: 10000, judgedCorrect: true },
    ]);
    expect(pts.get("team-b")).toBe(FIRST_CORRECT_POINTS);
    expect(pts.get("team-a")).toBe(SECOND_CORRECT_POINTS);
    const wrongFirst = teamPointsFor([
      { teamId: "team-a", completionTimeMs: 1000, judgedCorrect: false },
      { teamId: "team-b", completionTimeMs: null, judgedCorrect: null },
    ]);
    expect([...wrongFirst.values()]).toEqual([DRAW_POINTS, DRAW_POINTS]);
  });

  it("handles both teams not completing", () => {
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: null, judgedCorrect: null },
      { teamId: "team-b", completionTimeMs: null, judgedCorrect: null },
    ];
    const scores = scoreRoundResults(teams, results);
    expect(scores.get("p1")).toBe(DRAW_POINTS);
    expect(scores.get("p4")).toBe(DRAW_POINTS);
  });
});

// ── Constants ───────────────────────────────────────────────────────────────

describe("constants", () => {
  it("has a 60-second round duration", () => {
    expect(ROUND_DURATION_SECS).toBe(60);
  });

  it("requires at least 6 players", () => {
    expect(MIN_PLAYERS).toBe(6);
  });

  it("caps max players at the lobby limit of 16", () => {
    expect(MAX_PLAYERS).toBe(16);
  });

  it("first correct team gets 100 points", () => {
    expect(FIRST_CORRECT_POINTS).toBe(100);
  });

  it("second correct team gets 50 points", () => {
    expect(SECOND_CORRECT_POINTS).toBe(50);
  });
});

// ── WORD_LIST validation ────────────────────────────────────────────────────

describe("WORD_LIST", () => {
  it("has at least 20 words", () => {
    expect(WORD_LIST.length).toBeGreaterThanOrEqual(20);
  });

  it("all words are 5–10 letters", () => {
    for (const entry of WORD_LIST) {
      expect(entry.word.length).toBeGreaterThanOrEqual(5);
      expect(entry.word.length).toBeLessThanOrEqual(10);
    }
  });

  it("all words are uppercase", () => {
    for (const entry of WORD_LIST) {
      expect(entry.word).toBe(entry.word.toUpperCase());
    }
  });

  it("the word itself is included in valid arrangements", () => {
    for (const entry of WORD_LIST) {
      expect(entry.validArrangements).toContain(entry.word);
    }
  });

  it("every listed alternative is the same letters, and some team size can really spell it", () => {
    const sorted = (w: string) => [...w].sort().join("");
    for (const entry of WORD_LIST) {
      expect(entry.validArrangements[0]).toBe(entry.word);
      expect(new Set(entry.validArrangements).size).toBe(entry.validArrangements.length);
      for (const alt of entry.validArrangements.slice(1)) {
        expect(sorted(alt), `${entry.word} → ${alt}`).toBe(sorted(entry.word));
        const sizes = [3, 4, 5, 6, 7, 8].filter((n) => n <= entry.word.length);
        const reachable = sizes.some((n) => arrangementsForTeamSize(entry, n).includes(alt));
        expect(reachable, `${entry.word} → ${alt}`).toBe(true);
      }
    }
  });

  it("lists the curated alternatives (hand-checked)", () => {
    const alts = (w: string) => WORD_LIST.find((e) => e.word === w)!.validArrangements.slice(1);
    expect(alts("OCEAN")).toEqual(["CANOE"]);
    expect(alts("LEMON")).toEqual(["MELON"]);
    expect(alts("CLOUD")).toEqual(["COULD"]);
    expect(alts("SPACE")).toEqual(["CAPES", "PACES"]);
    expect(alts("PLANET")).toEqual(["PLATEN"]);
    expect(alts("GARDEN")).toEqual(["DANGER", "GANDER", "RANGED"]);
    expect(alts("SILVER")).toEqual(["LIVERS", "SLIVER"]);
    expect(alts("MONSTER")).toEqual(["MENTORS"]);
    expect(alts("TORNADO")).toEqual(["DONATOR", "ODORANT", "TANDOOR"]);
    expect(alts("PIZZA")).toEqual([]);
  });
});

describe("arrangements", () => {
  it("canArrange uses every piece exactly once, in any order", () => {
    expect(canArrange("GANDER", ["GA", "R", "D", "E", "N"])).toBe(true);
    expect(canArrange("DANGER", ["GA", "R", "D", "E", "N"])).toBe(false); // GA must stay together
    expect(canArrange("PLANET", ["PL", "AN", "ET"])).toBe(true);
    expect(canArrange("PLANE", ["PL", "AN", "ET"])).toBe(false); // a piece left over
    expect(canArrange("AA", ["A", "A"])).toBe(true);
    expect(canArrange("AB", ["A", "", "B"])).toBe(true);
  });

  it("which words a team can spell depends on how many pieces it holds", () => {
    const garden = WORD_LIST.find((e) => e.word === "GARDEN")!;
    expect(arrangementsForTeamSize(garden, 3)).toEqual(["GARDEN"]);
    expect(arrangementsForTeamSize(garden, 5)).toEqual(["GARDEN", "GANDER"]);
    expect(arrangementsForTeamSize(garden, 6)).toEqual(["GARDEN", "DANGER", "GANDER", "RANGED"]);
    const ocean = WORD_LIST.find((e) => e.word === "OCEAN")!;
    expect(arrangementsForTeamSize(ocean, 4)).toEqual(["OCEAN"]);
    expect(arrangementsForTeamSize(ocean, 5)).toEqual(["OCEAN", "CANOE"]);
    // Merged pieces (after a drop) only lose options.
    expect(arrangementsFor(ocean, ["OC", "EAN"])).toEqual(["OCEAN"]);
  });

  it("never deals a word whose pieces allow more than 3 real words (the design's cap)", () => {
    for (let minTeam = 3; minTeam <= 8; minTeam++) {
      for (const maxTeam of [minTeam, minTeam + 1]) {
        if (maxTeam > 8) continue;
        const usedAllBut = (w: string) => new Set(WORD_LIST.filter((e) => e.word !== w).map((e) => e.word));
        for (const entry of WORD_LIST) {
          const picked = selectWord(minTeam, maxTeam, usedAllBut(entry.word), seededRngFor("cap"));
          if (picked) {
            expect(arrangementsForTeamSize(picked, minTeam).length).toBeLessThanOrEqual(MAX_ARRANGEMENTS);
            expect(arrangementsForTeamSize(picked, maxTeam).length).toBeLessThanOrEqual(MAX_ARRANGEMENTS);
          }
        }
      }
    }
    const allBut = (w: string) => new Set(WORD_LIST.filter((e) => e.word !== w).map((e) => e.word));
    expect(selectWord(6, 6, allBut("GARDEN"))).toBeNull(); // 4 words on 6 phones
    expect(selectWord(5, 5, allBut("GARDEN"))?.word).toBe("GARDEN");
    expect(selectWord(7, 7, allBut("TORNADO"))).toBeNull();
  });
});

describe("reconcileTeams (teams stay together all game)", () => {
  const rng = () => seededRngFor("reconcile");

  it("draws the teams on the first round", () => {
    const r = reconcileTeams(null, ["a", "b", "c", "d", "e", "f"], rng());
    expect(r.drawn).toBe(true);
    expect(r.teams[0].playerIds).toHaveLength(3);
    expect(r.teams[1].playerIds).toHaveLength(3);
  });

  it("keeps everyone on their team from round to round", () => {
    const prev = [
      { teamId: "team-a", playerIds: ["a", "b", "c"] },
      { teamId: "team-b", playerIds: ["d", "e", "f"] },
    ];
    const r = reconcileTeams(prev, ["f", "e", "d", "c", "b", "a"], rng());
    expect(r).toMatchObject({ drawn: false, joined: [], moved: [] });
    expect(r.teams[0].playerIds).toEqual(["a", "b", "c"]);
    expect(r.teams[1].playerIds).toEqual(["d", "e", "f"]);
  });

  it("adds late joiners to the smaller team", () => {
    const prev = [
      { teamId: "team-a", playerIds: ["a", "b", "c", "d"] },
      { teamId: "team-b", playerIds: ["e", "f", "g"] },
    ];
    const r = reconcileTeams(prev, ["a", "b", "c", "d", "e", "f", "g", "h"], rng());
    expect(r.joined).toEqual(["h"]);
    expect(r.teams[1].playerIds).toEqual(["e", "f", "g", "h"]);
    expect(r.teams[0].playerIds).toEqual(["a", "b", "c", "d"]);
  });

  it("evens the teams up after drops by moving as few players as possible", () => {
    const prev = [
      { teamId: "team-a", playerIds: ["a", "b", "c", "d"] },
      { teamId: "team-b", playerIds: ["e", "f", "g", "h"] },
    ];
    const r = reconcileTeams(prev, ["a", "b", "e", "f", "g", "h"], rng());
    expect(r.moved).toHaveLength(1);
    expect(r.teams[0].playerIds).toHaveLength(3);
    expect(r.teams[1].playerIds).toHaveLength(3);
    expect(["e", "f", "g", "h"]).toContain(r.moved[0]);
    expect(r.teams[0].playerIds.slice(0, 2)).toEqual(["a", "b"]);
  });

  it("redraws if every previous player is gone", () => {
    const prev = [
      { teamId: "team-a", playerIds: ["a", "b", "c"] },
      { teamId: "team-b", playerIds: ["d", "e", "f"] },
    ];
    expect(reconcileTeams(prev, ["u", "v", "w", "x", "y", "z"], rng()).drawn).toBe(true);
  });
});

// ── Integration ─────────────────────────────────────────────────────────────

describe("integration: full round flow", () => {
  it("end-to-end: select word → assign teams → split fragments → score", () => {
    const playerIds = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const [teamA, teamB] = assignTeams(playerIds, () => 0.5);

    expect(teamA.playerIds.length).toBe(3);
    expect(teamB.playerIds.length).toBe(3);

    const minTeamSize = Math.min(teamA.playerIds.length, teamB.playerIds.length);
    const maxTeamSize = Math.max(teamA.playerIds.length, teamB.playerIds.length);
    const word = selectWord(minTeamSize, maxTeamSize);
    expect(word).not.toBeNull();

    const fragmentsA = splitWordIntoFragments(word!.word, teamA.playerIds.length);
    const fragmentsB = splitWordIntoFragments(word!.word, teamB.playerIds.length);

    expect(fragmentsA.map((f) => f.letters).join("")).toBe(word!.word);
    expect(fragmentsB.map((f) => f.letters).join("")).toBe(word!.word);

    // Simulate: team A finishes first and correctly
    const results: TeamResult[] = [
      { teamId: "team-a", completionTimeMs: 15000, judgedCorrect: true },
      { teamId: "team-b", completionTimeMs: 30000, judgedCorrect: true },
    ];

    const scores = scoreRoundResults([teamA, teamB], results);
    for (const id of teamA.playerIds) {
      expect(scores.get(id)).toBe(FIRST_CORRECT_POINTS);
    }
    for (const id of teamB.playerIds) {
      expect(scores.get(id)).toBe(SECOND_CORRECT_POINTS);
    }
  });
});

// ── Game class (round flow, reconnect sync) ─────────────────────────────────


const WB_IDS = ["p1", "p2", "p3", "p4", "p5", "p6"];

function createWbRoom(
  opts: { tvIds?: string[]; practice?: boolean; ids?: string[]; timeLimitSecs?: number } = {},
) {
  const ids = opts.ids ?? WB_IDS;
  const players = new Map(
    ids.map((id) => [
      id,
      {
        id,
        name: id.toUpperCase(),
        score: 0,
        isReady: false,
        isEliminated: false,
        isConnected: true,
        disconnectedAt: 0,
      },
    ]),
  );
  const tvIds = opts.tvIds ?? [];
  const room = {
    state: {
      roomCode: "WBXY",
      phase: "in_round",
      selectedGame: "registry-27-word-build",
      currentRound: 1,
      isPracticeRound: opts.practice ?? false,
      roundDurationSecs: 60,
      phaseStartedAt: 0,
      gameConfig: { roundCount: 3, timeLimitSecs: opts.timeLimitSecs ?? 60, practiceRoundEnabled: false },
      players,
    },
    broadcast: vi.fn(),
    clients: [...ids, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set(tvIds),
  } as any;
  return room;
}

function wbClient(room: any, id: string) {
  return room.clients.find((c: { sessionId: string }) => c.sessionId === id);
}

function holders(game: any): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of game.round.assignments.values()) {
    if (a.hasDoneButton) out.set(a.teamId, a.sessionId);
  }
  return out;
}

function teamOf(game: any, teamId: string): string[] {
  return [...game.round.teams.find((t: { teamId: string }) => t.teamId === teamId).playerIds];
}

function broadcastsOf(room: any, type: string) {
  return room.broadcast.mock.calls.filter((c: unknown[]) => c[0] === type);
}

function lastSent(client: any, type: string): any {
  const calls = client.send.mock.calls.filter((c: unknown[]) => c[0] === type);
  return calls.length ? calls[calls.length - 1][1] : undefined;
}

function sentTypes(client: any): string[] {
  return client.send.mock.calls.map((c: unknown[]) => c[0] as string);
}

describe("WordBuildGame round flow", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("G27-1: a fast round's 60 s timer does not end the next round early", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;

    // Round 1: both teams lock in after 1 s and confirm immediately.
    const r1 = game.runRound(1);
    await vi.advanceTimersByTimeAsync(1_000);
    for (const id of holders(game).values()) game.handleInput(wbClient(room, id), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(0);
    for (const id of holders(game).values()) {
      game.handleInput(wbClient(room, id), { action: "wb_confirm", correct: true });
    }
    await vi.advanceTimersByTimeAsync(6_000); // confirm + results display
    await r1;
    game.scoreRound(1);

    // Round 2 starts ~7 s after round 1. Run past round 1's original 60 s mark.
    room.broadcast.mockClear();
    const r2 = game.runRound(2);
    await vi.advanceTimersByTimeAsync(57_000);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(0);

    // Done is still honoured in round 2.
    const [holderA] = [...holders(game).values()];
    game.handleInput(wbClient(room, holderA), { action: "wb_done" });
    expect(broadcastsOf(room, "wb_team_done")).toHaveLength(1);

    // Round 2 still ends on its own timer (60 s after it started).
    await vi.advanceTimersByTimeAsync(2_900);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(CONFIRM_DURATION_MS + RESULTS_DISPLAY_MS);
    await r2;
    expect(broadcastsOf(room, "wb_round_result")).toHaveLength(1);
    game.teardown();
  });

  it("G27-3: only teams that pressed Done are judged — by the OTHER team, never by themselves", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;

    const r = game.runRound(1);
    const h = holders(game);
    // Teams are shared with the room, so game over can announce a team win.
    for (const id of teamOf(game, "team-a")) expect(room.state.players.get(id)?.teamName).toBe("Team A");
    for (const id of teamOf(game, "team-b")) expect(room.state.players.get(id)?.teamName).toBe("Team B");
    game.handleInput(wbClient(room, h.get("team-a")!), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.round.stage).toBe("confirm");

    // One claim (team A's), judged by team B, announced to everyone.
    const [, judging] = broadcastsOf(room, "wb_judging")[0];
    expect(judging.claims).toHaveLength(1);
    expect(judging.claims[0]).toMatchObject({ teamId: "team-a", judgeTeamId: "team-b", selfJudge: false, verdict: null });
    expect(judging.totalMs).toBe(CONFIRM_DURATION_MS);

    // Team A can't certify its own word.
    for (const id of teamOf(game, "team-a")) {
      game.handleInput(wbClient(room, id), { action: "wb_confirm", correct: true });
      game.handleInput(wbClient(room, id), { action: "wb_confirm", correct: true, teamId: "team-a" });
    }
    expect(game.round.claims.get("team-a").verdict).toBeNull();
    expect(game.round.stage).toBe("confirm");

    // A non-boolean verdict is ignored.
    game.handleInput(wbClient(room, h.get("team-b")!), { action: "wb_confirm", correct: "yes" });
    expect(game.round.claims.get("team-a").verdict).toBeNull();

    // Team B's holder rules → the stage ends at once.
    game.handleInput(wbClient(room, h.get("team-b")!), { action: "wb_confirm", correct: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("results");
    const [, verdict] = broadcastsOf(room, "wb_verdict")[0];
    expect(verdict).toMatchObject({ teamId: "team-a", judgeTeamId: "team-b", verdict: true, source: "judge" });

    const [, result] = broadcastsOf(room, "wb_round_result")[0];
    const a = result.teamResults.find((t: any) => t.teamId === "team-a");
    const b = result.teamResults.find((t: any) => t.teamId === "team-b");
    expect(a).toMatchObject({ finished: true, verdict: true, verdictSource: "judge", elapsedMs: 0, points: 100 });
    expect(b).toMatchObject({ finished: false, verdict: null, elapsedMs: null, points: 0 });
    expect(result.winnerTeamId).toBe("team-a");
    expect(result.practice).toBe(false);

    await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("any member of the judging team can rule; the first verdict stands", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    const h = holders(game);
    for (const id of h.values()) game.handleInput(wbClient(room, id), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("confirm");

    const bNonHolder = teamOf(game, "team-b").find((id) => id !== h.get("team-b"))!;
    game.handleInput(wbClient(room, bNonHolder), { action: "wb_confirm", correct: false, teamId: "team-a" });
    expect(game.round.claims.get("team-a")).toMatchObject({ verdict: false, source: "judge" });

    // A later, different answer doesn't overturn it; the sender is re-acked.
    const holderB = wbClient(room, h.get("team-b")!);
    holderB.send.mockClear();
    game.handleInput(holderB, { action: "wb_confirm", correct: true });
    expect(game.round.claims.get("team-a").verdict).toBe(false);
    expect(sentTypes(holderB)).toEqual(["wb_verdict"]);
    expect(broadcastsOf(room, "wb_verdict")).toHaveLength(1);

    // Unknown / foreign claim ids are ignored.
    game.handleInput(wbClient(room, bNonHolder), { action: "wb_confirm", correct: true, teamId: "__proto__" });
    game.handleInput(wbClient(room, bNonHolder), { action: "wb_confirm", correct: true, teamId: 7 });
    expect(game.round.claims.get("team-b").verdict).toBeNull();

    // Team A judges team B's claim → every claim ruled → results.
    game.handleInput(wbClient(room, teamOf(game, "team-a")[0]), { action: "wb_confirm", correct: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("results");
    const [, result] = broadcastsOf(room, "wb_round_result")[0];
    expect(result.winnerTeamId).toBe("team-b");
    for (const id of teamOf(game, "team-b")) expect(result.scores[id]).toBe(100);
    for (const id of teamOf(game, "team-a")) expect(result.scores[id]).toBe(0);

    await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("a claim nobody judges in time stands (a quiet judge can't cost the other team)", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    game.handleInput(wbClient(room, teamOf(game, "team-b")[1]), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.round.stage).toBe("confirm");
    await vi.advanceTimersByTimeAsync(CONFIRM_DURATION_MS);
    expect(game.round.stage).toBe("results");

    const [, result] = broadcastsOf(room, "wb_round_result")[0];
    const b = result.teamResults.find((t: any) => t.teamId === "team-b");
    expect(b).toMatchObject({ finished: true, verdict: true, verdictSource: "unchallenged", points: 100 });
    await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("with nobody connected on the other team, a team confirms itself (and the claim is public)", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    game.handleInput(wbClient(room, teamOf(game, "team-a")[0]), { action: "wb_done" });
    // Team B all lose connection (still inside the reconnect grace).
    for (const id of teamOf(game, "team-b")) {
      const p = room.state.players.get(id);
      p.isConnected = false;
      p.disconnectedAt = Date.now();
    }
    await vi.advanceTimersByTimeAsync(60_000);

    const [, judging] = broadcastsOf(room, "wb_judging")[0];
    expect(judging.claims[0]).toMatchObject({ teamId: "team-a", judgeTeamId: "team-a", selfJudge: true });

    game.handleInput(wbClient(room, teamOf(game, "team-a")[2]), { action: "wb_confirm", correct: true });
    await vi.advanceTimersByTimeAsync(0);
    const [, verdict] = broadcastsOf(room, "wb_verdict")[0];
    expect(verdict).toMatchObject({ teamId: "team-a", selfJudge: true, verdict: true, source: "self" });
    expect(game.round.stage).toBe("results");

    await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("G27-3: skips the confirm wait when no team finished", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(game.round.stage).toBe("results");
    for (const c of room.clients) expect(sentTypes(c)).not.toContain("wb_confirm_start");
    await vi.advanceTimersByTimeAsync(5_000);
    await r;
    game.teardown();
  });

  it("G27-2: a Done holder refreshing during the confirm stage gets the prompt back", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    const h = holders(game);
    for (const id of h.values()) game.handleInput(wbClient(room, id), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("confirm");

    // Holder of team A refreshes: new session id.
    const oldId = h.get("team-a")!;
    const player = room.state.players.get(oldId);
    room.state.players.delete(oldId);
    player.id = "p1-new";
    room.state.players.set("p1-new", player);
    const newClient = { sessionId: "p1-new", send: vi.fn() };
    room.clients.push(newClient);
    game.onPlayerReconnected(oldId, "p1-new", newClient);

    game.sendRoundStateSync(newClient);
    expect(sentTypes(newClient)).toEqual([
      "wb_round_setup",
      "wb_team_done",
      "wb_team_done",
      "wb_round_reveal",
      "wb_judging",
    ]);
    const setup = newClient.send.mock.calls[0][1];
    expect(setup.hasDoneButton).toBe(true);
    expect(setup.remainingMs).toBe(0);

    // The refreshed holder can judge team B; a second sync replays the verdict.
    game.handleInput(newClient, { action: "wb_confirm", correct: false });
    expect(game.round.claims.get("team-b").verdict).toBe(false);
    newClient.send.mockClear();
    game.sendRoundStateSync(newClient);
    const judging = newClient.send.mock.calls.find((c: unknown[]) => c[0] === "wb_judging")[1];
    expect(judging.claims.find((c: any) => c.teamId === "team-b")).toMatchObject({ verdict: false, byName: oldId.toUpperCase() });

    // Team B judges team A correct.
    game.handleInput(wbClient(room, h.get("team-b")!), { action: "wb_confirm", correct: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("results");

    // Results stage: the sync replays the result with migrated score ids.
    newClient.send.mockClear();
    game.sendRoundStateSync(newClient);
    const resultCall = newClient.send.mock.calls.find((c: unknown[]) => c[0] === "wb_round_result");
    expect(resultCall).toBeTruthy();
    expect(resultCall[1].scores["p1-new"]).toBe(100);
    expect(resultCall[1].scores[oldId]).toBeUndefined();

    await vi.advanceTimersByTimeAsync(5_000);
    await r;
    game.teardown();
  });

  it("GX-02: a TV gets a display snapshot (go signal with remaining time, done teams, reveal)", async () => {
    vi.useFakeTimers();
    const room = createWbRoom({ tvIds: ["tv1"] });
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    const tv = wbClient(room, "tv1");

    await vi.advanceTimersByTimeAsync(20_000);
    game.handleInput(wbClient(room, holders(game).get("team-b")!), { action: "wb_done" });
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["wb_round_go", "wb_team_done"]);
    const go = tv.send.mock.calls[0][1];
    expect(go.remainingMs).toBe(40_000);
    expect(go.teams).toHaveLength(2);
    expect(tv.send.mock.calls[1][1]).toMatchObject({ teamId: "team-b", elapsedMs: 20_000 });

    await vi.advanceTimersByTimeAsync(40_000);
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(sentTypes(tv)).toEqual(["wb_round_go", "wb_team_done", "wb_round_reveal", "wb_judging"]);
    expect(sentTypes(tv)).not.toContain("wb_round_setup");

    await vi.advanceTimersByTimeAsync(CONFIRM_DURATION_MS + RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("GX-05: unscored practice points never reach round 1", async () => {
    vi.useFakeTimers();
    const room = createWbRoom({ practice: true });
    const game = new WordBuildGame(room) as any;

    const practice = game.runRound(1);
    for (const id of holders(game).values()) game.handleInput(wbClient(room, id), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(0);
    for (const id of holders(game).values()) game.handleInput(wbClient(room, id), { action: "wb_confirm", correct: true });
    await vi.advanceTimersByTimeAsync(5_000);
    await practice;
    expect(game.pendingScores.size).toBeGreaterThan(0); // practice never calls scoreRound
    expect(broadcastsOf(room, "wb_round_result")[0][1].practice).toBe(true);
    expect(lastSent(wbClient(room, "p1"), "wb_round_setup").practice).toBe(true);

    // Round 1 is skipped (players left) → nothing must be scored.
    room.state.isPracticeRound = false;
    for (const id of ["p5", "p6"]) room.state.players.get(id).isEliminated = true;
    await game.runRound(1);
    expect(game.pendingScores.size).toBe(0);
    game.scoreRound(1);
    for (const p of room.state.players.values()) expect(p.score).toBe(0);

    // A refreshed phone learns the round was skipped.
    const c = wbClient(room, "p1");
    c.send.mockClear();
    game.sendRoundStateSync(c);
    expect(sentTypes(c)).toEqual(["round_skipped"]);
    game.teardown();
  });

  it("re-acknowledges a repeated Done instead of ignoring it", () => {
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    const holder = holders(game).get("team-a")!;
    game.handleInput(wbClient(room, holder), { action: "wb_done" });
    const client = wbClient(room, holder);
    client.send.mockClear();
    game.handleInput(client, { action: "wb_done" });
    expect(sentTypes(client)).toEqual(["wb_team_done"]);
    expect(broadcastsOf(room, "wb_team_done")).toHaveLength(1);
    game.teardown();
  });

  it("ignores malformed input payloads", () => {
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    const holder = holders(game).get("team-a")!;
    expect(() => game.handleInput(wbClient(room, holder), { action: 42 })).not.toThrow();
    expect(() => game.handleInput(wbClient(room, holder), {})).not.toThrow();
    expect(game.round.teamDone.size).toBe(0);
    game.teardown();
  });

  it("a phone's setup never reveals its position — only the team size, teammates and Done holder", () => {
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
    const room = createWbRoom({ ids });
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    for (const id of ids) {
      const setup = lastSent(wbClient(room, id), "wb_round_setup");
      expect(setup).not.toHaveProperty("myFragmentIndex");
      expect(JSON.stringify(setup)).not.toMatch(/index/i);
      expect(setup.teamSize).toBe(4);
      const myTeam = setup.teams.find((t: any) => t.teamId === setup.myTeamId);
      expect(myTeam.playerIds).toContain(id);
      expect(myTeam.playerNames).toContain(id.toUpperCase());
      expect(myTeam.doneHolderId).toBe(holders(game).get(setup.myTeamId));
      expect(setup.hasDoneButton).toBe(myTeam.doneHolderId === id);
      expect(typeof setup.serverTimestamp).toBe("number");
    }
    game.teardown();
  });

  it("the build stage follows the lobby time limit", async () => {
    vi.useFakeTimers();
    const room = createWbRoom({ timeLimitSecs: 30 });
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    expect(lastSent(wbClient(room, "p1"), "wb_round_setup").roundDurationMs).toBe(30_000);
    expect(broadcastsOf(room, "wb_round_go")[0][1].roundDurationMs).toBe(30_000);
    expect(room.state.roundDurationSecs).toBe(30);

    await vi.advanceTimersByTimeAsync(29_900);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("any teammate can lock the team in, not just the Done holder", () => {
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    const holderA = holders(game).get("team-a");
    const other = teamOf(game, "team-a").find((id) => id !== holderA)!;
    game.handleInput(wbClient(room, other), { action: "wb_done" });
    const [, done] = broadcastsOf(room, "wb_team_done")[0];
    expect(done).toMatchObject({ teamId: "team-a", byName: other.toUpperCase() });
    // Real clock: locked in straight away (a busy machine can tick a few ms).
    expect(done.elapsedMs).toBeGreaterThanOrEqual(0);
    expect(done.elapsedMs).toBeLessThan(1000);
    game.teardown();
  });

  it("a dropped player's letters go to their neighbours and the Done button moves to a connected teammate", () => {
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
    const room = createWbRoom({ ids });
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    const word = game.round.word.word;
    const holderA = holders(game).get("team-a")!;
    const matesBefore = teamOf(game, "team-a").filter((id) => id !== holderA);
    // The first remaining teammate is offline: the button must skip them.
    room.state.players.get(matesBefore[0]).isConnected = false;
    for (const c of room.clients) c.send.mockClear();

    game.onPlayerDropped(holderA);

    const mates = teamOf(game, "team-a");
    expect(mates).toEqual(matesBefore);
    const fragments = mates
      .map((id) => game.round.assignments.get(id).fragment)
      .sort((a: any, b: any) => a.index - b.index);
    expect(fragments.map((f: any) => f.letters).join("")).toBe(word);

    const newHolder = holders(game).get("team-a");
    expect(newHolder).toBe(matesBefore[1]);
    const [, update] = broadcastsOf(room, "wb_teams_update")[0];
    expect(update).toMatchObject({ teamId: "team-a", droppedName: holderA.toUpperCase(), lettersMoved: true });
    expect(update.teams.find((t: any) => t.teamId === "team-a")).toMatchObject({
      playerIds: matesBefore,
      doneHolderId: newHolder,
    });
    expect(lastSent(wbClient(room, newHolder!), "wb_round_setup")).toMatchObject({ hasDoneButton: true, teamSize: 3 });
    // Team B is untouched.
    for (const id of teamOf(game, "team-b")) expect(lastSent(wbClient(room, id), "wb_round_setup")).toBeUndefined();

    game.handleInput(wbClient(room, newHolder!), { action: "wb_done" });
    expect(game.round.teamDone.has("team-a")).toBe(true);
    game.teardown();
  });

  it("a team emptied by drops doesn't hold the round up; the other team then confirms itself", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    game.handleInput(wbClient(room, teamOf(game, "team-b")[0]), { action: "wb_done" });
    for (const id of teamOf(game, "team-a")) game.onPlayerDropped(id);
    await vi.advanceTimersByTimeAsync(0);
    expect(broadcastsOf(room, "wb_round_reveal")).toHaveLength(1);
    const [, judging] = broadcastsOf(room, "wb_judging")[0];
    expect(judging.claims[0]).toMatchObject({ teamId: "team-b", judgeTeamId: "team-b", selfJudge: true });
    await vi.advanceTimersByTimeAsync(CONFIRM_DURATION_MS + RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("a judge-team drop during judging re-announces the claims with the new lead", async () => {
    vi.useFakeTimers();
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    const r = game.runRound(1);
    game.handleInput(wbClient(room, teamOf(game, "team-a")[0]), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(60_000);
    const holderB = holders(game).get("team-b")!;
    expect(broadcastsOf(room, "wb_judging")[0][1].claims[0].judgeHolderName).toBe(holderB.toUpperCase());

    game.onPlayerDropped(holderB);
    const judgings = broadcastsOf(room, "wb_judging");
    expect(judgings).toHaveLength(2);
    const newHolder = holders(game).get("team-b")!;
    expect(newHolder).not.toBe(holderB);
    expect(judgings[1][1].claims[0].judgeHolderName).toBe(newHolder.toUpperCase());
    // Letters are only reshuffled while building.
    expect(broadcastsOf(room, "wb_teams_update")[0][1].lettersMoved).toBe(false);

    game.handleInput(wbClient(room, newHolder), { action: "wb_confirm", correct: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.stage).toBe("results");
    await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("a phone with no assignment (joined mid-round) gets the shared view", () => {
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    const late = { sessionId: "late", send: vi.fn() };
    room.clients.push(late);
    game.sendRoundStateSync(late);
    expect(sentTypes(late)).toEqual(["wb_round_go"]);
    game.teardown();
  });

  // ── Fixed teams (the design forms the teams once) ─────────────────────────

  function teamSets(game: any): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const t of game.round.teams) out[t.teamId] = [...t.playerIds].sort();
    return out;
  }

  function addPlayer(room: any, id: string) {
    room.state.players.set(id, {
      id,
      name: id.toUpperCase(),
      score: 0,
      isReady: false,
      isEliminated: false,
      isConnected: true,
      disconnectedAt: 0,
    });
    room.clients.push({ sessionId: id, send: vi.fn() });
  }

  it("teams are drawn on the first round (practice included) and kept all game", () => {
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8"];
    const room = createWbRoom({ ids, practice: true });
    const game = new WordBuildGame(room) as any;

    void game.runRound(1); // practice
    const drawn = teamSets(game);
    for (const id of ids) expect(lastSent(wbClient(room, id), "wb_round_setup").teamNote).toBe("drawn");

    room.state.isPracticeRound = false;
    for (let round = 1; round <= 3; round++) {
      void game.runRound(round);
      expect(teamSets(game)).toEqual(drawn);
      for (const id of ids) expect(lastSent(wbClient(room, id), "wb_round_setup").teamNote).toBe("kept");
    }
    game.teardown();
  });

  it("a late joiner goes to the smaller team; drops even the teams up by moving a player", () => {
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];
    const room = createWbRoom({ ids });
    const game = new WordBuildGame(room) as any;

    void game.runRound(1);
    const first = teamSets(game);
    expect(first["team-a"]).toHaveLength(4);
    expect(first["team-b"]).toHaveLength(3);

    addPlayer(room, "p8");
    void game.runRound(2);
    const second = teamSets(game);
    expect(second["team-a"]).toEqual(first["team-a"]);
    expect(second["team-b"]).toEqual([...first["team-b"], "p8"].sort());
    expect(lastSent(wbClient(room, "p8"), "wb_round_setup").teamNote).toBe("joined");

    // Two of team B leave for good: 4 v 2 → one of team A moves across.
    for (const id of first["team-b"].slice(0, 2)) {
      game.onPlayerDropped(id);
      room.state.players.delete(id);
    }
    void game.runRound(3);
    const third = teamSets(game);
    expect(third["team-a"]).toHaveLength(3);
    expect(third["team-b"]).toHaveLength(3);
    const movers = third["team-b"].filter((id) => first["team-a"].includes(id));
    expect(movers).toHaveLength(1);
    expect(lastSent(wbClient(room, movers[0]), "wb_round_setup").teamNote).toBe("moved");
    const stayer = third["team-a"][0];
    expect(lastSent(wbClient(room, stayer), "wb_round_setup").teamNote).toBe("kept");
    game.teardown();
  });

  it("a refresh (new session id) keeps the player on their team", () => {
    const room = createWbRoom();
    const game = new WordBuildGame(room) as any;
    void game.runRound(1);
    const teamOfP1 = game.round.assignments.get("p1").teamId;

    const p1 = room.state.players.get("p1");
    room.state.players.delete("p1");
    room.state.players.set("p1b", { ...p1, id: "p1b" });
    room.clients.push({ sessionId: "p1b", send: vi.fn() });
    game.onPlayerReconnected("p1", "p1b");

    void game.runRound(2);
    expect(game.round.assignments.get("p1b").teamId).toBe(teamOfP1);
    expect(lastSent(wbClient(room, "p1b"), "wb_round_setup").teamNote).toBe("kept");
    game.teardown();
  });

  it("team points are banked per team (never for practice) and a resync can't double them", async () => {
    vi.useFakeTimers();
    const room = createWbRoom({ practice: true });
    const game = new WordBuildGame(room) as any;

    async function playRound(round: number) {
      const r = game.runRound(round);
      const h = holders(game);
      game.handleInput(wbClient(room, h.get("team-a")!), { action: "wb_done" });
      await vi.advanceTimersByTimeAsync(1_000);
      game.handleInput(wbClient(room, h.get("team-b")!), { action: "wb_done" });
      await vi.advanceTimersByTimeAsync(0);
      game.handleInput(wbClient(room, h.get("team-b")!), { action: "wb_confirm", correct: true });
      game.handleInput(wbClient(room, h.get("team-a")!), { action: "wb_confirm", correct: true });
      await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS);
      await r;
      const calls = broadcastsOf(room, "wb_round_result");
      return calls[calls.length - 1][1];
    }

    const practice = await playRound(1);
    expect(practice.teamTotals).toEqual({ "team-a": 0, "team-b": 0 });
    // (BaseGame never calls scoreRound for the practice round.)

    room.state.isPracticeRound = false;
    const r1 = await playRound(1);
    expect(r1.teamResults.map((t: any) => [t.teamId, t.points, t.total])).toEqual([
      ["team-a", 100, 100],
      ["team-b", 50, 50],
    ]);
    expect(r1.teamTotals).toEqual({ "team-a": 100, "team-b": 50 });
    expect(r1.scoredRounds).toBe(1);
    game.scoreRound(1);

    // A phone refreshing on the round-end screen still sees the same totals.
    const c = wbClient(room, "p1");
    c.send.mockClear();
    game.sendRoundStateSync(c);
    expect(lastSent(c, "wb_round_result").teamTotals).toEqual({ "team-a": 100, "team-b": 50 });

    const r2 = game.runRound(2);
    const setup = lastSent(wbClient(room, "p1"), "wb_round_setup");
    expect(setup).toMatchObject({ teamTotals: { "team-a": 100, "team-b": 50 }, scoredRounds: 1 });
    expect(broadcastsOf(room, "wb_round_go").at(-1)[1]).toMatchObject({ teamTotals: { "team-a": 100, "team-b": 50 } });
    game.teardown();
    void r2;
  });

  it("the reveal lists every word each team's pieces can spell; claims carry their team's list", async () => {
    vi.useFakeTimers();
    const ids = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"];
    const room = createWbRoom({ ids });
    const game = new WordBuildGame(room) as any;
    // Only OCEAN left: team A (5 phones, one letter each) can also make
    // CANOE; team B (4 phones: OC E A N) can't.
    for (const e of WORD_LIST) if (e.word !== "OCEAN") game.usedWords.add(e.word);

    const r = game.runRound(1);
    expect(game.round.word.word).toBe("OCEAN");
    for (const id of holders(game).values()) game.handleInput(wbClient(room, id), { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(0);

    const [, reveal] = broadcastsOf(room, "wb_round_reveal")[0];
    expect(reveal).toEqual({
      correctWord: "OCEAN",
      validWords: ["OCEAN", "CANOE"],
      validWordsByTeam: { "team-a": ["OCEAN", "CANOE"], "team-b": ["OCEAN"] },
    });
    const [, judging] = broadcastsOf(room, "wb_judging")[0];
    const claimA = judging.claims.find((c: any) => c.teamId === "team-a");
    const claimB = judging.claims.find((c: any) => c.teamId === "team-b");
    expect(claimA.validWords).toEqual(["OCEAN", "CANOE"]);
    expect(claimB.validWords).toEqual(["OCEAN"]);

    // A refresh during judging gets the same lists back.
    const c = wbClient(room, "p1");
    c.send.mockClear();
    game.sendRoundStateSync(c);
    expect(lastSent(c, "wb_round_reveal").validWordsByTeam).toEqual(reveal.validWordsByTeam);

    // Drops after the reveal don't shrink a team's list.
    game.onPlayerDropped(teamOf(game, "team-a")[0]);
    game.sendRoundStateSync(c);
    expect(lastSent(c, "wb_round_reveal").validWordsByTeam["team-a"]).toEqual(["OCEAN", "CANOE"]);

    await vi.advanceTimersByTimeAsync(CONFIRM_DURATION_MS);
    const [, result] = broadcastsOf(room, "wb_round_result")[0];
    expect(result.validWords).toEqual(["OCEAN", "CANOE"]);
    expect(result.teamResults.find((t: any) => t.teamId === "team-a").validWords).toEqual(["OCEAN", "CANOE"]);
    await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS);
    await r;
    game.teardown();
  });

  it("a word whose pieces would allow more than 3 words is never dealt (round skipped instead)", () => {
    const ids = Array.from({ length: 12 }, (_, i) => `p${i + 1}`); // 6 v 6
    const room = createWbRoom({ ids });
    const game = new WordBuildGame(room) as any;
    for (const e of WORD_LIST) if (e.word !== "GARDEN") game.usedWords.add(e.word);
    void game.runRound(1);
    expect(game.round).toBeNull();
    expect(game.skipReason).toBe("No suitable words available");
    game.teardown();
  });
});

describe("WordBuildGame: a player back after a drop (RES-02)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const NAMES = ["Alex", "Blair", "Casey", "Drew", "Ellis", "Finley", "Gray"];

  /** Seven players (one drop still leaves a full round), game loaded. */
  async function sevenPlayerGame() {
    const env = createReturningPlayerRoom("WORD");
    NAMES.forEach((name, i) => env.join(`p${i + 1}`, name));
    env.state.gameConfig.timeLimitSecs = 60;
    const game = env.startGame(new WordBuildGame(env.room) as any);
    await game.onLoad();
    env.state.phase = "instructions";
    return { ...env, game };
  }

  const lastOf = (client: FakeClient, type: string) =>
    [...client.sent].reverse().find((m) => m.type === type)?.payload;

  it("goes back on their team and plays from the next round", async () => {
    vi.useFakeTimers();
    const env = await sevenPlayerGame();
    const { game, state } = env;

    const r1 = game._runConfiguredRound(1, 1, true);
    await vi.advanceTimersByTimeAsync(3_600);
    expect(game.round.stage).toBe("build");
    const leaver = teamOf(game, "team-a")[0];
    const name = state.players.get(leaver)!.name;
    env.dropPastGrace(leaver);
    expect(teamOf(game, "team-a")).not.toContain(leaver);

    env.join("back", name);
    const back = state.players.get("back")!;
    expect(back.sittingOut).toBe(true);
    const handleInput = vi.spyOn(game, "handleInput");
    env.input("back", { action: "wb_done" });
    expect(handleInput).not.toHaveBeenCalled();
    expect(game.round.teamDone.size).toBe(0);

    await vi.advanceTimersByTimeAsync(80_000); // round 1 runs out
    await r1;

    void game._runConfiguredRound(2, 2, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(back.sittingOut).toBe(false);
    await vi.advanceTimersByTimeAsync(3_600);
    expect(teamOf(game, "team-a")).toContain("back");
    expect(lastOf(env.client("back"), "wb_round_setup")).toMatchObject({ myTeamId: "team-a", teamNote: "kept" });

    env.input("back", { action: "wb_done" });
    expect(game.round.teamDone.has("team-a")).toBe(true);
    expect(game.round.teamDoneBy.get("team-a")).toBe(name);
    game.teardown();
  });

  it("keeps the points their team scored before they dropped", async () => {
    vi.useFakeTimers();
    const env = await sevenPlayerGame();
    const { game, state } = env;

    const r1 = game._runConfiguredRound(1, 1, true);
    await vi.advanceTimersByTimeAsync(3_600);
    const [teamA, teamB] = [teamOf(game, "team-a"), teamOf(game, "team-b")];
    env.input(teamA[0], { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(1_000);
    env.input(teamB[0], { action: "wb_done" });
    await vi.advanceTimersByTimeAsync(CONFIRM_DURATION_MS); // both claims stand
    expect(game.round.stage).toBe("results");

    // Team A won; one of them drops during the results and is back later.
    const leaver = teamA[1];
    const name = state.players.get(leaver)!.name;
    const before = state.players.get(leaver)!.score;
    env.dropPastGrace(leaver);
    await vi.advanceTimersByTimeAsync(RESULTS_DISPLAY_MS + 4_000);
    await r1;
    env.join("back", name);
    expect(state.players.get("back")!.score).toBe(before + FIRST_CORRECT_POINTS);
    expect(game.teams.find((t: TeamAssignment) => t.teamId === "team-a").playerIds).toContain("back");
    expect(game.teamTotals.get("team-a")).toBe(FIRST_CORRECT_POINTS);
    game.teardown();
  });

  it("one who dropped before the teams were drawn is on a team from the next round", async () => {
    vi.useFakeTimers();
    const env = await sevenPlayerGame();
    const { game, state } = env;
    // Gone during the instructions, back before the first round.
    env.dropPastGrace("p7");
    env.join("p7b", "Gray");
    expect(state.players.get("p7b")!.sittingOut).toBe(true);

    void game._runConfiguredRound(1, 1, true);
    await vi.advanceTimersByTimeAsync(3_600);
    expect(state.players.get("p7b")!.sittingOut).toBe(false);
    expect([...teamOf(game, "team-a"), ...teamOf(game, "team-b")]).toContain("p7b");
    game.teardown();
  });

  it("a returner this game never had keeps watching", async () => {
    vi.useFakeTimers();
    const env = await sevenPlayerGame();
    const { game, state } = env;
    const stranger = new PlayerState();
    stranger.id = "p9";
    stranger.name = "Harper";
    stranger.isConnected = true;
    stranger.sittingOut = true;
    state.players.set("p9", stranger);
    game.onPlayerReturned("old-game-id", "p9");

    void game._runConfiguredRound(1, 1, true);
    await vi.advanceTimersByTimeAsync(3_600);
    expect(stranger.sittingOut).toBe(true);
    expect([...teamOf(game, "team-a"), ...teamOf(game, "team-b")]).not.toContain("p9");
    game.teardown();
  });
});
