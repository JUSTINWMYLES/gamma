import { afterEach, describe, expect, it, vi } from "vitest";
import WesternStandoffGame, {
  BYE_POINTS,
  CHAMPION_BONUS,
  CHAMPION_REVEAL_MS,
  DUEL_DISCONNECT_GRACE_MS,
  MATCH_WIN_POINTS,
  NO_MOTION_HANDICAP_MS,
  RUNNER_UP_BONUS,
  STEADY_MAX_MS,
  STEADY_MIN_MS,
} from "../src/games/registry-44-western-standoff";
import {
  MIN_TURN_DELTA_DEG,
  facingHeadingDeg,
  isCalibrationPose,
  isPhoneRaised,
  normalizeOrientation,
  pickDeterministicWinner,
  pickSteadyHoldMs,
  shortestAngleDelta,
  validateShotPose,
} from "../src/games/registry-44-western-standoff/westernStandoffLogic";
import * as clientPose from "../../client/app/src/games/shared/westernStandoffPose";
import { buildBracket } from "../src/utils/bracket";
import { BracketRound, BracketState, Heat } from "../src/schema/BracketState";

function createPlayer(id: string, name: string) {
  return {
    id,
    name,
    score: 0,
    isReady: false,
    isEliminated: false,
    isConnected: true,
    disconnectedAt: 0,
    currentMatchOpponentId: "",
    micPermission: "granted",
    motionPermission: "granted",
  };
}

function createRoomStub(playerIds: string[] = ["p1", "p2"], tvIds: string[] = []) {
  const names = ["Alex", "Blair", "Casey", "Drew"];
  const players = new Map(
    playerIds.map((id, index) => [id, createPlayer(id, names[index] ?? id)]),
  );

  return {
    state: {
      phase: "in_round",
      selectedGame: "registry-44-western-standoff",
      hostSessionId: playerIds[0] ?? "",
      phaseStartedAt: 0,
      currentRound: 1,
      isPracticeRound: false,
      roundDurationSecs: 60,
      gameConfig: {
        roundCount: 1,
        timeLimitSecs: 60,
        practiceRoundEnabled: false,
        matchMode: "ffa",
      },
      players,
      bracket: buildBracket(playerIds, 7),
    },
    broadcast: vi.fn(),
    clients: [...playerIds, ...tvIds].map((id) => ({ sessionId: id, send: vi.fn() })),
    getViewScreenSessionIds: () => new Set(tvIds),
  } as any;
}

function getClient(room: ReturnType<typeof createRoomStub>, sessionId: string) {
  return room.clients.find((client: { sessionId: string }) => client.sessionId === sessionId);
}

