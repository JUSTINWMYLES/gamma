import { describe, it, expect, vi } from "vitest";
import {
  PHASES,
  BODY_PARTS,
  ACTIONS,
  FUNNY_TESTS,
  MAX_DIAGNOSIS_TESTS,
  ROLE_VOTE_DURATION_SECS,
  SUBMISSION_DURATION_SECS,
  VOTING_DURATION_SECS,
  RESULTS_PENDING_MS,
  RESULTS_DISPLAY_MS,
  RECAP_DISPLAY_MS,
  RECAP_STEP_MS,
  MAX_SUBMISSION_LENGTH,
  MIN_PLAYERS,
  MAX_PLAYERS,
  PHASE_WIN_POINTS,
  PHASE_RUNNER_UP_POINTS,
  tallyRoleVotes,
  assignRolesRandomly,
  normalizeSubmission,
  isValidBodyPart,
  isValidAction,
  isValidFunnyTest,
  normalizeFunnyTests,
  haveAllExpectedPlayersResponded,
  tallySubmissionVotes,
  computePhasePoints,
  getPhaseVoteWeight,
  type Role,
  type Submission,
} from "../src/games/registry-43-medical-story/medicalStoryLogic";
import MedicalStoryGame from "../src/games/registry-43-medical-story";

// ── PHASES ──────────────────────────────────────────────────────────────────

describe("PHASES", () => {
  it("has exactly 4 phases: complaint, diagnosis, procedure, catchphrase", () => {
    expect(PHASES).toEqual(["complaint", "diagnosis", "procedure", "catchphrase"]);
  });
});

// ── BODY_PARTS ──────────────────────────────────────────────────────────────

describe("BODY_PARTS", () => {
  it("has at least 20 body parts", () => {
    expect(BODY_PARTS.length).toBeGreaterThanOrEqual(20);
  });

  it("includes common body parts", () => {
    expect(BODY_PARTS).toContain("head");
    expect(BODY_PARTS).toContain("chest");
    expect(BODY_PARTS).toContain("left arm");
    expect(BODY_PARTS).toContain("right leg");
    expect(BODY_PARTS).toContain("spleen");
  });

  it("all body parts are non-empty strings", () => {
    for (const part of BODY_PARTS) {
      expect(typeof part).toBe("string");
      expect(part.trim().length).toBeGreaterThan(0);
    }
  });
});

// ── ACTIONS ─────────────────────────────────────────────────────────────────

describe("ACTIONS", () => {
  it("has exactly 6 actions", () => {
    expect(ACTIONS).toEqual(["Compressions", "Shock", "Punch", "Slap", "Roll", "Shake"]);
  });
});

describe("FUNNY_TESTS", () => {
  it("includes the requested baseline tests", () => {
    expect(FUNNY_TESTS).toContain("Gave it a close look");
    expect(FUNNY_TESTS).toContain("Did a long sniff test");
    expect(FUNNY_TESTS).toContain("Shook it");
    expect(FUNNY_TESTS).toContain("Poked it");
  });
});

// ── Constants ───────────────────────────────────────────────────────────────

describe("constants", () => {
  it("ROLE_VOTE_DURATION_SECS is 30", () => {
    expect(ROLE_VOTE_DURATION_SECS).toBe(30);
  });

  it("SUBMISSION_DURATION_SECS is 45", () => {
    expect(SUBMISSION_DURATION_SECS).toBe(45);
  });

  it("VOTING_DURATION_SECS is 30", () => {
    expect(VOTING_DURATION_SECS).toBe(30);
  });

  it("uses a 5s results interstitial and 10s winner reveal", () => {
    expect(RESULTS_PENDING_MS).toBe(5_000);
    expect(RESULTS_DISPLAY_MS).toBe(10_000);
  });

  it("RECAP_DISPLAY_MS is 5000", () => {
    expect(RECAP_STEP_MS).toBe(5_000);
    expect(RECAP_DISPLAY_MS).toBe(RECAP_STEP_MS * PHASES.length);
  });

  it("MAX_DIAGNOSIS_TESTS is 3", () => {
    expect(MAX_DIAGNOSIS_TESTS).toBe(3);
  });

  it("MAX_SUBMISSION_LENGTH is 60", () => {
    expect(MAX_SUBMISSION_LENGTH).toBe(60);
  });

  it("MIN_PLAYERS is 3", () => {
    expect(MIN_PLAYERS).toBe(3);
  });

  it("MAX_PLAYERS is 12", () => {
    expect(MAX_PLAYERS).toBe(12);
  });

  it("PHASE_WIN_POINTS is 100", () => {
    expect(PHASE_WIN_POINTS).toBe(100);
  });

  it("PHASE_RUNNER_UP_POINTS is 25", () => {
    expect(PHASE_RUNNER_UP_POINTS).toBe(25);
  });
});

