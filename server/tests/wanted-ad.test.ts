import { afterEach, describe, expect, it, vi } from "vitest";
import WantedAdGame from "../src/games/registry-28-wanted-ad";
import {
  buildCharacterAssignments,
  CHARACTER_CREATION_DURATION_SECS,
  computeRoundPoints,
  createRoundAssignments,
  haveAllExpectedPlayersResponded,
  MAX_BOUNTY_LENGTH,
  MAX_CHARACTER_DESCRIPTION_LENGTH,
  MAX_CHARACTER_NAME_LENGTH,
  MAX_CONDITION_LENGTH,
  MAX_REASON_LENGTH,
  MIN_PLAYERS,
  PARTICIPATION_POINTS,
  POSTER_REVEAL_MS,
  POSTER_SUBMISSION_DURATION_SECS,
  RESULTS_DISPLAY_MS,
  normalizeBounty,
  normalizeCharacterDescription,
  normalizeCharacterName,
  normalizeCondition,
  normalizeReason,
  tallyPosterVotes,
  type WantedCharacterSubmission,
  type WantedPosterSubmission,
  VOTING_DURATION_SECS,
  VOTE_RECEIVED_POINTS,
  WINNER_BONUS,
} from "../src/games/registry-28-wanted-ad/wantedAdLogic";

describe("wanted ad constants", () => {
  it("matches the requested two-minute creation windows", () => {
    expect(CHARACTER_CREATION_DURATION_SECS).toBe(120);
    expect(POSTER_SUBMISSION_DURATION_SECS).toBe(120);
    expect(POSTER_REVEAL_MS).toBe(15_000);
    expect(VOTING_DURATION_SECS).toBe(20);
    expect(RESULTS_DISPLAY_MS).toBe(15_000);
  });

  it("uses expected player minimum and scoring", () => {
    expect(MIN_PLAYERS).toBe(2);
    expect(PARTICIPATION_POINTS).toBe(25);
    expect(VOTE_RECEIVED_POINTS).toBe(50);
    expect(WINNER_BONUS).toBe(100);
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
    expect(waLast(c1, "wa_character_progress")).toEqual({ submittedCount: 1, submittedIds: ["p1"], totalPlayers: 3 });

    // A repeat submit is re-confirmed, not rejected.
    c1.send.mockClear();
    submitCharacter(game, room, "p1");
    expect(waLast(c1, "wa_character_ack")).toMatchObject({ accepted: true, alreadySubmitted: true });

    // p3 never submits a character → no assignment in the poster phase.
    submitCharacter(game, room, "p2");
    await vi.advanceTimersByTimeAsync(120_000);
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

    // Both posters in → reveal (2 × 15 s) → voting.
    submitPoster(game, room, "p2");
    await vi.advanceTimersByTimeAsync(30_000);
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
    await vi.advanceTimersByTimeAsync(30_000 + 20_000 + 15_000);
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
    await vi.advanceTimersByTimeAsync(30_000);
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
    await vi.advanceTimersByTimeAsync(120_000);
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
});