function createMatch(overrides: Record<string, unknown> = {}) {
  return {
    matchId: "heat-1",
    player1Id: "p1",
    player2Id: "p2",
    bracketRound: 1,
    isPractice: false,
    stage: "live",
    // Back-to-back: p1 locked facing 0°, p2 facing 180° (portrait, reading tilt).
    calibrations: new Map([
      ["p1", { ...CAL_PORTRAIT_READING }],
      ["p2", { alpha: 180, beta: 60, gamma: 0 }],
    ]),
    readyPlayerIds: new Set(["p1", "p2"]),
    drawAt: 1_000,
    ended: false,
    winnerId: "",
    loserId: "",
    shooterId: "",
    reactionMs: 0,
    resolutionReason: "",
    timeoutSeed: 123,
    stageEndsAt: 0,
    noMotionPlayerIds: new Set<string>(),
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ── Realistic device poses ───────────────────────────────────────────────────
//
// Real phones report W3C alpha/beta/gamma. These helpers build a physical
// pose (which way the player faces, how the phone is held) as a rotation
// matrix and convert it to the angles Chromium would report
// (ComputeDeviceOrientationFromRotationMatrix), so tests use triples a phone
// actually produces — not hand-picked numbers that only fit the formula.

const D2R = Math.PI / 180;
type Vec3 = [number, number, number];
const cross = (a: Vec3, b: Vec3): Vec3 => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
/** Unit horizontal vector at a heading measured counter-clockwise from north (like alpha). */
const headingVec = (deg: number): Vec3 => [-Math.sin(deg * D2R), Math.cos(deg * D2R), 0];

function chromiumEuler(r: number[]) {
  let a: number;
  let b: number;
  let g: number;
  if (r[8] > 0) {
    a = Math.atan2(-r[1], r[4]); b = Math.asin(r[7]); g = Math.atan2(-r[6], r[8]);
  } else if (r[8] < 0) {
    a = Math.atan2(r[1], -r[4]); b = -Math.asin(r[7]); b += b >= 0 ? -Math.PI : Math.PI; g = Math.atan2(r[6], -r[8]);
  } else if (r[6] > 0) {
    a = Math.atan2(-r[1], r[4]); b = Math.asin(r[7]); g = -Math.PI / 2;
  } else if (r[6] < 0) {
    a = Math.atan2(r[1], -r[4]); b = -Math.asin(r[7]); b += b >= 0 ? -Math.PI : Math.PI; g = -Math.PI / 2;
  } else {
    a = Math.atan2(r[3], r[0]); b = r[7] > 0 ? Math.PI / 2 : -Math.PI / 2; g = 0;
  }
  if (a < 0) a += 2 * Math.PI;
  const round1 = (rad: number) => Math.round((rad / D2R) * 10) / 10 + 0; // + 0 folds -0
  return { alpha: round1(a), beta: round1(b), gamma: round1(g) };
}

/**
 * The game's grip: phone held up in front of the player, screen toward their
 * face. `facing` = where the player faces; `tiltBack` = how far the top edge
 * leans away from vertical (0 upright, 90 flat face up, negative = toward
 * you); `roll` = rotation about the screen normal (±90 = held sideways).
 */
function grip(facing: number, tiltBack = 0, roll = 0) {
  const f = headingVec(facing);
  const up: Vec3 = [0, 0, 1];
  const t = tiltBack * D2R;
  let y = f.map((v, i) => v * Math.sin(t) + up[i]! * Math.cos(t)) as Vec3;
  const z = f.map((v, i) => -v * Math.cos(t) + up[i]! * Math.sin(t)) as Vec3;
  const x0 = cross(y, z);
  const r = roll * D2R;
  y = y.map((v, i) => v * Math.cos(r) - x0[i]! * Math.sin(r)) as Vec3;
  const x = cross(y, z);
  return chromiumEuler([x[0], y[0], z[0], x[1], y[1], z[1], x[2], y[2], z[2]]);
}

// Triples below were produced by grip() and are what Chrome reports for them.
const CAL_PORTRAIT_READING = { alpha: 0, beta: 60, gamma: 0 }; // facing away, tilted back 30°
const CAL_PORTRAIT_UPRIGHT = { alpha: 0, beta: 90, gamma: 0 };
const CAL_NEARLY_FLAT = { alpha: 8.5, beta: 19.8, gamma: -2.9 }; // 70° back, slight roll
const CAL_ROLLED = { alpha: 1.7, beta: 48.5, gamma: 13.9 }; // facing 20°, 40° back, rolled 12°
const SHOT_ABOUT_FACE_UPRIGHT = { alpha: 180, beta: 90, gamma: 0 };
const SHOT_ABOUT_FACE_TILTED = { alpha: 189.3, beta: 69.4, gamma: -13.5 }; // 175°, 20° back
const SHOT_ABOUT_FACE_SIDEWAYS = { alpha: 275, beta: 0, gamma: -80 }; // 185°, landscape
const SHOT_ABOUT_FACE_SIDEWAYS_OTHER = { alpha: 80, beta: 0, gamma: 85 }; // 170°, landscape the other way
const SHOT_WOBBLE_PLUS = { alpha: 180.7, beta: 72, gamma: 32.9 }; // 215°
const SHOT_WOBBLE_MINUS = { alpha: 177.4, beta: 61.1, gamma: -29 }; // 145°
const SHOT_QUARTER_PORTRAIT = { alpha: 90, beta: 90, gamma: 0 };
const SHOT_QUARTER_SIDEWAYS = { alpha: 180, beta: 0, gamma: -80 }; // 90° turn held sideways
const SHOT_QUARTER_SIDEWAYS_RIGHT = { alpha: 360, beta: 0, gamma: -80 }; // 270° (quarter right)
const SHOT_QUARTER_PLUS_20 = { alpha: 110, beta: 80, gamma: 0 };
const SHOT_NO_TURN = { alpha: 5, beta: 80, gamma: 0 };
const SHOT_ABOUT_FACE_FLAT_AT_HIP = { alpha: 180, beta: 10, gamma: 0 };
const PHONE_FACE_DOWN = { alpha: 180, beta: 180, gamma: 0 };

describe("westernStandoffLogic", () => {
  it("normalizes alpha and rejects incomplete orientation payloads", () => {
    expect(normalizeOrientation({ alpha: -10, beta: 5, gamma: 90 })).toEqual({
      alpha: 350,
      beta: 5,
      gamma: 90,
    });

    expect(normalizeOrientation({ alpha: 0, beta: 0 })).toBeNull();
    expect(shortestAngleDelta(350, 170)).toBe(180);
  });

  it("the test pose generator reproduces the recorded device triples", () => {
    expect(grip(0, 30)).toEqual(CAL_PORTRAIT_READING);
    expect(grip(185, 10, 90)).toEqual(SHOT_ABOUT_FACE_SIDEWAYS);
    expect(grip(90, 10, 90)).toEqual(SHOT_QUARTER_SIDEWAYS);
  });

  it("reads the facing from the phone's back, whatever the roll", () => {
    expect(facingHeadingDeg(CAL_PORTRAIT_READING)).toBeCloseTo(0, 5);
    expect(facingHeadingDeg(SHOT_ABOUT_FACE_UPRIGHT)).toBeCloseTo(180, 5);
    expect(facingHeadingDeg(SHOT_ABOUT_FACE_SIDEWAYS)).toBeCloseTo(185, 0);
    expect(facingHeadingDeg(SHOT_QUARTER_PORTRAIT)).toBeCloseTo(90, 5);
    expect(facingHeadingDeg(PHONE_FACE_DOWN)).toBeNull();
    expect(isCalibrationPose(PHONE_FACE_DOWN)).toBe(false);
  });

  it.each([
    ["portrait reading tilt", CAL_PORTRAIT_READING],
    ["portrait upright", CAL_PORTRAIT_UPRIGHT],
    ["nearly flat", CAL_NEARLY_FLAT],
    ["rolled", CAL_ROLLED],
  ])("passes an honest about-face after a %s calibration", (_name, calibration) => {
    for (const shot of [
      SHOT_ABOUT_FACE_UPRIGHT,
      SHOT_ABOUT_FACE_TILTED,
      SHOT_ABOUT_FACE_SIDEWAYS,
      SHOT_ABOUT_FACE_SIDEWAYS_OTHER,
      SHOT_WOBBLE_PLUS,
      SHOT_WOBBLE_MINUS,
    ]) {
      expect(validateShotPose(calibration, shot)).toEqual(
        expect.objectContaining({ valid: true, turnedAround: true, aimed: true }),
      );
    }
  });

  it.each([
    ["portrait reading tilt", CAL_PORTRAIT_READING],
    ["portrait upright", CAL_PORTRAIT_UPRIGHT],
    ["nearly flat", CAL_NEARLY_FLAT],
    ["rolled", CAL_ROLLED],
  ])("fails a quarter turn or no turn after a %s calibration", (_name, calibration) => {
    for (const shot of [
      SHOT_QUARTER_PORTRAIT,
      SHOT_QUARTER_SIDEWAYS,
      SHOT_QUARTER_SIDEWAYS_RIGHT,
      SHOT_QUARTER_PLUS_20,
      SHOT_NO_TURN,
    ]) {
      expect(validateShotPose(calibration, shot)).toEqual(
        expect.objectContaining({ valid: false, turnedAround: false }),
      );
    }
  });

  it("fixes the raw-alpha bug: honest sideways about-face passes, sideways quarter turn fails", () => {
    // The old check compared raw alpha: these read Δα = 85° (rejected) and
    // Δα = 180° (accepted) — exactly backwards.
    expect(shortestAngleDelta(CAL_PORTRAIT_READING.alpha, SHOT_ABOUT_FACE_SIDEWAYS.alpha)).toBe(85);
    expect(shortestAngleDelta(CAL_PORTRAIT_READING.alpha, SHOT_QUARTER_SIDEWAYS.alpha)).toBe(180);
    expect(validateShotPose(CAL_PORTRAIT_READING, SHOT_ABOUT_FACE_SIDEWAYS).valid).toBe(true);
    expect(validateShotPose(CAL_PORTRAIT_READING, SHOT_QUARTER_SIDEWAYS)).toEqual(
      expect.objectContaining({ valid: false, turnedAround: false }),
    );
    expect(validateShotPose(CAL_PORTRAIT_READING, SHOT_QUARTER_SIDEWAYS).turnDeg).toBeCloseTo(90, 0);
  });

  it("needs the phone raised: an about-face with the phone flat at the hip is not aimed", () => {
    expect(isPhoneRaised(SHOT_ABOUT_FACE_FLAT_AT_HIP)).toBe(false);
    expect(validateShotPose(CAL_PORTRAIT_READING, SHOT_ABOUT_FACE_FLAT_AT_HIP)).toEqual(
      expect.objectContaining({ valid: false, turnedAround: true, aimed: false }),
    );
    expect(validateShotPose(CAL_PORTRAIT_READING, PHONE_FACE_DOWN)).toEqual(
      expect.objectContaining({ valid: false, aimed: false, turnDeg: null }),
    );
  });

  it("sweep: every honest about-face passes and every quarter turn fails, across grips and wobble", () => {
    let honest = 0;
    let quarter = 0;
    for (let face = 0; face < 360; face += 41) {
      for (const calTilt of [-10, 0, 15, 30, 45, 60, 75]) {
        for (const calRoll of [-20, 0, 20]) {
          const calibration = grip(face, calTilt, calRoll);
          expect(isCalibrationPose(calibration)).toBe(true);
          for (const shotTilt of [-20, 0, 15, 30, 45]) {
            for (const shotRoll of [-90, -25, 0, 25, 90]) {
              for (const wobble of [-35, -15, 0, 15, 35]) {
                honest++;
                const shot = grip(face + 180 + wobble, shotTilt, shotRoll);
                expect(validateShotPose(calibration, shot).valid, `about-face ${JSON.stringify({ face, calTilt, calRoll, shotTilt, shotRoll, wobble })}`).toBe(true);
              }
              for (const turn of [90, -90, 60, -60]) {
                for (const wobble of [-10, 0, 10]) {
                  quarter++;
                  const shot = grip(face + turn + wobble, shotTilt, shotRoll);
                  expect(validateShotPose(calibration, shot).valid, `quarter ${JSON.stringify({ face, calTilt, calRoll, shotTilt, shotRoll, turn, wobble })}`).toBe(false);
                }
              }
            }
          }
        }
      }
    }
    expect(honest).toBeGreaterThan(5_000);
    expect(quarter).toBeGreaterThan(10_000);
    expect(MIN_TURN_DELTA_DEG).toBe(125);
  });

  it("the phone's live feedback math matches the server (westernStandoffPose.ts parity)", () => {
    for (let alpha = 0; alpha < 360; alpha += 23) {
      for (let beta = -180; beta <= 180; beta += 17) {
        for (let gamma = -90; gamma <= 90; gamma += 13) {
          const o = { alpha, beta, gamma };
          expect(clientPose.facingHeadingDeg(o)).toBe(facingHeadingDeg(o));
          expect(clientPose.isPhoneRaised(o)).toBe(isPhoneRaised(o));
          expect(clientPose.validateShotPose(CAL_ROLLED, o)).toEqual(validateShotPose(CAL_ROLLED, o));
        }
      }
    }
    expect(clientPose.MIN_TURN_DELTA_DEG).toBe(MIN_TURN_DELTA_DEG);
  });

  it("picks timeout winners deterministically", () => {
    expect(pickDeterministicWinner([], 10)).toBe("");
    expect(pickDeterministicWinner(["solo"], 10)).toBe("solo");

    const first = pickDeterministicWinner(["p1", "p2"], 99);
    const second = pickDeterministicWinner(["p1", "p2"], 99);

    expect(first).toBe(second);
    expect(["p1", "p2"]).toContain(first);
  });

  it("holds 'Steady…' for a seeded 1–3.5 s", () => {
    const holds = Array.from({ length: 40 }, (_, i) => pickSteadyHoldMs(i * 7919, STEADY_MIN_MS, STEADY_MAX_MS));
    for (const hold of holds) {
      expect(hold).toBeGreaterThanOrEqual(STEADY_MIN_MS);
      expect(hold).toBeLessThanOrEqual(STEADY_MAX_MS);
    }
    expect(new Set(holds).size).toBeGreaterThan(10);
    expect(pickSteadyHoldMs(42, STEADY_MIN_MS, STEADY_MAX_MS)).toBe(pickSteadyHoldMs(42, STEADY_MIN_MS, STEADY_MAX_MS));
  });
});

describe("WesternStandoffGame shot handling", () => {
  it("rejects an early shot before draw even when orientation data is bad", () => {
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const player = getClient(room, "p1");

    game.currentMatch = createMatch({ stage: "calibrating" });

    game.handleInput(player, { action: "standoff_shoot", alpha: Number.NaN, beta: 0, gamma: 0 });

    expect(player.send).toHaveBeenCalledWith(
      "standoff_invalid_shot",
      expect.objectContaining({ reason: "too_early" }),
    );
  });

  it("rejects invalid live shots after calibration and resolves valid ones", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:02.000Z"));

    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const player = getClient(room, "p1");

    game.currentMatch = createMatch({ drawAt: Date.now() - 250 });

    // A quarter turn, held sideways: the old raw-alpha check let this through.
    game.handleInput(player, { action: "standoff_shoot", ...SHOT_QUARTER_SIDEWAYS });

    expect(player.send).toHaveBeenLastCalledWith(
      "standoff_invalid_shot",
      expect.objectContaining({ reason: "not_turned", turnDeg: 90 }),
    );
    expect(game.currentMatch.ended).toBe(false);

    // Turned around but the phone is down at the hip.
    game.handleInput(player, { action: "standoff_shoot", ...SHOT_ABOUT_FACE_FLAT_AT_HIP });
    expect(player.send).toHaveBeenLastCalledWith(
      "standoff_invalid_shot",
      expect.objectContaining({ reason: "not_aimed" }),
    );
    expect(game.currentMatch.ended).toBe(false);

    // An honest about-face, held sideways.
    game.handleInput(player, { action: "standoff_shoot", ...SHOT_ABOUT_FACE_SIDEWAYS });

    expect(game.currentMatch.ended).toBe(true);
    expect(game.currentMatch.winnerId).toBe("p1");
    expect(game.currentMatch.loserId).toBe("p2");
    expect(game.currentMatch.shooterId).toBe("p1");
    expect(game.currentMatch.reactionMs).toBe(250);

    const resultPayload = room.broadcast.mock.calls.find(
      ([type]: [string]) => type === "standoff_match_result",
    )?.[1];

    expect(resultPayload).toEqual(
      expect.objectContaining({
        winnerId: "p1",
        loserId: "p2",
        shooterId: "p1",
        reason: "shot",
      }),
    );
  });
});

describe("WesternStandoffGame reconnect + duel flow", () => {
  it("migrates sessionId keyed match state, cached payloads, and bracket entries on reconnect", () => {
    const room = createRoomStub(["old-p1", "p2"]);
    room.state.bracket = buildBracket(["old-p1", "p2"], 13);
    room.state.bracket.rounds[0]?.heats[0]?.advancingIds.push("old-p1");

    const game = new WesternStandoffGame(room) as any;
    game.currentMatch = createMatch({
      player1Id: "old-p1",
      winnerId: "old-p1",
      shooterId: "old-p1",
      calibrations: new Map([
        ["old-p1", { alpha: 0, beta: 0, gamma: 0 }],
        ["p2", { alpha: 180, beta: 0, gamma: 0 }],
      ]),
      readyPlayerIds: new Set(["old-p1", "p2"]),
    });
    game.tailSnapshot = { type: "standoff_match_result", payload: { winnerId: "old-p1", loserId: "p2" } };

    game.onPlayerReconnected("old-p1", "new-p1", { sessionId: "new-p1" });

    expect(game.currentMatch.player1Id).toBe("new-p1");
    expect(game.currentMatch.winnerId).toBe("new-p1");
    expect(game.currentMatch.shooterId).toBe("new-p1");
    expect(game.currentMatch.calibrations.has("old-p1")).toBe(false);
    expect(game.currentMatch.calibrations.get("new-p1")).toEqual({ alpha: 0, beta: 0, gamma: 0 });
    expect(game.currentMatch.readyPlayerIds.has("old-p1")).toBe(false);
    expect(game.currentMatch.readyPlayerIds.has("new-p1")).toBe(true);

    expect(game.tailSnapshot.payload).toEqual({ winnerId: "new-p1", loserId: "p2" });

    const heat = room.state.bracket.rounds[0]?.heats[0];
    expect([...heat.playerIds]).toContain("new-p1");
    expect([...heat.playerIds]).not.toContain("old-p1");
    expect([...heat.advancingIds]).toContain("new-p1");
    expect([...heat.advancingIds]).not.toContain("old-p1");
  });

  it("runs a duel from preview through draw and resolves on a valid shot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const player1 = getClient(room, "p1");
    const player2 = getClient(room, "p2");
    game.bracketSeed = 77;

    const duelPromise = game._runDuel({
      matchId: "heat-7",
      player1Id: "p1",
      player2Id: "p2",
      player1Name: "Alex",
      player2Name: "Blair",
      bracketRound: 1,
      isPractice: false,
    });

    expect(room.broadcast).toHaveBeenCalledWith(
      "standoff_match_preview",
      expect.objectContaining({ matchId: "heat-7", player1Id: "p1", player2Id: "p2" }),
    );

    await vi.advanceTimersByTimeAsync(10_000);
    expect(game.currentMatch.stage).toBe("calibrating");

    game.handleInput(player1, { action: "standoff_calibrate_done", ...CAL_PORTRAIT_READING });
    game.handleInput(player2, { action: "standoff_calibrate_done", ...SHOT_ABOUT_FACE_UPRIGHT });
    await Promise.resolve();

    expect(player1.send).toHaveBeenCalledWith(
      "standoff_calibration_saved",
      expect.objectContaining({ readyCount: 1, totalCount: 2 }),
    );
    expect(player2.send).toHaveBeenCalledWith(
      "standoff_calibration_saved",
      expect.objectContaining({ readyCount: 2, totalCount: 2 }),
    );

    await vi.advanceTimersByTimeAsync(3_000);
    // The paces are over but the draw waits out the seeded "Steady…" hold.
    expect(game.currentMatch.stage).toBe("steady");
    expect(room.broadcast).toHaveBeenCalledWith("standoff_steady", expect.objectContaining({ matchId: "heat-7" }));
    expect(room.broadcast.mock.calls.map(([type]: [string]) => type)).not.toContain("standoff_draw");
    game.handleInput(player1, { action: "standoff_shoot", ...SHOT_ABOUT_FACE_TILTED });
    expect(player1.send).toHaveBeenLastCalledWith("standoff_invalid_shot", expect.objectContaining({ reason: "too_early" }));

    await vi.advanceTimersByTimeAsync(STEADY_MAX_MS);
    expect(game.currentMatch.stage).toBe("live");

    game.handleInput(player1, { action: "standoff_shoot", ...SHOT_ABOUT_FACE_TILTED });

    const outcome = await duelPromise;

    expect(outcome).toEqual(
      expect.objectContaining({
        winnerId: "p1",
        loserId: "p2",
        shooterId: "p1",
        reason: "shot",
        isPractice: false,
      }),
    );

    expect(room.state.roundDurationSecs).toBe(12);
    expect(room.broadcast.mock.calls.map(([type]: [string]) => type)).toEqual(
      expect.arrayContaining([
        "standoff_match_preview",
        "standoff_calibrate_start",
        "standoff_ready",
        "standoff_paces_countdown",
        "standoff_steady",
        "standoff_draw",
        "standoff_match_result",
      ]),
    );
  });

  it("ignores stale live timeout timers after a duel resolves early", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));

    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;

    game.currentMatch = createMatch({ matchId: "m1", stage: "live", drawAt: Date.now() });
    const firstWait = game._waitForLiveResolution(12_000);

    await vi.advanceTimersByTimeAsync(1_000);
    game._resolveCurrentMatch({
      winnerId: "p1",
      loserId: "p2",
      shooterId: "p1",
      reactionMs: 1_000,
      reason: "shot",
    });
    await firstWait;

    game.currentMatch = createMatch({
      matchId: "m2",
      stage: "live",
      drawAt: Date.now(),
      ended: false,
      winnerId: "",
      loserId: "",
      shooterId: "",
      reactionMs: 0,
      resolutionReason: "",
      timeoutSeed: 456,
    });

    const secondWait = game._waitForLiveResolution(12_000);

    await vi.advanceTimersByTimeAsync(11_000);
    expect(game.currentMatch.ended).toBe(false);

    await vi.advanceTimersByTimeAsync(1_000);
    await secondWait;

    expect(game.currentMatch.ended).toBe(true);
    expect(game.currentMatch.resolutionReason).toBe("timeout");
  });

  it("teardown clears pending calibration/live waits without hanging", async () => {
    vi.useFakeTimers();

    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;

    game.currentMatch = createMatch({ matchId: "m-cal", stage: "calibrating" });
    const calibrationWait = game._waitForCalibration(20_000);

    await vi.advanceTimersByTimeAsync(250);
    game.teardown();
    await calibrationWait;

    expect(game.currentMatch).toBeNull();
    expect(game.calibrationResolve).toBeNull();

    game.currentMatch = createMatch({ matchId: "m-live", stage: "live", drawAt: Date.now() });
    const liveWait = game._waitForLiveResolution(12_000);

    await vi.advanceTimersByTimeAsync(250);
    game.teardown();
    await liveWait;

    expect(game.currentMatch).toBeNull();
    expect(game.matchResolve).toBeNull();
  });
});