// ── tallyRoleVotes ──────────────────────────────────────────────────────────

describe("tallyRoleVotes", () => {
  const playerIds = ["p1", "p2", "p3", "p4", "p5"];

  it("assigns patient, doctor, nurse based on majority vote", () => {
    const votes = new Map([
      ["p1", { patient: "p1", doctor: "p2", nurse: "p3" }],
      ["p2", { patient: "p1", doctor: "p2", nurse: "p3" }],
      ["p3", { patient: "p1", doctor: "p2", nurse: "p3" }],
    ]);

    const roles = tallyRoleVotes(votes, playerIds);

    expect(roles.get("p1")).toBe("patient");
    expect(roles.get("p2")).toBe("doctor");
    expect(roles.get("p3")).toBe("nurse");
    expect(roles.get("p4")).toBe("bystander");
    expect(roles.get("p5")).toBe("bystander");
  });

  it("assigns exactly one patient, one doctor, one nurse", () => {
    const votes = new Map([
      ["p1", { patient: "p2", doctor: "p3", nurse: "p4" }],
      ["p2", { patient: "p3", doctor: "p4", nurse: "p5" }],
    ]);

    const roles = tallyRoleVotes(votes, playerIds);

    const roleValues = [...roles.values()];
    expect(roleValues.filter((r) => r === "patient")).toHaveLength(1);
    expect(roleValues.filter((r) => r === "doctor")).toHaveLength(1);
    expect(roleValues.filter((r) => r === "nurse")).toHaveLength(1);
  });

  it("assigns all players a role", () => {
    const votes = new Map([
      ["p1", { patient: "p1", doctor: "p2", nurse: "p3" }],
    ]);

    const roles = tallyRoleVotes(votes, playerIds);
    expect(roles.size).toBe(5);

    for (const id of playerIds) {
      expect(roles.has(id)).toBe(true);
    }
  });

  it("does not assign the same player to multiple roles", () => {
    const votes = new Map([
      ["p1", { patient: "p1", doctor: "p1", nurse: "p1" }],
      ["p2", { patient: "p1", doctor: "p1", nurse: "p1" }],
    ]);

    const roles = tallyRoleVotes(votes, playerIds);

    // p1 should only get one role (the first assigned: patient)
    expect(roles.get("p1")).toBe("patient");

    const roleValues = [...roles.values()];
    const assigned = new Set(
      [...roles.entries()].filter(([, r]) => r !== "bystander").map(([id]) => id),
    );
    // All three main roles should be different players
    expect(assigned.size).toBe(3);
  });

  it("falls back to random assignment when no votes cast", () => {
    const votes = new Map<string, { patient: string; doctor: string; nurse: string }>();
    const rng = () => 0; // deterministic

    const roles = tallyRoleVotes(votes, playerIds, rng);

    const roleValues = [...roles.values()];
    expect(roleValues.filter((r) => r === "patient")).toHaveLength(1);
    expect(roleValues.filter((r) => r === "doctor")).toHaveLength(1);
    expect(roleValues.filter((r) => r === "nurse")).toHaveLength(1);
  });

  it("handles exactly 3 players (no bystanders)", () => {
    const threePlayerIds = ["p1", "p2", "p3"];
    const votes = new Map([
      ["p1", { patient: "p1", doctor: "p2", nurse: "p3" }],
      ["p2", { patient: "p1", doctor: "p2", nurse: "p3" }],
    ]);

    const roles = tallyRoleVotes(votes, threePlayerIds);

    expect(roles.size).toBe(3);
    const roleValues = [...roles.values()];
    expect(roleValues.filter((r) => r === "bystander")).toHaveLength(0);
  });
});

// ── assignRolesRandomly ─────────────────────────────────────────────────────

