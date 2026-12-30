import { afterEach, describe, expect, it, vi } from "vitest";
import WantedAdGame from "../src/games/registry-28-wanted-ad";
import {
  buildCharacterAssignments,
  characterWindowSecs,
  computeOutlawPoints,
  computeRoundPoints,
  createRoundAssignments,
  CREATOR_VOTE_POINTS,
  dealOutlaws,
  DEFAULT_TIME_LIMIT_SECS,
  haveAllExpectedPlayersResponded,
  MAX_BOUNTY_LENGTH,
  MAX_CHARACTER_DESCRIPTION_LENGTH,
  MAX_CHARACTER_NAME_LENGTH,
  MAX_CONDITION_LENGTH,
  MAX_REASON_LENGTH,
  MIN_PLAYERS,
  PARTICIPATION_POINTS,
  POSTER_REVEAL_MS,
  posterHasContent,
  posterWindowSecs,
  RESULTS_DISPLAY_MS,
  normalizeBounty,
  normalizeCharacterDescription,
  normalizeCharacterName,
  normalizeCondition,
  normalizeReason,
  tallyPosterVotes,
  type WantedCharacterSubmission,
  type WantedPosterSubmission,
  VOTE_RECEIVED_POINTS,
  votingWindowSecs,
  WINNER_BONUS,
} from "../src/games/registry-28-wanted-ad/wantedAdLogic";
import { seededRng } from "../src/utils/rng";

describe("wanted ad timing", () => {
  it("reveals each poster for the designed 10 s and shows results for 15 s", () => {
    expect(POSTER_REVEAL_MS).toBe(10_000);
    expect(RESULTS_DISPLAY_MS).toBe(15_000);
  });

  it("scales the writing windows with the host's time limit, within clamps", () => {
    expect(WantedAdGame.defaultTimeLimitSecs).toBe(DEFAULT_TIME_LIMIT_SECS);
    expect(posterWindowSecs(DEFAULT_TIME_LIMIT_SECS)).toBe(110);
    expect(characterWindowSecs(DEFAULT_TIME_LIMIT_SECS)).toBe(150);
    expect(posterWindowSecs(60)).toBe(60);
    expect(characterWindowSecs(60)).toBe(82);
    // Lobby extremes (10 s / 300 s) clamp to playable windows.
    expect(posterWindowSecs(10)).toBe(30);
    expect(characterWindowSecs(10)).toBe(45);
    expect(posterWindowSecs(300)).toBe(240);
    expect(characterWindowSecs(300)).toBe(300);
    // Garbage falls back to the default.
    expect(posterWindowSecs(undefined)).toBe(110);
    expect(characterWindowSecs(Number.NaN)).toBe(150);
  });

  it("gives the vote clamp(25 s, 5 s x posters, 60 s)", () => {
    expect(votingWindowSecs(2)).toBe(25);
    expect(votingWindowSecs(5)).toBe(25);
    expect(votingWindowSecs(8)).toBe(40);
    expect(votingWindowSecs(11)).toBe(55);
    expect(votingWindowSecs(12)).toBe(60);
    expect(votingWindowSecs(20)).toBe(60);
  });

  it("uses expected player minimum and scoring", () => {
    expect(MIN_PLAYERS).toBe(2);
    expect(PARTICIPATION_POINTS).toBe(25);
    expect(VOTE_RECEIVED_POINTS).toBe(50);
    expect(WINNER_BONUS).toBe(100);
    expect(CREATOR_VOTE_POINTS).toBe(25);
  });
});

describe("posterHasContent", () => {
  it("needs at least one written line", () => {
    expect(posterHasContent({ condition: "", bounty: "", reason: "" })).toBe(false);
    expect(posterHasContent({ condition: "  ", bounty: " ", reason: "" })).toBe(false);
    expect(posterHasContent({ condition: "", bounty: "Ten pies", reason: "" })).toBe(true);
    expect(posterHasContent({ condition: "Dead or Alive", bounty: "", reason: "" })).toBe(true);
  });
});