describe("WesternStandoffGame audit fixes", () => {
  it("declares 2–16 players and keeps cumulative scores on load (GX-06/GX-07)", async () => {
    expect((WesternStandoffGame as any).minPlayers).toBe(2);
    expect((WesternStandoffGame as any).maxPlayers).toBe(16);
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.state.roomCode = "WILD";
    room.state.players.get("p1").score = 4;
    const game = new WesternStandoffGame(room) as any;
    await game.onLoad();
    expect(room.state.players.get("p1").score).toBe(4);
  });

  it("seeds the bracket from the room, not the clock (G44-4)", async () => {
    const draw = async () => {
      const room = createRoomStub(["p1", "p2", "p3", "p4"]);
      room.state.roomCode = "WILD";
      const game = new WesternStandoffGame(room) as any;
      await game.onLoad();
      return room.state.bracket.rounds[0].heats.map((h: any) => [...h.playerIds].join("v")).join("|");
    };
    const first = await draw();
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    expect(await draw()).toBe(first);
  });

  it("lets a no-motion duelist fire after the handicap instead of auto-losing (G44-1)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:10.000Z"));
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const p1 = getClient(room, "p1");

    game.currentMatch = createMatch({ stage: "calibrating", calibrations: new Map(), readyPlayerIds: new Set() });
    game.handleInput(p1, { action: "standoff_calibrate_done", noMotion: true });
    expect(p1.send).toHaveBeenCalledWith(
      "standoff_calibration_saved",
      expect.objectContaining({ noMotion: true, handicapMs: NO_MOTION_HANDICAP_MS }),
    );

    game.currentMatch.stage = "live";
    game.currentMatch.drawAt = Date.now();

    // The old fallback shot ({0,0,0}) — too soon: handicap, not "not_turned".
    vi.advanceTimersByTime(NO_MOTION_HANDICAP_MS - 500);
    game.handleInput(p1, { action: "standoff_shoot", alpha: 0, beta: 0, gamma: 0, noMotion: true });
    expect(p1.send).toHaveBeenLastCalledWith("standoff_invalid_shot", expect.objectContaining({ reason: "handicap" }));
    expect(game.currentMatch.ended).toBe(false);

    vi.advanceTimersByTime(500);
    game.handleInput(p1, { action: "standoff_shoot", alpha: 0, beta: 0, gamma: 0, noMotion: true });
    expect(game.currentMatch.ended).toBe(true);
    expect(game.currentMatch.winnerId).toBe("p1");
    expect(game.currentMatch.reactionMs).toBe(NO_MOTION_HANDICAP_MS);
  });

  it("still pose-checks a duelist who calibrated with motion data", () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const p1 = getClient(room, "p1");
    game.currentMatch = createMatch({ drawAt: Date.now() - 5_000 });
    game.handleInput(p1, { action: "standoff_shoot", alpha: 0, beta: 0, gamma: 0, noMotion: true });
    expect(p1.send).toHaveBeenLastCalledWith("standoff_invalid_shot", expect.objectContaining({ reason: "not_turned" }));
  });

  it("rejects non-number orientation fields instead of coercing them", () => {
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const p1 = getClient(room, "p1");
    game.currentMatch = createMatch({ stage: "calibrating", calibrations: new Map(), readyPlayerIds: new Set() });
    game.handleInput(p1, { action: "standoff_calibrate_done", alpha: null, beta: "5", gamma: true });
    expect(p1.send).toHaveBeenLastCalledWith("standoff_invalid_shot", expect.objectContaining({ reason: "invalid_orientation" }));
    expect(() => game.handleInput(p1, { action: 42 })).not.toThrow();
  });

  it("forfeits a duelist gone longer than the duel grace, not the 30 s reconnect grace (G44-3)", () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    game.currentMatch = createMatch({ drawAt: Date.now() });
    const p2 = room.state.players.get("p2");
    p2.isConnected = false;
    p2.disconnectedAt = Date.now();

    game._monitorCurrentMatch();
    expect(game.currentMatch.ended).toBe(false); // still inside the duel grace

    vi.advanceTimersByTime(DUEL_DISCONNECT_GRACE_MS + 1);
    game._monitorCurrentMatch();
    expect(game.currentMatch.ended).toBe(true);
    expect(game.currentMatch.winnerId).toBe("p1");
    expect(game.currentMatch.resolutionReason).toBe("disconnect");
  });

  it("awards a live timeout to the connected duelist over one who just dropped (G44-3)", () => {
    vi.useFakeTimers();
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    for (const seed of [1, 2, 3, 4, 5, 6]) {
      game.currentMatch = createMatch({ timeoutSeed: seed });
      const p1 = room.state.players.get("p1");
      p1.isConnected = false;
      p1.disconnectedAt = Date.now();
      game._resolveLiveTimeout(game.currentMatch);
      expect(game.currentMatch.winnerId).toBe("p2");
    }
  });

  it("scores byes and wins live so the champion beats the runner-up; champion found in any heat (G44-2/G44-4)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2", "p3"]);
    room.state.roomCode = "WILD";
    const game = new WesternStandoffGame(room) as any;
    await game.onLoad();
    game.hasPracticeRound = () => false;

    const scoresDuringBracket: number[] = [];
    game._runDuel = async (options: any) => {
      scoresDuringBracket.push([...room.state.players.values()].reduce((sum: number, p: any) => sum + p.score, 0));
      // Lower-sorted id always wins, to keep the outcome deterministic.
      const [winnerId, loserId] = [options.player1Id, options.player2Id].sort();
      return { winnerId, loserId, shooterId: winnerId, reactionMs: 300, reason: "shot", isPractice: false };
    };

    const run = game.runRounds();
    await vi.runAllTimersAsync();
    await run;

    const scores = Object.fromEntries([...room.state.players.values()].map((p: any) => [p.id, p.score]));
    const complete = room.broadcast.mock.calls.find(([type]: [string]) => type === "standoff_tournament_complete")?.[1];
    expect(complete.championId).toBe("p1");

    // Expected: 100 per duel win, 50 per bye, +200 champion, +100 runner-up.
    const expected: Record<string, number> = { p1: 0, p2: 0, p3: 0 };
    for (const round of room.state.bracket.rounds) {
      for (const heat of round.heats) {
        for (const id of heat.advancingIds) expected[id] += heat.playerIds.length === 1 ? BYE_POINTS : MATCH_WIN_POINTS;
      }
    }
    expected.p1 += CHAMPION_BONUS;
    expected[complete.runnerUpId] += RUNNER_UP_BONUS;
    expect(scores).toEqual(expected);
    expect(complete).toEqual(expect.objectContaining({ championBonus: CHAMPION_BONUS, runnerUpBonus: RUNNER_UP_BONUS }));
    expect(scores.p1).toBeGreaterThan(scores[complete.runnerUpId]);
    expect(scoresDuringBracket[scoresDuringBracket.length - 1]).toBeGreaterThan(0); // standings update mid-tournament
  });

  it("names the champion from whichever final-round heat has the sole advancer (G44-2)", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4"]);
    room.state.bracket = buildBracket(["p1", "p2", "p3", "p4"], 3);
    const [heatA, heatB] = room.state.bracket.rounds[0].heats;
    heatA.status = "complete"; // both players dropped: no advancer
    heatB.status = "complete";
    heatB.advancingIds.push(heatB.playerIds[1]);
    const game = new WesternStandoffGame(room) as any;
    expect(game._findChampion()).toEqual({ championId: heatB.playerIds[1], runnerUpId: heatB.playerIds[0] });
  });

  it("syncs a TV with the live duel and remaining time, and a duelist with its calibration (GX-02/G44-4)", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-22T00:00:00.000Z"));
    const room = createRoomStub(["p1", "p2", "p3"], ["tv"]);
    const game = new WesternStandoffGame(room) as any;
    game.bracketInitPayload = { totalPlayers: 3, totalRounds: 2 };
    game.currentMatch = createMatch({ drawAt: Date.now() - 9_000, stageEndsAt: Date.now() + 3_000 });

    const tv = getClient(room, "tv");
    game.requestRoundStateSync(tv);
    expect(tv.send.mock.calls.map(([type]: [string]) => type)).toEqual([
      "standoff_bracket_init",
      "standoff_match_preview",
      "standoff_draw",
    ]);
    expect(tv.send.mock.calls[2][1]).toEqual(expect.objectContaining({ timeoutMs: 3_000 }));

    const spectator = getClient(room, "p3");
    game.requestRoundStateSync(spectator);
    expect(spectator.send.mock.calls.map(([type]: [string]) => type)).toContain("standoff_draw");
    expect(spectator.send.mock.calls.map(([type]: [string]) => type)).not.toContain("standoff_calibration_saved");

    const duelist = getClient(room, "p2");
    game.requestRoundStateSync(duelist);
    const saved = duelist.send.mock.calls.find(([type]: [string]) => type === "standoff_calibration_saved")?.[1];
    expect(saved).toEqual(expect.objectContaining({ baseline: { alpha: 180, beta: 60, gamma: 0 }, noMotion: false }));
  });

  it("replays the last duel result to a TV that joins between duels (GX-02)", () => {
    const room = createRoomStub(["p1", "p2"], ["tv"]);
    const game = new WesternStandoffGame(room) as any;
    game.currentMatch = createMatch();
    game._resolveCurrentMatch({ winnerId: "p1", loserId: "p2", shooterId: "p1", reactionMs: 400, reason: "shot" });
    game.currentMatch = null;

    const tv = getClient(room, "tv");
    game.requestRoundStateSync(tv);
    expect(tv.send).toHaveBeenCalledWith("standoff_match_result", expect.objectContaining({ winnerId: "p1" }));
  });
});