describe("assignRolesRandomly", () => {
  it("assigns exactly one patient, one doctor, one nurse", () => {
    const roles = assignRolesRandomly(["p1", "p2", "p3", "p4"]);

    const roleValues = [...roles.values()];
    expect(roleValues.filter((r) => r === "patient")).toHaveLength(1);
    expect(roleValues.filter((r) => r === "doctor")).toHaveLength(1);
    expect(roleValues.filter((r) => r === "nurse")).toHaveLength(1);
    expect(roleValues.filter((r) => r === "bystander")).toHaveLength(1);
  });

  it("assigns all players", () => {
    const playerIds = ["p1", "p2", "p3"];
    const roles = assignRolesRandomly(playerIds);
    expect(roles.size).toBe(3);
  });

  it("is deterministic with fixed rng", () => {
    let callCount = 0;
    const rng = () => {
      callCount++;
      return 0.5;
    };
    const roles1 = assignRolesRandomly(["a", "b", "c"], () => 0.5);
    const roles2 = assignRolesRandomly(["a", "b", "c"], () => 0.5);
    expect([...roles1.entries()]).toEqual([...roles2.entries()]);
  });
});

// ── normalizeSubmission ─────────────────────────────────────────────────────

describe("normalizeSubmission", () => {
  it("trims whitespace", () => {
    expect(normalizeSubmission("  hello  ")).toBe("hello");
  });

  it("returns null for empty string", () => {
    expect(normalizeSubmission("")).toBeNull();
  });

  it("returns null for whitespace-only input", () => {
    expect(normalizeSubmission("   ")).toBeNull();
  });

  it("enforces max length", () => {
    const longText = "a".repeat(100);
    const result = normalizeSubmission(longText);
    expect(result?.length).toBe(MAX_SUBMISSION_LENGTH);
  });

  it("preserves original casing", () => {
    expect(normalizeSubmission("Acute Wobble Syndrome")).toBe("Acute Wobble Syndrome");
  });
});

// ── isValidBodyPart ─────────────────────────────────────────────────────────

describe("isValidBodyPart", () => {
  it("returns true for valid body parts", () => {
    expect(isValidBodyPart("head")).toBe(true);
    expect(isValidBodyPart("spleen")).toBe(true);
    expect(isValidBodyPart("left knee")).toBe(true);
  });

  it("returns false for invalid body parts", () => {
    expect(isValidBodyPart("brain")).toBe(false);
    expect(isValidBodyPart("")).toBe(false);
    expect(isValidBodyPart("not a body part")).toBe(false);
  });
});

// ── isValidAction ───────────────────────────────────────────────────────────

describe("isValidAction", () => {
  it("returns true for valid actions", () => {
    expect(isValidAction("Punch")).toBe(true);
    expect(isValidAction("Shock")).toBe(true);
    expect(isValidAction("Slap")).toBe(true);
  });

  it("returns false for invalid actions", () => {
    expect(isValidAction("Kick")).toBe(false);
    expect(isValidAction("")).toBe(false);
    expect(isValidAction("punch")).toBe(false); // case-sensitive
  });
});

describe("isValidFunnyTest", () => {
  it("returns true for valid tests", () => {
    expect(isValidFunnyTest("Gave it a close look")).toBe(true);
    expect(isValidFunnyTest("Put it in rice for a minute")).toBe(true);
  });

  it("returns false for invalid tests", () => {
    expect(isValidFunnyTest("X-rayed the moon")).toBe(false);
  });
});

describe("normalizeFunnyTests", () => {
  it("keeps valid unique tests in order", () => {
    expect(
      normalizeFunnyTests([
        "Gave it a close look",
        "Gave it a close look",
        "Poked it",
        "Did a long sniff test",
      ]),
    ).toEqual(["Gave it a close look", "Poked it", "Did a long sniff test"]);
  });

  it("drops invalid tests and clamps to max", () => {
    expect(
      normalizeFunnyTests([
        "bad",
        "Gave it a close look",
        "Did a long sniff test",
        "Shook it",
        "Poked it",
      ]),
    ).toEqual(["Gave it a close look", "Did a long sniff test", "Shook it"]);
  });
});

describe("haveAllExpectedPlayersResponded", () => {
  it("returns true when every expected player responds", () => {
    expect(haveAllExpectedPlayersResponded(["p1", "p2", "p3"], ["p3", "p1", "p2"])).toBe(
      true,
    );
  });

  it("returns false when an expected player is missing", () => {
    expect(haveAllExpectedPlayersResponded(["p1", "p2"], ["p1"])).toBe(false);
  });

  it("ignores duplicate and unexpected responders", () => {
    expect(
      haveAllExpectedPlayersResponded(["p1", "p2"], ["p1", "spectator", "p1", "p2"]),
    ).toBe(true);
  });
});

// ── tallySubmissionVotes ────────────────────────────────────────────────────