describe("character normalization", () => {
  it("normalizes names and descriptions safely", () => {
    expect(normalizeCharacterName("   Dusty    Sam   ")).toBe("Dusty Sam");
    expect(normalizeCharacterName("x".repeat(100)).length).toBe(MAX_CHARACTER_NAME_LENGTH);
    expect(normalizeCharacterDescription("   stole   every pie   in town   ")).toBe("stole every pie in town");
    expect(normalizeCharacterDescription("x".repeat(300)).length).toBe(MAX_CHARACTER_DESCRIPTION_LENGTH);
  });
});

describe("poster normalization", () => {
  it("trims, collapses whitespace, and limits condition/reason length", () => {
    expect(normalizeCondition("   Bring   in   gently   after supper, sheriff   ")).toBe("Bring in gently after supper");
    expect(normalizeCondition("x".repeat(100)).length).toBe(MAX_CONDITION_LENGTH);
    expect(normalizeReason("   Stole    every   pie in town and blamed the horse for it.   ")).toBe("Stole every pie in town and blamed the horse for it.");
    expect(normalizeReason("x".repeat(300)).length).toBe(MAX_REASON_LENGTH);
  });

  it("keeps bounty free-form text instead of coercing to dollars", () => {
    expect(normalizeBounty("$4,500 reward")).toBe("$4,500 reward");
    expect(normalizeBounty("Three chickens and a favor")).toBe("Three chickens and a favor");
    expect(normalizeBounty(null)).toBe("");
    expect(normalizeBounty("x".repeat(100)).length).toBe(MAX_BOUNTY_LENGTH);
  });
});

describe("createRoundAssignments", () => {
  it("assigns every player to exactly one different player", () => {
    const assignments = createRoundAssignments(["a", "b", "c", "d"], () => 0);
    expect(assignments.size).toBe(4);

    const targets = [...assignments.values()];
    expect(new Set(targets).size).toBe(4);
    for (const [authorId, targetId] of assignments.entries()) {
      expect(targetId).not.toBe(authorId);
    }
  });

  it("supports the two-player case", () => {
    const assignments = createRoundAssignments(["a", "b"], () => 0);
    expect(assignments.get("a")).toBe("b");
    expect(assignments.get("b")).toBe("a");
  });
});

describe("buildCharacterAssignments", () => {
  it("reassigns authored characters so nobody writes their own poster", () => {
    const characters: WantedCharacterSubmission[] = [
      { creatorId: "a", name: "Dusty Sam", description: "Pie thief", portraitDesign: "{}", submittedAt: 1 },
      { creatorId: "b", name: "Cactus Jill", description: "Duel champion", portraitDesign: "{}", submittedAt: 2 },
      { creatorId: "c", name: "Snake Teeth", description: "Horse scammer", portraitDesign: "{}", submittedAt: 3 },
    ];

    const assignments = buildCharacterAssignments(characters, () => 0);
    expect(assignments.size).toBe(3);
    for (const [authorId, assignment] of assignments.entries()) {
      expect(assignment.creatorId).not.toBe(authorId);
      expect(assignment.name.length).toBeGreaterThan(0);
      expect(assignment.portraitDesign).toBe("{}");
    }
  });
});

describe("dealOutlaws", () => {
  const pool = (ids: string[]): WantedCharacterSubmission[] =>
    ids.map((id, i) => ({ creatorId: id, name: `Outlaw ${id}`, description: "", portraitDesign: "{}", submittedAt: i }));

  it("never deals anyone their own outlaw and uses each outlaw once when it can", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const deal = dealOutlaws(["a", "b", "c", "d", "e"], pool(["a", "b", "c", "d", "e"]), new Map(), seededRng(seed));
      expect(deal.size).toBe(5);
      const used = [...deal.values()].map((assignment) => assignment.creatorId);
      expect(new Set(used).size).toBe(5);
      for (const [author, assignment] of deal) expect(assignment.creatorId).not.toBe(author);
    }
  });

  it("avoids outlaws a player has written up before while fresh ones remain", () => {
    const ids = ["a", "b", "c", "d"];
    const history = new Map<string, Set<string>>();
    for (let round = 0; round < 3; round++) {
      const deal = dealOutlaws(ids, pool(ids), history, seededRng(100 + round));
      for (const [author, assignment] of deal) {
        expect(assignment.creatorId).not.toBe(author);
        expect(history.get(author)?.has(assignment.creatorId) ?? false).toBe(false);
        const seen = history.get(author) ?? new Set<string>();
        seen.add(assignment.creatorId);
        history.set(author, seen);
      }
    }
    // Three rounds, three different outlaws each: every other outlaw once.
    for (const id of ids) expect(history.get(id)?.size).toBe(3);
  });

  it("deals to players without an outlaw, sharing outlaws as evenly as possible", () => {
    const deal = dealOutlaws(["a", "b", "x", "y"], pool(["a", "b"]), new Map(), seededRng(7));
    expect(deal.size).toBe(4);
    expect(deal.get("a")?.creatorId).toBe("b");
    expect(deal.get("b")?.creatorId).toBe("a");
    const counts = new Map<string, number>();
    for (const assignment of deal.values()) counts.set(assignment.creatorId, (counts.get(assignment.creatorId) ?? 0) + 1);
    expect(counts.get("a")).toBe(2);
    expect(counts.get("b")).toBe(2);
  });

  it("deals nothing without two outlaws", () => {
    expect(dealOutlaws(["a", "b"], pool(["a"]), new Map(), seededRng(1)).size).toBe(0);
  });
});