describe("WesternStandoffGame fix-and-polish pass", () => {
  function stubDuels(game: any) {
    game.hasPracticeRound = () => false;
    game._runDuel = async (options: any) => {
      const [winnerId, loserId] = [options.player1Id, options.player2Id].sort();
      return { winnerId, loserId, shooterId: winnerId, reactionMs: 300, reason: "shot", isPractice: false };
    };
  }

  it("keeps the champion screen up before the scoreboard (it used to vanish in the same tick)", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    room.state.roomCode = "WILD";
    const game = new WesternStandoffGame(room) as any;
    await game.onLoad();
    stubDuels(game);

    const completed = () => room.broadcast.mock.calls.some(([type]: [string]) => type === "standoff_tournament_complete");
    const run = game.runRounds();
    for (let i = 0; i < 400 && !completed(); i++) await vi.advanceTimersByTimeAsync(100);
    expect(completed()).toBe(true);
    expect(room.state.phase).toBe("in_round");

    await vi.advanceTimersByTimeAsync(CHAMPION_REVEAL_MS - 200);
    expect(room.state.phase).toBe("in_round");
    await vi.advanceTimersByTimeAsync(300);
    expect(room.state.phase).toBe("scoreboard");

    await vi.runAllTimersAsync();
    await run;
  });

  it("holds the 'Round Skipped' notice before the scoreboard", async () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"]);
    room.state.roomCode = "WILD";
    const p2 = room.state.players.get("p2");
    p2.isConnected = false;
    p2.disconnectedAt = 0;
    const game = new WesternStandoffGame(room) as any;

    const skipped = () => room.broadcast.mock.calls.some(([type]: [string]) => type === "round_skipped");
    const run = game.runRounds();
    for (let i = 0; i < 100 && !skipped(); i++) await vi.advanceTimersByTimeAsync(100);
    expect(skipped()).toBe(true);
    expect(room.state.phase).toBe("in_round");
    await vi.advanceTimersByTimeAsync(4_100);
    expect(room.state.phase).toBe("scoreboard");
    await vi.runAllTimersAsync();
    await run;
  });

  it("moves a repeat bye to an advancer who has not had one", () => {
    const room = createRoomStub(["p1", "p2", "p3", "p4", "p5"]);
    const bracket = new BracketState();
    const heat = (id: string, players: string[], advancing: string[], status: "complete" | "pending") => {
      const h = new Heat();
      h.id = id;
      for (const p of players) h.playerIds.push(p);
      for (const p of advancing) h.advancingIds.push(p);
      h.status = status;
      return h;
    };
    const round0 = new BracketRound();
    round0.heats.push(heat("r1-h0", ["p1", "p2"], ["p1"], "complete"));
    round0.heats.push(heat("r1-h1", ["p3", "p4"], ["p3"], "complete"));
    round0.heats.push(heat("r1-h2", ["p5"], ["p5"], "complete"));
    const round1 = new BracketRound();
    round1.heats.push(heat("r2-h0", ["p1", "p3"], [], "pending"));
    round1.heats.push(heat("r2-h1", ["p5"], ["p5"], "complete"));
    bracket.rounds.push(round0, round1);
    bracket.currentRound = 1;
    room.state.bracket = bracket;

    const game = new WesternStandoffGame(room) as any;
    game._rebalanceByes(bracket);

    expect([...round1.heats[0]!.playerIds]).toEqual(["p5", "p3"]);
    expect([...round1.heats[1]!.playerIds]).toEqual(["p1"]);
    expect([...round1.heats[1]!.advancingIds]).toEqual(["p1"]);
  });

  it("never hands the same duelist two byes in a 5-player bracket", async () => {
    vi.useFakeTimers();
    for (const code of ["WILD", "DUST", "MESA", "GULCH", "RANCH", "SPUR", "COLT", "MULE"]) {
      const room = createRoomStub(["p1", "p2", "p3", "p4", "p5"]);
      room.state.roomCode = code;
      const game = new WesternStandoffGame(room) as any;
      await game.onLoad();
      stubDuels(game);
      const run = game.runRounds();
      await vi.runAllTimersAsync();
      await run;

      const byes = new Map<string, number>();
      for (const round of room.state.bracket.rounds) {
        for (const h of round.heats) {
          if (h.playerIds.length === 1) byes.set(h.playerIds[0], (byes.get(h.playerIds[0]) ?? 0) + 1);
        }
      }
      expect(Math.max(...byes.values()), code).toBeLessThanOrEqual(1);
      const complete = room.broadcast.mock.calls.find(([type]: [string]) => type === "standoff_tournament_complete")?.[1];
      expect(complete.championId).toBe("p1");
    }
  });

  it("tells everyone which duelists have locked in", () => {
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    game.currentMatch = createMatch({ stage: "calibrating", calibrations: new Map(), readyPlayerIds: new Set() });
    game.handleInput(getClient(room, "p2"), { action: "standoff_calibrate_done", ...CAL_ROLLED });
    expect(room.broadcast).toHaveBeenLastCalledWith(
      "standoff_ready",
      expect.objectContaining({ readyCount: 1, readyPlayerId: "p2", readyPlayerIds: ["p2"] }),
    );
  });

  it("rejects a calibration with the phone lying face down", () => {
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    const p1 = getClient(room, "p1");
    game.currentMatch = createMatch({ stage: "calibrating", calibrations: new Map(), readyPlayerIds: new Set() });
    game.handleInput(p1, { action: "standoff_calibrate_done", ...PHONE_FACE_DOWN });
    expect(p1.send).toHaveBeenLastCalledWith("standoff_invalid_shot", expect.objectContaining({ reason: "bad_calibration" }));
    expect(game.currentMatch.calibrations.size).toBe(0);
  });

  it("resyncs a phone during the 'Steady…' hold without leaking the draw", () => {
    vi.useFakeTimers();
    const room = createRoomStub(["p1", "p2"], ["tv"]);
    const game = new WesternStandoffGame(room) as any;
    game.currentMatch = createMatch({ stage: "steady", drawAt: 0, stageEndsAt: Date.now() + 2_000 });
    const tv = getClient(room, "tv");
    game.requestRoundStateSync(tv);
    const types = tv.send.mock.calls.map(([type]: [string]) => type);
    expect(types).toContain("standoff_steady");
    expect(types).not.toContain("standoff_draw");
  });

  it("varies the hold per duel but replays it for the same seed", () => {
    const room = createRoomStub();
    const game = new WesternStandoffGame(room) as any;
    game.bracketSeed = 1234;
    const holds = ["r1-h0", "r1-h1", "r1-h2", "r2-h0", "r3-h0", "practice-standoff"].map((id) => game._steadyHoldMs(id));
    for (const hold of holds) {
      expect(hold).toBeGreaterThanOrEqual(STEADY_MIN_MS);
      expect(hold).toBeLessThanOrEqual(STEADY_MAX_MS);
    }
    expect(new Set(holds).size).toBeGreaterThan(1);
    expect(game._steadyHoldMs("r1-h0")).toBe(holds[0]);
  });
});