describe("tallySubmissionVotes", () => {
  it("counts votes correctly", () => {
    const submissions: Submission[] = [
      { playerId: "p1", text: "Wobbly Knee Syndrome" },
      { playerId: "p2", text: "Acute Flibbertigibbitis" },
    ];

    const votes = new Map([
      ["p3", "p1"],
      ["p4", "p1"],
      ["p5", "p2"],
    ]);

    const results = tallySubmissionVotes(submissions, votes);

    const p1Result = results.find((r) => r.playerId === "p1");
    const p2Result = results.find((r) => r.playerId === "p2");
    expect(p1Result?.voteCount).toBe(2);
    expect(p2Result?.voteCount).toBe(1);
  });

  it("sorts by vote count descending", () => {
    const submissions: Submission[] = [
      { playerId: "p1", text: "A" },
      { playerId: "p2", text: "B" },
      { playerId: "p3", text: "C" },
    ];

    const votes = new Map([
      ["p4", "p3"], // 2 votes for p3
      ["p5", "p3"],
      ["p6", "p1"], // 1 vote for p1
    ]);

    const results = tallySubmissionVotes(submissions, votes);

    expect(results[0].playerId).toBe("p3");
    expect(results[0].voteCount).toBe(2);
  });

  it("ignores votes for non-existent submissions", () => {
    const submissions: Submission[] = [
      { playerId: "p1", text: "A" },
    ];

    const votes = new Map([
      ["p2", "p99"], // non-existent
    ]);

    const results = tallySubmissionVotes(submissions, votes);
    expect(results[0].voteCount).toBe(0);
  });

  it("handles no votes", () => {
    const submissions: Submission[] = [
      { playerId: "p1", text: "A" },
    ];

    const results = tallySubmissionVotes(submissions, new Map());
    expect(results[0].voteCount).toBe(0);
  });

  it("handles empty submissions", () => {
    const results = tallySubmissionVotes([], new Map());
    expect(results).toHaveLength(0);
  });

  it("preserves body part and action in results", () => {
    const submissions: Submission[] = [
      { playerId: "p1", text: "Twist & Shout", bodyPart: "left knee", action: "Shake" },
    ];

    const results = tallySubmissionVotes(submissions, new Map());
    expect(results[0].bodyPart).toBe("left knee");
    expect(results[0].action).toBe("Shake");
  });

  it("preserves funny tests in results", () => {
    const submissions: Submission[] = [
      { playerId: "p1", text: "Acute Honk Fever", tests: ["Poked it", "Shook it"] },
    ];

    const results = tallySubmissionVotes(submissions, new Map());
    expect(results[0].tests).toEqual(["Poked it", "Shook it"]);
  });

  it("applies weighted votes", () => {
    const submissions: Submission[] = [
      { playerId: "p1", text: "A" },
      { playerId: "p2", text: "B" },
    ];
    const votes = new Map([
      ["patient", "p1"],
      ["nurse", "p2"],
      ["bystander", "p2"],
    ]);
    const weights = new Map([
      ["patient", 2],
      ["nurse", 1],
      ["bystander", 1],
    ]);

    const results = tallySubmissionVotes(submissions, votes, weights);

    expect(results[0].playerId).toBe("p1");
    expect(results[0].voteCount).toBe(2);
    expect(results[1].voteCount).toBe(2);
  });
});

describe("getPhaseVoteWeight", () => {
  it("doubles the patient vote in complaint", () => {
    expect(getPhaseVoteWeight("patient", "complaint")).toBe(2);
    expect(getPhaseVoteWeight("patient", "diagnosis")).toBe(1);
  });

  it("doubles the nurse vote in diagnosis", () => {
    expect(getPhaseVoteWeight("nurse", "diagnosis")).toBe(2);
  });

  it("doubles the doctor vote in catchphrase", () => {
    expect(getPhaseVoteWeight("doctor", "catchphrase")).toBe(2);
  });
});

// ── computePhasePoints ──────────────────────────────────────────────────────