describe("haveAllExpectedPlayersResponded", () => {
  it("returns true only when all expected players are present", () => {
    expect(haveAllExpectedPlayersResponded(new Set(["a", "b"]), ["a", "b"])).toBe(true);
    expect(haveAllExpectedPlayersResponded(new Set(["a"]), ["a", "b"])).toBe(false);
  });
});

describe("tallyPosterVotes", () => {
  const posters: WantedPosterSubmission[] = [
    { authorId: "p1", characterCreatorId: "c2", characterName: "Dusty Sam", characterDescription: "Pie thief", portraitDesign: "{}", condition: "Alive", bounty: "1000 gold", reason: "Pie theft", submittedAt: 10 },
    { authorId: "p2", characterCreatorId: "c3", characterName: "Cactus Jill", characterDescription: "Duel champion", portraitDesign: "{}", condition: "Dead or Alive", bounty: "Train shares", reason: "Train robbery", submittedAt: 20 },
    { authorId: "p3", characterCreatorId: "c1", characterName: "Snake Teeth", characterDescription: "Horse scammer", portraitDesign: "{}", condition: "No Questions Asked", bounty: "", reason: "Horse whispering fraud", submittedAt: 30 }
  ];

  it("counts votes and marks tied winners", () => {
    const results = tallyPosterVotes(
      posters,
      new Map([
        ["v1", "p1"],
        ["v2", "p2"],
        ["v3", "p1"],
        ["v4", "p2"],
      ]),
    );

    expect(results[0].voteCount).toBe(2);
    expect(results[1].voteCount).toBe(2);
    expect(results[0].isWinner).toBe(true);
    expect(results[1].isWinner).toBe(true);
    expect(results[2].isWinner).toBe(false);
  });

  it("keeps submission order when vote counts tie", () => {
    const results = tallyPosterVotes(
      posters,
      new Map([
        ["v1", "p2"],
        ["v2", "p1"],
      ]),
    );

    expect(results.map((result) => result.authorId)).toEqual(["p1", "p2", "p3"]);
  });

  it("does not declare a winner when nobody votes", () => {
    const results = tallyPosterVotes(posters, new Map());
    expect(results.every((result) => !result.isWinner)).toBe(true);
  });
});