describe("computePhasePoints", () => {
  it("awards PHASE_WIN_POINTS to the winner", () => {
    const results = [
      { playerId: "p1", text: "A", voteCount: 3 },
      { playerId: "p2", text: "B", voteCount: 1 },
    ];

    const points = computePhasePoints(results, 5);
    expect(points.get("p1")).toBe(PHASE_WIN_POINTS);
  });

  it("awards runner-up points when 4+ players", () => {
    const results = [
      { playerId: "p1", text: "A", voteCount: 3 },
      { playerId: "p2", text: "B", voteCount: 2 },
      { playerId: "p3", text: "C", voteCount: 1 },
    ];

    const points = computePhasePoints(results, 4);
    expect(points.get("p1")).toBe(PHASE_WIN_POINTS);
    expect(points.get("p2")).toBe(PHASE_RUNNER_UP_POINTS);
  });

  it("does not award runner-up points when fewer than 4 players", () => {
    const results = [
      { playerId: "p1", text: "A", voteCount: 2 },
      { playerId: "p2", text: "B", voteCount: 1 },
    ];

    const points = computePhasePoints(results, 3);
    expect(points.get("p1")).toBe(PHASE_WIN_POINTS);
    expect(points.has("p2")).toBe(false);
  });

  it("awards win points to all tied players", () => {
    const results = [
      { playerId: "p1", text: "A", voteCount: 2 },
      { playerId: "p2", text: "B", voteCount: 2 },
      { playerId: "p3", text: "C", voteCount: 1 },
    ];

    const points = computePhasePoints(results, 5);
    expect(points.get("p1")).toBe(PHASE_WIN_POINTS);
    expect(points.get("p2")).toBe(PHASE_WIN_POINTS);
  });

  it("returns empty map for empty results", () => {
    const points = computePhasePoints([], 5);
    expect(points.size).toBe(0);
  });

  it("does not award runner-up when runner-up has 0 votes", () => {
    const results = [
      { playerId: "p1", text: "A", voteCount: 3 },
      { playerId: "p2", text: "B", voteCount: 0 },
    ];

    const points = computePhasePoints(results, 5);
    expect(points.get("p1")).toBe(PHASE_WIN_POINTS);
    expect(points.has("p2")).toBe(false);
  });
});

// ── Integration ─────────────────────────────────────────────────────────────

describe("integration: full round flow", () => {
  it("end-to-end: assign roles → submit → vote → score", () => {
    const playerIds = ["p1", "p2", "p3", "p4", "p5"];

    // 1. Role voting
    const roleVotes = new Map([
      ["p1", { patient: "p2", doctor: "p3", nurse: "p4" }],
      ["p2", { patient: "p2", doctor: "p3", nurse: "p4" }],
      ["p3", { patient: "p2", doctor: "p3", nurse: "p4" }],
      ["p4", { patient: "p1", doctor: "p5", nurse: "p4" }],
      ["p5", { patient: "p2", doctor: "p3", nurse: "p5" }],
    ]);

    const roles = tallyRoleVotes(roleVotes, playerIds);

    // p2 should be patient (4 votes), p3 doctor (4 votes), p4 nurse (3 votes)
    expect(roles.get("p2")).toBe("patient");
    expect(roles.get("p3")).toBe("doctor");
    expect(roles.get("p4")).toBe("nurse");
    expect(roles.get("p1")).toBe("bystander");
    expect(roles.get("p5")).toBe("bystander");

    // 2. Complaint submissions
    const complaintSubmissions: Submission[] = [
      { playerId: "p1", text: "My elbow is singing opera", bodyPart: "left elbow" },
      { playerId: "p2", text: "Everything tastes purple", bodyPart: "mouth" },
      { playerId: "p3", text: "My knee predicts the weather", bodyPart: "left knee" },
      { playerId: "p4", text: "I sneeze confetti", bodyPart: "nose" },
      { playerId: "p5", text: "My spine plays jazz", bodyPart: "spine" },
    ];

    // 3. Complaint voting
    const complaintVotes = new Map([
      ["p1", "p3"], // p1 votes for p3
      ["p2", "p3"], // p2 votes for p3
      ["p3", "p1"], // p3 votes for p1 (can't vote for self normally, but logic doesn't enforce here)
      ["p4", "p3"], // p4 votes for p3
      ["p5", "p1"], // p5 votes for p1
    ]);

    const complaintResults = tallySubmissionVotes(complaintSubmissions, complaintVotes);

    // p3 should win with 3 votes
    expect(complaintResults[0].playerId).toBe("p3");
    expect(complaintResults[0].voteCount).toBe(3);
    expect(complaintResults[0].text).toBe("My knee predicts the weather");

    // 4. Compute points
    const points = computePhasePoints(complaintResults, 5);
    expect(points.get("p3")).toBe(PHASE_WIN_POINTS); // winner
    expect(points.get("p1")).toBe(PHASE_RUNNER_UP_POINTS); // runner up with 2 votes
  });

  it("validates submission normalization across phases", () => {
    // Empty submission
    expect(normalizeSubmission("")).toBeNull();
    expect(normalizeSubmission("   ")).toBeNull();

    // Valid submission
    const submission = normalizeSubmission("  Reverse Flibbertigibbitis  ");
    expect(submission).toBe("Reverse Flibbertigibbitis");

    // Long submission truncated
    const longSubmission = normalizeSubmission("A".repeat(100));
    expect(longSubmission?.length).toBe(60);

    // Body part and action validation
    expect(isValidBodyPart("spleen")).toBe(true);
    expect(isValidBodyPart("brain")).toBe(false);
    expect(isValidAction("Punch")).toBe(true);
    expect(isValidAction("Kick")).toBe(false);
  });

  it("keeps bystanders fully eligible for submissions and votes", () => {
    const playerIds = ["p1", "p2", "p3", "p4"];
    const roles = tallyRoleVotes(
      new Map([
        ["p1", { patient: "p1", doctor: "p2", nurse: "p3" }],
        ["p2", { patient: "p1", doctor: "p2", nurse: "p3" }],
      ]),
      playerIds,
      () => 0,
    );

    expect(roles.get("p4")).toBe("bystander");

    const submissions: Submission[] = [
      { playerId: "p4", text: "Deploy the jazz defibrillator", action: "Shock" },
      { playerId: "p2", text: "Reboot the ankle", action: "Shake" },
    ];
    const votes = new Map([
      ["p1", "p4"],
      ["p3", "p4"],
      ["p4", "p2"],
    ]);

    const results = tallySubmissionVotes(submissions, votes);

    expect(results[0].playerId).toBe("p4");
    expect(results[0].action).toBe("Shock");
    expect(results[0].voteCount).toBe(2);
  });
});

describe("MedicalStoryGame timed payloads", () => {
  function createRoomStub() {
    const players = new Map([
      ["p1", { id: "p1", name: "Alex", score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }],
      ["p2", { id: "p2", name: "Blair", score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }],
      ["p3", { id: "p3", name: "Casey", score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }],
    ]);

    return {
      state: {
        phase: "in_round",
        selectedGame: "registry-43-medical-story",
        phaseStartedAt: 0,
        currentRound: 1,
        isPracticeRound: false,
        roundDurationSecs: 60,
        gameConfig: {
          roundCount: 1,
          timeLimitSecs: 60,
          practiceRoundEnabled: false,
        },
        players,
      },
      broadcast: vi.fn(),
      clients: [],
    } as any;
  }

  it("broadcasts server timestamps for every timed phase", async () => {
    const room = createRoomStub();
    const game = new MedicalStoryGame(room) as any;

    game.delay = () => Promise.resolve();
    game._waitForRoleVotes = () => Promise.resolve();
    game._waitForSubmissions = async (playerIds: string[]) => {
      const round = game.round;
      const authorId = playerIds[0];
      round.submissions.set(authorId, {
        playerId: authorId,
        text: `submission-${round.currentPhase}`,
      });
    };
    game._waitForVotes = () => Promise.resolve();

    await game.runRound(1);

    const broadcasts: { type: string; payload: Record<string, unknown> }[] = room.broadcast.mock.calls.map(
      ([type, payload]: [string, Record<string, unknown>]) => ({
        type,
        payload,
      }),
    );

    for (const type of ["ms_role_phase", "ms_phase_preview", "ms_submission_phase", "ms_voting_phase"]) {
      const matching = broadcasts.filter((event) => event.type === type);
      expect(matching.length).toBeGreaterThan(0);
      for (const event of matching) {
        expect(event.payload.durationMs).toBeGreaterThan(0);
        expect(event.payload.serverTimestamp).toEqual(expect.any(Number));
      }
    }
  });

  it("ignores stale submission timeouts after a phase resolves early", async () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new MedicalStoryGame(room) as any;

    const firstWait = game._waitForSubmissions(["p1"]);
    game.round = {
      roles: new Map(),
      roleVotes: new Map(),
      currentPhase: "complaint",
      submissions: new Map(),
      phaseVotes: new Map(),
      submittedPlayers: new Set(["p1"]),
      votedPlayers: new Set(),
      phaseWinners: new Map(),
      history: [],
    };
    game._checkSubmissionsComplete(["p1"]);
    await firstWait;

    const secondWait = game._waitForSubmissions(["p2"]);
    expect(game.submissionResolve).not.toBeNull();

    vi.advanceTimersByTime(44_999);
    await Promise.resolve();

    expect(game.submissionResolve).not.toBeNull();

    void secondWait;
  });
});