describe("computeRoundPoints", () => {
  it("awards participation, votes received, and winner bonus", () => {
    const scores = computeRoundPoints([
      { authorId: "p1", characterCreatorId: "c2", characterName: "Dusty Sam", characterDescription: "Pie thief", portraitDesign: "{}", condition: "Alive", bounty: "1000 gold", reason: "Pie theft", submittedAt: 10, voteCount: 2, isWinner: true },
      { authorId: "p2", characterCreatorId: "c3", characterName: "Cactus Jill", characterDescription: "Duel champion", portraitDesign: "{}", condition: "Dead", bounty: "Wanted poster fame", reason: "Fence jumping", submittedAt: 20, voteCount: 1, isWinner: false },
    ]);

    expect(scores.get("p1")).toBe(PARTICIPATION_POINTS + 2 * VOTE_RECEIVED_POINTS + WINNER_BONUS);
    expect(scores.get("p2")).toBe(PARTICIPATION_POINTS + VOTE_RECEIVED_POINTS);
    // The outlaws' inventors earn per vote their outlaw's poster got.
    expect(scores.get("c2")).toBe(2 * CREATOR_VOTE_POINTS);
    expect(scores.get("c3")).toBe(CREATOR_VOTE_POINTS);
  });

  it("adds outlaw points on top of a player's own poster points", () => {
    const results = [
      { authorId: "a", characterCreatorId: "b", characterName: "", characterDescription: "", portraitDesign: "{}", condition: "x", bounty: "", reason: "", submittedAt: 1, voteCount: 1, isWinner: false },
      { authorId: "b", characterCreatorId: "a", characterName: "", characterDescription: "", portraitDesign: "{}", condition: "x", bounty: "", reason: "", submittedAt: 2, voteCount: 2, isWinner: true },
    ];
    const outlaw = computeOutlawPoints(results);
    expect(outlaw.get("a")).toBe(2 * CREATOR_VOTE_POINTS);
    expect(outlaw.get("b")).toBe(CREATOR_VOTE_POINTS);
    const scores = computeRoundPoints(results);
    expect(scores.get("a")).toBe(PARTICIPATION_POINTS + VOTE_RECEIVED_POINTS + 2 * CREATOR_VOTE_POINTS);
    expect(scores.get("b")).toBe(PARTICIPATION_POINTS + 2 * VOTE_RECEIVED_POINTS + WINNER_BONUS + CREATOR_VOTE_POINTS);
  });
});

// ── Game class: refresh/resync, practice leakage, score policy ─────────────

function createWaRoom(ids: string[] = ["p1", "p2", "p3"], opts: { tvIds?: string[]; practice?: boolean } = {}) {
  const players = new Map(
    ids.map((id) => [
      id,
      { id, name: id.toUpperCase(), score: 10, isReady: true, isEliminated: false, isConnected: true, disconnectedAt: 0 },
    ]),
  );
  const tvIds = opts.tvIds ?? [];
  return {
    state: {
      roomCode: "WANT",
      phase: "in_round",
      selectedGame: "registry-28-wanted-ad",
      currentRound: 1,
      isPracticeRound: opts.practice ?? false,
      roundDurationSecs: 60,
      phaseStartedAt: 0,
      gameConfig: { roundCount: 3, timeLimitSecs: 60, practiceRoundEnabled: false },
      players,
    },
    broadcast: vi.fn(),
    clients: [...ids, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set(tvIds),
  } as any;
}

const waClient = (room: any, id: string) => room.clients.find((c: { sessionId: string }) => c.sessionId === id);
const waTypes = (client: any): string[] => client.send.mock.calls.map((c: unknown[]) => c[0] as string);
const waLast = (client: any, type: string) =>
  [...client.send.mock.calls].reverse().find((c: unknown[]) => c[0] === type)?.[1];

function submitCharacter(game: any, room: any, id: string) {
  game.handleInput(waClient(room, id), {
    action: "wa_submit_character",
    characterName: `Outlaw ${id}`,
    characterDescription: "Pie thief",
    portraitDesign: "{\"strokes\":[]}",
  });
}

function submitPoster(game: any, room: any, id: string) {
  game.handleInput(waClient(room, id), {
    action: "wa_submit_poster",
    condition: "Alive",
    bounty: "Ten pies",
    reason: "Being too fast",
  });
}

describe("WantedAdGame", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("GX-06: onLoad keeps cumulative playlist scores", async () => {
    const room = createWaRoom();
    const game = new WantedAdGame(room) as any;
    await game.onLoad();
    for (const p of room.state.players.values()) expect(p.score).toBe(10);
  });

  it("G28-1: a refreshed phone gets its submission status back in every phase", async () => {
    vi.useFakeTimers();
    const room = createWaRoom();
    const game = new WantedAdGame(room) as any;
    const run = game.runRound(1);

    // Character phase: p1 submits, then refreshes.
    submitCharacter(game, room, "p1");
    const c1 = waClient(room, "p1");
    c1.send.mockClear();
    game.sendRoundStateSync(c1);
    expect(waTypes(c1)).toEqual(["wa_character_creation_start", "wa_character_progress", "wa_character_ack"]);
    expect(waLast(c1, "wa_character_ack")).toMatchObject({ accepted: true, alreadySubmitted: true });
    expect(waLast(c1, "wa_character_progress")).toEqual({ submittedCount: 1, submittedIds: ["p1"], totalPlayers: 3, expectedIds: ["p1", "p2", "p3"] });

    // A repeat submit is re-confirmed, not rejected.
    c1.send.mockClear();
    submitCharacter(game, room, "p1");
    expect(waLast(c1, "wa_character_ack")).toMatchObject({ accepted: true, alreadySubmitted: true });

    // p3 never submits a character → no assignment in the poster phase.
    // (timeLimitSecs 60 → an 80 s outlaw window.)
    submitCharacter(game, room, "p2");
    await vi.advanceTimersByTimeAsync(82_000);
    expect(game.round.phase).toBe("poster");
    expect(waTypes(waClient(room, "p3"))).toContain("wa_no_assignment"); // G28-2

    submitPoster(game, room, "p1");
    c1.send.mockClear();
    game.sendRoundStateSync(c1);
    expect(waTypes(c1)).toEqual(["wa_submission_start", "wa_submission_progress", "wa_assignment", "wa_submit_ack"]);
    expect(waLast(c1, "wa_submit_ack")).toMatchObject({ accepted: true, alreadySubmitted: true });
    c1.send.mockClear();
    submitPoster(game, room, "p1");
    expect(waLast(c1, "wa_submit_ack")).toMatchObject({ accepted: true });

    const c3 = waClient(room, "p3");
    c3.send.mockClear();
    game.sendRoundStateSync(c3);
    expect(waTypes(c3)).toEqual(["wa_submission_start", "wa_submission_progress", "wa_no_assignment"]);

    // Both posters in → reveal (2 × 10 s) → voting.
    submitPoster(game, room, "p2");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(game.round.phase).toBe("voting");

    game.handleInput(c3, { action: "wa_vote", targetAuthorId: "p1" });
    c3.send.mockClear();
    game.sendRoundStateSync(c3);
    expect(waTypes(c3)).toEqual(["wa_voting_start", "wa_vote_update", "wa_vote_ack"]);
    expect(waLast(c3, "wa_vote_ack")).toMatchObject({ accepted: true, targetAuthorId: "p1", alreadyVoted: true });
    c3.send.mockClear();
    game.handleInput(c3, { action: "wa_vote", targetAuthorId: "p2" });
    expect(waLast(c3, "wa_vote_ack")).toMatchObject({ accepted: true, targetAuthorId: "p1" });
    expect(game.round.votes.get("p3")).toBe("p1");

    game.handleInput(c1, { action: "wa_vote", targetAuthorId: "p2" });
    game.handleInput(waClient(room, "p2"), { action: "wa_vote", targetAuthorId: "p1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.phase).toBe("result");
    await vi.advanceTimersByTimeAsync(15_000);
    await run;
    game.teardown();
  });

  it("GX-02: a TV gets the shared snapshot without phone-private messages", async () => {
    vi.useFakeTimers();
    const room = createWaRoom(["p1", "p2"], { tvIds: ["tv"] });
    const game = new WantedAdGame(room) as any;
    const run = game.runRound(1);
    submitCharacter(game, room, "p1");
    const tv = waClient(room, "tv");
    game.sendRoundStateSync(tv);
    expect(waTypes(tv)).toEqual(["wa_character_creation_start", "wa_character_progress"]);

    submitCharacter(game, room, "p2");
    await vi.advanceTimersByTimeAsync(0);
    tv.send.mockClear();
    game.sendRoundStateSync(tv);
    expect(waTypes(tv)).toEqual(["wa_submission_start", "wa_submission_progress"]);
    game.teardown();
    void run;
  });

  it("GX-05: practice points and stale results never reach a skipped round 1", async () => {
    vi.useFakeTimers();
    const room = createWaRoom(["p1", "p2"], { practice: true });
    const game = new WantedAdGame(room) as any;
    const practice = game.runRound(1);
    submitCharacter(game, room, "p1");
    submitCharacter(game, room, "p2");
    await vi.advanceTimersByTimeAsync(0);
    submitPoster(game, room, "p1");
    submitPoster(game, room, "p2");
    await vi.advanceTimersByTimeAsync(20_000 + 25_000 + 15_000);
    await practice;
    expect(game.pendingScores.size).toBeGreaterThan(0); // practice never scores

    room.state.isPracticeRound = false;
    room.state.players.get("p2").isEliminated = true;
    await game.runRound(1); // skipped: only one active player
    game.scoreRound(1);
    for (const p of room.state.players.values()) expect(p.score).toBe(10);

    const c1 = waClient(room, "p1");
    c1.send.mockClear();
    game.sendRoundStateSync(c1);
    expect(waTypes(c1)).toEqual(["round_skipped"]);
    game.teardown();
  });

  it("GX-08: reconnect keeps round scores replayed by the result sync", async () => {
    vi.useFakeTimers();
    const room = createWaRoom(["p1", "p2"]);
    const game = new WantedAdGame(room) as any;
    const run = game.runRound(1);
    submitCharacter(game, room, "p1");
    submitCharacter(game, room, "p2");
    await vi.advanceTimersByTimeAsync(0);
    submitPoster(game, room, "p1");
    submitPoster(game, room, "p2");
    await vi.advanceTimersByTimeAsync(20_000);
    game.handleInput(waClient(room, "p1"), { action: "wa_vote", targetAuthorId: "p2" });
    game.handleInput(waClient(room, "p2"), { action: "wa_vote", targetAuthorId: "p1" });
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.phase).toBe("result");

    const p1 = room.state.players.get("p1");
    room.state.players.delete("p1");
    p1.id = "p1b";
    room.state.players.set("p1b", p1);
    const fresh = { sessionId: "p1b", send: vi.fn() };
    room.clients.push(fresh);
    game.onPlayerReconnected("p1", "p1b", fresh);

    game.sendRoundStateSync(fresh);
    const result = waLast(fresh, "wa_round_result");
    expect(result.scores.p1b).toBeGreaterThan(0);
    expect(result.scores.p1).toBeUndefined();
    await vi.advanceTimersByTimeAsync(15_000);
    await run;
    game.scoreRound(1);
    expect(p1.score).toBeGreaterThan(10);
    game.teardown();
  });

  it("tells the TV who has turned in, keeping it right across a refresh and a drop", async () => {
    vi.useFakeTimers();
    const room = createWaRoom(["p1", "p2", "p3", "p4"]);
    const game = new WantedAdGame(room) as any;
    const run = game.runRound(1);
    const progress = (type: string) => room.broadcast.mock.calls.filter(([t]: [string]) => t === type).map(([, d]: [string, any]) => d);

    submitCharacter(game, room, "p1");
    expect(progress("wa_character_progress").at(-1)).toMatchObject({ submittedCount: 1, submittedIds: ["p1"] });

    // p1 refreshes: the TV is told the new id, not left holding the old one.
    const p1 = room.state.players.get("p1");
    room.state.players.delete("p1");
    p1.id = "p1b";
    room.state.players.set("p1b", p1);
    const fresh = { sessionId: "p1b", send: vi.fn() };
    room.clients.push(fresh);
    game.onPlayerReconnected("p1", "p1b", fresh);
    expect(progress("wa_character_progress").at(-1)).toMatchObject({ submittedIds: ["p1b"] });

    submitCharacter(game, room, "p2");
    submitCharacter(game, room, "p3");
    await vi.advanceTimersByTimeAsync(82_000);
    expect(game.round.phase).toBe("poster");

    // A drop in the poster phase re-sends poster progress only: a character
    // count sent then would overwrite the poster count on the TV.
    room.broadcast.mockClear();
    game.onPlayerDropped("p4");
    expect(progress("wa_character_progress")).toHaveLength(0);
    expect(progress("wa_submission_progress").at(-1)).toMatchObject({ submittedCount: 0, submittedIds: [] });
    game.teardown();
    void run;
  });

  it("type-checks untrusted input fields", async () => {
    const room = createWaRoom(["p1", "p2"]);
    const game = new WantedAdGame(room) as any;
    void game.runRound(1);
    const c1 = waClient(room, "p1");
    expect(() =>
      game.handleInput(c1, { action: "wa_submit_character", characterName: 42, characterDescription: {}, portraitDesign: [] }),
    ).not.toThrow();
    expect(waLast(c1, "wa_character_ack")).toMatchObject({ accepted: false });
    expect(() => game.handleInput(c1, { action: 7 })).not.toThrow();
    expect(() => game.handleInput(c1, { action: "wa_vote", targetAuthorId: { x: 1 } })).not.toThrow();
    game.teardown();
  });

  const sent = (room: any, type: string) =>
    room.broadcast.mock.calls.filter(([t]: [string]) => t === type).map(([, d]: [string, any]) => d);

  it("invents outlaws once: round 2 re-deals the pool, opens on posters and credits the inventor", async () => {
    vi.useFakeTimers();
    const ids = ["p1", "p2", "p3", "p4"];
    const room = createWaRoom(ids);
    const game = new WantedAdGame(room) as any;

    const r1 = game.runRound(1);
    // timeLimitSecs 60 → an 80 s outlaw window, then a 60 s poster window.
    expect(sent(room, "wa_character_creation_start")[0]).toMatchObject({ durationMs: 82_000, expectedIds: ids });
    for (const id of ids) submitCharacter(game, room, id);
    await vi.advanceTimersByTimeAsync(0);
    expect(game.round.phase).toBe("poster");
    expect(sent(room, "wa_submission_start").at(-1)).toMatchObject({ redeal: false, durationMs: 60_000 });
    const round1 = new Map<string, string>([...game.round.characterAssignments].map(([author, c]: [string, any]) => [author, c.creatorId]));
    for (const [author, creator] of round1) expect(creator).not.toBe(author);

    for (const id of ids) submitPoster(game, room, id);
    await vi.advanceTimersByTimeAsync(4 * 10_000);
    expect(game.round.phase).toBe("voting");
    for (const [voter, target] of [["p1", "p2"], ["p2", "p1"], ["p3", "p1"], ["p4", "p1"]]) {
      game.handleInput(waClient(room, voter), { action: "wa_vote", targetAuthorId: target });
    }
    await vi.advanceTimersByTimeAsync(0);
    const result = sent(room, "wa_round_result").at(-1);
    const inventor = round1.get("p1")!;
    expect(result.outlawPoints[inventor]).toBe(3 * CREATOR_VOTE_POINTS);
    const ownPoster = result.posters.find((poster: any) => poster.authorId === inventor);
    expect(result.scores[inventor]).toBe(
      PARTICIPATION_POINTS + ownPoster.voteCount * VOTE_RECEIVED_POINTS + (ownPoster.isWinner ? WINNER_BONUS : 0) + 3 * CREATOR_VOTE_POINTS,
    );
    await vi.advanceTimersByTimeAsync(15_000);
    await r1;

    room.broadcast.mockClear();
    const r2 = game.runRound(2);
    expect(sent(room, "wa_character_creation_start")).toHaveLength(0);
    expect(game.round.phase).toBe("poster");
    expect(sent(room, "wa_submission_start")[0]).toMatchObject({ redeal: true, expectedIds: expect.arrayContaining(ids) });
    expect(game.round.characterAssignments.size).toBe(4);
    const dealt = [...game.round.characterAssignments].map(([author, c]: [string, any]) => [author, c.creatorId]);
    for (const [author, creator] of dealt) {
      expect(creator).not.toBe(author);
      expect(creator).not.toBe(round1.get(author)); // a fresh outlaw where possible
    }
    expect(new Set(dealt.map(([, creator]) => creator)).size).toBe(4);
    expect(waTypes(waClient(room, "p1"))).toContain("wa_assignment");
    game.teardown();
    void r2;
  });

  it("re-deals to a player who sat out the creation round", async () => {
    vi.useFakeTimers();
    const room = createWaRoom(["p1", "p2", "p3"]);
    const game = new WantedAdGame(room) as any;
    const r1 = game.runRound(1);
    submitCharacter(game, room, "p1");
    submitCharacter(game, room, "p2");
    await vi.advanceTimersByTimeAsync(82_000);
    expect(game.round.phase).toBe("poster");
    // The TV learns who is expected, so p3 shows as sitting out, not "Writing".
    expect(sent(room, "wa_submission_start").at(-1).expectedIds.sort()).toEqual(["p1", "p2"]);
    expect(sent(room, "wa_submission_progress")).toHaveLength(0);
    submitPoster(game, room, "p1");
    expect(sent(room, "wa_submission_progress").at(-1)).toMatchObject({ submittedIds: ["p1"], expectedIds: expect.arrayContaining(["p1", "p2"]) });
    game.teardown();
    void r1;

    const r2 = game.runRound(2);
    expect(game.round.phase).toBe("poster");
    expect(game.round.characterAssignments.get("p3")).toBeDefined();
    for (const [author, c] of game.round.characterAssignments) expect(c.creatorId).not.toBe(author);
    game.teardown();
    void r2;
  });

  it("runs creation again when the pool is too small (round 1 skipped)", async () => {
    vi.useFakeTimers();
    const room = createWaRoom(["p1", "p2"]);
    const game = new WantedAdGame(room) as any;
    const r1 = game.runRound(1);
    submitCharacter(game, room, "p1");
    await vi.advanceTimersByTimeAsync(82_000);
    await r1;
    expect(sent(room, "round_skipped")).toHaveLength(1);

    room.broadcast.mockClear();
    const r2 = game.runRound(2);
    expect(sent(room, "wa_character_creation_start")).toHaveLength(1);
    game.teardown();
    void r2;
  });

  it("rejects an all-blank poster", async () => {
    vi.useFakeTimers();
    const room = createWaRoom(["p1", "p2"]);
    const game = new WantedAdGame(room) as any;
    const run = game.runRound(1);
    submitCharacter(game, room, "p1");
    submitCharacter(game, room, "p2");
    await vi.advanceTimersByTimeAsync(0);
    const c1 = waClient(room, "p1");
    game.handleInput(c1, { action: "wa_submit_poster", condition: "   ", bounty: "", reason: "" });
    expect(waLast(c1, "wa_submit_ack")).toMatchObject({ accepted: false });
    expect(game.round.posterSubmittedPlayers.has("p1")).toBe(false);
    game.handleInput(c1, { action: "wa_submit_poster", condition: "", bounty: "Ten pies", reason: "" });
    expect(waLast(c1, "wa_submit_ack")).toMatchObject({ accepted: true });
    game.teardown();
    void run;
  });

  it("numbers the wall in reveal order, 10 s apart, and sizes the vote to the posters", async () => {
    vi.useFakeTimers();
    const ids = ["p1", "p2", "p3"];
    const room = createWaRoom(ids);
    const game = new WantedAdGame(room) as any;
    const run = game.runRound(1);
    for (const id of ids) submitCharacter(game, room, id);
    await vi.advanceTimersByTimeAsync(0);
    for (const id of ids) submitPoster(game, room, id);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent(room, "wa_reveal_poster")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent(room, "wa_reveal_poster")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(sent(room, "wa_reveal_poster")).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(20_000);

    const reveals = sent(room, "wa_reveal_poster");
    expect(reveals.map((r: any) => r.poster.number)).toEqual([1, 2, 3]);
    expect(reveals.every((r: any) => r.displayMs === 10_000)).toBe(true);
    const voting = sent(room, "wa_voting_start").at(-1);
    expect(voting.durationMs).toBe(votingWindowSecs(3) * 1000);
    expect(voting.posters.map((p: any) => p.number)).toEqual([1, 2, 3]);
    expect(voting.posters.map((p: any) => p.authorId)).toEqual(reveals.map((r: any) => r.poster.authorId));
    game.teardown();
    void run;
  });

  it("keeps the outlaw pool across a reconnect", async () => {
    vi.useFakeTimers();
    const room = createWaRoom(["p1", "p2", "p3"]);
    const game = new WantedAdGame(room) as any;
    const r1 = game.runRound(1);
    for (const id of ["p1", "p2", "p3"]) submitCharacter(game, room, id);
    await vi.advanceTimersByTimeAsync(0);
    game.teardown();
    void r1;

    const p1 = room.state.players.get("p1");
    room.state.players.delete("p1");
    p1.id = "p1b";
    room.state.players.set("p1b", p1);
    const fresh = { sessionId: "p1b", send: vi.fn() };
    room.clients.push(fresh);
    game.onPlayerReconnected("p1", "p1b", fresh);
    expect(game.characterPool.has("p1")).toBe(false);
    expect(game.characterPool.get("p1b")?.creatorId).toBe("p1b");

    const r2 = game.runRound(2);
    expect(game.round.redeal).toBe(true);
    expect(game.round.characterAssignments.get("p1b")?.creatorId).not.toBe("p1b");
    game.teardown();
    void r2;
  });
});