// ── Audit fixes: GX-02 / GX-05 / GX-06 / GX-08 / G43-1 ───────────────────────

describe("MedicalStoryGame audit fixes", () => {
  function createRoom(playerIds: string[] = ["p1", "p2", "p3"], tvIds: string[] = []) {
    const players = new Map(
      playerIds.map((id) => [id, { id, name: id.toUpperCase(), score: 0, isReady: false, isEliminated: false, isConnected: true, disconnectedAt: 0 }]),
    );
    return {
      state: {
        phase: "in_round",
        selectedGame: "registry-43-medical-story",
        roomCode: "MEDS",
        phaseStartedAt: 0,
        currentRound: 1,
        isPracticeRound: false,
        roundDurationSecs: 60,
        gameConfig: { roundCount: 1, timeLimitSecs: 60, practiceRoundEnabled: false },
        players,
      },
      broadcast: vi.fn(),
      clients: [...playerIds, ...tvIds].map((sessionId) => ({ sessionId, send: vi.fn() })),
      getViewScreenSessionIds: () => new Set(tvIds),
    } as any;
  }

  function phaseResults(room: any) {
    return room.broadcast.mock.calls
      .filter(([type]: [string]) => type === "ms_phase_result")
      .map(([, payload]: [string, any]) => payload);
  }

  /** Run a full round with instant waits; `vote` decides each phase's votes. */
  async function runStubbedRound(room: any, vote: (game: any) => void) {
    const game = new MedicalStoryGame(room) as any;
    game.delay = () => Promise.resolve();
    game._waitForRoleVotes = () => Promise.resolve();
    game._waitForSubmissions = async (playerIds: string[]) => {
      for (const id of playerIds) {
        game.round.submissions.set(id, { playerId: id, text: `${id}-${game.round.currentPhase}` });
        game.round.submittedPlayers.add(id);
      }
    };
    game._waitForVotes = async () => vote(game);
    await game.runRound(1);
    return game;
  }

  it("onLoad keeps cumulative playlist scores (GX-06)", async () => {
    const room = createRoom();
    room.state.players.get("p1").score = 300;
    const game = new MedicalStoryGame(room) as any;
    await game.onLoad();
    expect(room.state.players.get("p1").score).toBe(300);
  });

  it("drops practice-round pendingScores when the next round starts (GX-05)", async () => {
    const room = createRoom(["p1", "p2"]); // < 3 players → round skipped
    const game = new MedicalStoryGame(room) as any;
    game.pendingScores.set("p1", 100); // earned in the unscored practice round
    await game.runRound(1);
    game.scoreRound(1);
    expect(room.state.players.get("p1").score).toBe(0);
  });

  it("reports no winner (not a zero-vote 'winner') when nobody votes (G43-1)", async () => {
    const room = createRoom();
    await runStubbedRound(room, () => {});
    for (const result of phaseResults(room)) {
      expect(result.phaseWinner).toBeNull();
      expect(result.phaseWinners).toEqual([]);
      expect(result.points).toEqual({});
    }
  });

  it("sends every tied winner in phaseWinners (G43-1)", async () => {
    const room = createRoom();
    await runStubbedRound(room, (game) => {
      // p1 → p2, p2 → p1, p3 abstains: p1 and p2 tie at one vote each.
      game.round.phaseVotes.set("p1", "p2");
      game.round.phaseVotes.set("p2", "p1");
      game.round.votedPlayers.add("p1");
      game.round.votedPlayers.add("p2");
    });
    const complaint = phaseResults(room).find((r: any) => r.phase === "complaint");
    // Patient votes count double in the complaint phase, so look at diagnosis
    // for a pure 1–1 tie when the voters are bystanders/doctor.
    const tied = phaseResults(room).filter((r: any) => r.phaseWinners.length === 2);
    expect(complaint).toBeDefined();
    expect(tied.length).toBeGreaterThan(0);
    for (const result of tied) {
      expect(result.phaseWinners.map((w: any) => w.playerId).sort()).toEqual(["p1", "p2"]);
      expect(result.points.p1).toBeGreaterThan(0);
      expect(result.points.p2).toBeGreaterThan(0);
    }
  });

  it("re-targets votes that still name a refreshed player's old id (GX-08)", () => {
    const room = createRoom();
    const game = new MedicalStoryGame(room) as any;
    game.round = {
      roles: new Map(),
      roleVotes: new Map(),
      currentPhase: "complaint",
      submissions: new Map([["p2", { playerId: "p2", text: "ouch" }]]),
      phaseVotes: new Map(),
      submittedPlayers: new Set(["p2"]),
      votedPlayers: new Set(),
      phaseWinners: new Map(),
      history: [],
    };
    game.votingResolve = () => {};
    game.lastSync = { type: "ms_voting_phase", payload: { submissions: [{ playerId: "p2", text: "ouch" }] } };

    game.onPlayerReconnected("p2", "p2b", { sessionId: "p2b" });
    expect(game.lastSync.payload.submissions[0].playerId).toBe("p2b");

    // p1's phone still shows the pre-refresh id.
    game.handleInput({ sessionId: "p1" }, { action: "ms_vote", targetPlayerId: "p2" });
    expect(game.round.phaseVotes.get("p1")).toBe("p2b");
  });

  it("accepts role votes naming a refreshed player's old id (GX-08)", () => {
    const room = createRoom();
    const game = new MedicalStoryGame(room) as any;
    game.round = {
      roles: new Map(), roleVotes: new Map(), currentPhase: null, submissions: new Map(), phaseVotes: new Map(),
      submittedPlayers: new Set(), votedPlayers: new Set(), phaseWinners: new Map(), history: [],
    };
    game.roleVoteResolve = () => {};
    game.expectedRoleVotePlayerIds = ["p1", "p2", "p3"];
    game.onPlayerReconnected("p3", "p3b", { sessionId: "p3b" });
    game.handleInput({ sessionId: "p1" }, { action: "ms_role_vote", patient: "p3", doctor: "p2", nurse: "p1" });
    expect(game.round.roleVotes.get("p1")).toEqual({ patient: "p3b", doctor: "p2", nurse: "p1" });
  });

  it("ignores non-string / non-array input fields instead of throwing", () => {
    const room = createRoom();
    const game = new MedicalStoryGame(room) as any;
    game.round = {
      roles: new Map(), roleVotes: new Map(), currentPhase: "diagnosis", submissions: new Map(), phaseVotes: new Map(),
      submittedPlayers: new Set(), votedPlayers: new Set(), phaseWinners: new Map(), history: [],
    };
    game.submissionResolve = () => {};
    const client = room.clients[0];
    expect(() => {
      game.handleInput(client, { action: "ms_submit", text: 5 });
      game.handleInput(client, { action: "ms_submit", text: "Spleen-itis", tests: 7 });
      game.handleInput(client, { action: "ms_vote", targetPlayerId: {} });
      game.handleInput(client, { action: 3 });
    }).not.toThrow();
    expect(game.round.submissions.get("p1")?.tests).toEqual([]);
  });

  it("syncs a TV with the shared snapshot only, and a phone with its own acks (GX-02)", () => {
    const room = createRoom(["p1", "p2", "p3"], ["tv"]);
    const game = new MedicalStoryGame(room) as any;
    game.round = {
      roles: new Map(), roleVotes: new Map(), currentPhase: "complaint", submissions: new Map([["p1", { playerId: "p1", text: "ow" }]]),
      phaseVotes: new Map(), submittedPlayers: new Set(["p1"]), votedPlayers: new Set(), phaseWinners: new Map(), history: [],
    };
    game.lastSync = { type: "ms_submission_phase", payload: { phase: "complaint", durationMs: 45_000, serverTimestamp: 1 } };

    const tv = room.clients.find((c: any) => c.sessionId === "tv");
    game.requestRoundStateSync(tv);
    expect(tv.send.mock.calls.map((c: any[]) => c[0])).toEqual(["ms_submission_phase"]);

    const p1 = room.clients[0];
    game.requestRoundStateSync(p1);
    expect(p1.send.mock.calls.map((c: any[]) => c[0])).toEqual(["ms_submission_phase", "ms_submit_ack"]);
    expect(p1.send.mock.calls[1][1]).toEqual({ accepted: true });
  });

  it("does not replay the previous round's recap after a skipped round", async () => {
    const room = createRoom(["p1", "p2"], ["tv"]);
    const game = new MedicalStoryGame(room) as any;
    game.lastSync = { type: "ms_round_recap", payload: {} };
    await game.runRound(2);
    const tv = room.clients.find((c: any) => c.sessionId === "tv");
    game.requestRoundStateSync(tv);
    expect(tv.send.mock.calls[0][0]).toBe("round_skipped");
  });
});
