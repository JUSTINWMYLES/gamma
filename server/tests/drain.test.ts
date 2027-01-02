import { afterEach, describe, expect, it } from "vitest";
import { matchMaker } from "@colyseus/core";
import {
  drainMaxSecondsFromEnv,
  drainRooms,
  markDraining,
  maxRoomsPerProcessFromEnv,
  pickProcess,
  publicAddressFromEnv,
  resetDrainStateForTests,
  selectProcessIdToCreateRoom,
  trackRoom,
  untrackRoom,
  type DrainableRoom,
  type HandoffOutcome,
} from "../src/drain";
import {
  handoffSnapshotKey,
  isHandoffRequest,
  newHandoffToken,
  parseRoomSnapshot,
  readHandoffToken,
  ROOM_SNAPSHOT_VERSION,
} from "../src/rooms/roomHandoff";
import { ERROR_CODE_SERVERS_BUSY } from "../src/matchmakeRefusals";

afterEach(() => resetDrainStateForTests());

describe("pickProcess", () => {
  const stats = [
    { processId: "a", roomCount: 3 },
    { processId: "b", roomCount: 1 },
    { processId: "c", roomCount: 2 },
  ];

  it("picks the least-loaded process", () => {
    expect(pickProcess(stats, new Set(), "a", { handoff: false })).toBe("b");
  });

  it("skips draining processes", () => {
    expect(pickProcess(stats, new Set(["b"]), "a", { handoff: false })).toBe("c");
  });

  it("falls back to itself for a new room when every process drains", () => {
    expect(pickProcess(stats, new Set(["a", "b", "c"]), "a", { handoff: false })).toBe("a");
  });

  it("never hands a room off to the process it is leaving", () => {
    expect(pickProcess([{ processId: "a", roomCount: 0 }, { processId: "b", roomCount: 9 }], new Set(), "a", { handoff: true })).toBe("b");
    expect(pickProcess([{ processId: "a", roomCount: 0 }], new Set(), "a", { handoff: true })).toBeUndefined();
    expect(pickProcess(stats, new Set(["b", "c"]), "a", { handoff: true })).toBeUndefined();
  });

  describe("with MAX_ROOMS_PER_PROCESS (LAUNCH-03)", () => {
    it("skips processes at or above the cap", () => {
      expect(pickProcess(stats, new Set(), "a", { handoff: false, maxRooms: 1 })).toBeUndefined();
      expect(pickProcess(stats, new Set(), "a", { handoff: false, maxRooms: 2 })).toBe("b");
      expect(pickProcess([{ processId: "a", roomCount: 4 }, { processId: "b", roomCount: 5 }], new Set(), "a", { handoff: false, maxRooms: 5 }))
        .toBe("a");
    });

    it("refuses a new room when every live process is full, even if a draining one has space", () => {
      const s = [{ processId: "a", roomCount: 0 }, { processId: "b", roomCount: 3 }];
      expect(pickProcess(s, new Set(["a"]), "a", { handoff: false, maxRooms: 3 })).toBeUndefined();
    });

    it("refuses on a single full process instead of falling back to it", () => {
      expect(pickProcess([{ processId: "a", roomCount: 3 }], new Set(), "a", { handoff: false, maxRooms: 3 })).toBeUndefined();
      expect(pickProcess([{ processId: "a", roomCount: 3 }], new Set(["a"]), "a", { handoff: false, maxRooms: 3 })).toBeUndefined();
      expect(pickProcess([{ processId: "a", roomCount: 2 }], new Set(["a"]), "a", { handoff: false, maxRooms: 3 })).toBe("a");
    });

    it("never holds back a hand-off: it prefers space, then takes the least-loaded process", () => {
      const s = [{ processId: "a", roomCount: 1 }, { processId: "b", roomCount: 7 }, { processId: "c", roomCount: 5 }];
      expect(pickProcess(s, new Set(["a"]), "a", { handoff: true, maxRooms: 6 })).toBe("c");
      expect(pickProcess(s, new Set(["a"]), "a", { handoff: true, maxRooms: 2 })).toBe("c");
      expect(pickProcess([{ processId: "a", roomCount: 1 }, { processId: "b", roomCount: 9 }], new Set(["a"]), "a", { handoff: true, maxRooms: 2 }))
        .toBe("b");
    });

    it("reads the cap, 0 meaning none", () => {
      expect(maxRoomsPerProcessFromEnv({})).toBe(0);
      expect(maxRoomsPerProcessFromEnv({ MAX_ROOMS_PER_PROCESS: "0" })).toBe(0);
      expect(maxRoomsPerProcessFromEnv({ MAX_ROOMS_PER_PROCESS: " 250 " })).toBe(250);
      expect(maxRoomsPerProcessFromEnv({ MAX_ROOMS_PER_PROCESS: "lots" })).toBe(0);
      expect(maxRoomsPerProcessFromEnv({ MAX_ROOMS_PER_PROCESS: "-1" })).toBe(0);
    });
  });
});

describe("selectProcessIdToCreateRoom", () => {
  // Other processes, as Colyseus' stats list them ("roomCount,ccu").
  async function cluster(others: Record<string, number>): Promise<void> {
    await matchMaker.setup(); // in-memory presence, fresh processId
    for (const [id, rooms] of Object.entries(others)) {
      await matchMaker.presence.hset("roomcount", id, `${rooms},0`);
    }
    await matchMaker.presence.hset("roomcount", matchMaker.processId, "0,0");
  }

  it("sees another process's draining flag", async () => {
    await cluster({ "pod-draining": 0, "pod-busy": 5 });
    await matchMaker.presence.setex("gamma:draining:pod-draining", "1", 60);
    const handoff = { handoff: newHandoffToken() };
    expect(await selectProcessIdToCreateRoom("gamma_room", handoff)).toBe("pod-busy");
  });

  it("has nowhere to hand off to when every other process drains", async () => {
    await cluster({ "pod-draining": 0 });
    await matchMaker.presence.setex("gamma:draining:pod-draining", "1", 60);
    expect(await selectProcessIdToCreateRoom("gamma_room", { handoff: newHandoffToken() })).toBeUndefined();
    expect(await selectProcessIdToCreateRoom("gamma_room", {})).toBe(matchMaker.processId);
  });

  it("sends new rooms away from this process once it drains", async () => {
    await cluster({ "pod-other": 5 });
    expect(await selectProcessIdToCreateRoom("gamma_room", {})).toBe(matchMaker.processId);
    await markDraining(30);
    expect(await selectProcessIdToCreateRoom("gamma_room", {})).toBe("pod-other");
    expect(await matchMaker.presence.get(`gamma:draining:${matchMaker.processId}`)).toBe("1");
  });

  describe("with MAX_ROOMS_PER_PROCESS (LAUNCH-03)", () => {
    const previous = process.env.MAX_ROOMS_PER_PROCESS;
    afterEach(() => {
      if (previous === undefined) delete process.env.MAX_ROOMS_PER_PROCESS;
      else process.env.MAX_ROOMS_PER_PROCESS = previous;
      matchMaker.stats.local.roomCount = 0;
    });

    async function codeOf(p: Promise<unknown>): Promise<number | undefined> {
      try {
        await p;
        return undefined;
      } catch (err) {
        return (err as { code?: number }).code;
      }
    }

    it("sends a new room to a process with space, and refuses with 4015 once all are full", async () => {
      process.env.MAX_ROOMS_PER_PROCESS = "3";
      await cluster({ "pod-other": 2 });
      matchMaker.stats.local.roomCount = 3; // this process: full (its live count)
      expect(await selectProcessIdToCreateRoom("gamma_room", {})).toBe("pod-other");
      await matchMaker.presence.hset("roomcount", "pod-other", "3,0");
      expect(await codeOf(selectProcessIdToCreateRoom("gamma_room", {}))).toBe(ERROR_CODE_SERVERS_BUSY);
    });

    it("refuses on a single process at the cap", async () => {
      process.env.MAX_ROOMS_PER_PROCESS = "1";
      await cluster({});
      expect(await selectProcessIdToCreateRoom("gamma_room", {})).toBe(matchMaker.processId);
      matchMaker.stats.local.roomCount = 1;
      expect(await codeOf(selectProcessIdToCreateRoom("gamma_room", {}))).toBe(ERROR_CODE_SERVERS_BUSY);
    });

    it("still moves a draining process's rooms when the others are at the cap", async () => {
      process.env.MAX_ROOMS_PER_PROCESS = "2";
      await cluster({ "pod-full": 2 });
      await markDraining(30);
      expect(await selectProcessIdToCreateRoom("gamma_room", { handoff: newHandoffToken() })).toBe("pod-full");
      expect(await codeOf(selectProcessIdToCreateRoom("gamma_room", {}))).toBe(ERROR_CODE_SERVERS_BUSY);
    });
  });
});

describe("drain configuration", () => {
  it("reads the drain limit, defaulting to no drain", () => {
    expect(drainMaxSecondsFromEnv({})).toBe(0);
    expect(drainMaxSecondsFromEnv({ GAMMA_DRAIN_MAX_SECONDS: "540" })).toBe(540);
    expect(drainMaxSecondsFromEnv({ GAMMA_DRAIN_MAX_SECONDS: "junk" })).toBe(0);
    expect(drainMaxSecondsFromEnv({ GAMMA_DRAIN_MAX_SECONDS: "-5" })).toBe(0);
  });

  it("fills the pod ordinal into the public address", () => {
    expect(publicAddressFromEnv({})).toBeUndefined();
    expect(publicAddressFromEnv({ GAMMA_PUBLIC_ADDRESS: "gamma.example.com/ws/p/{ordinal}", POD_NAME: "prod-server-1" }))
      .toBe("gamma.example.com/ws/p/1");
    expect(publicAddressFromEnv({ GAMMA_PUBLIC_ADDRESS: "wss://gamma.example.com/ws/p/{ordinal}/", POD_NAME: "x-server-12" }))
      .toBe("gamma.example.com/ws/p/12");
    expect(publicAddressFromEnv({ GAMMA_PUBLIC_ADDRESS: "gamma.example.com/ws" })).toBe("gamma.example.com/ws");
  });

  it("refuses an ordinal template without a StatefulSet pod name", () => {
    expect(() => publicAddressFromEnv({ GAMMA_PUBLIC_ADDRESS: "h/ws/p/{ordinal}" })).toThrow(/POD_NAME/);
    expect(() => publicAddressFromEnv({ GAMMA_PUBLIC_ADDRESS: "h/ws/p/{ordinal}", POD_NAME: "server-abc12" })).toThrow(/POD_NAME/);
  });
});

/** A room that becomes movable after `safeAfter` polls (Infinity: never, unless forced). */
function fakeRoom(id: string, safeAfter: number, canMove = true): DrainableRoom & { calls: boolean[] } {
  let moved = false;
  let polls = 0;
  const calls: boolean[] = [];
  return {
    roomId: id,
    calls,
    hasMoved: () => moved,
    async tryHandoff({ force }): Promise<HandoffOutcome> {
      calls.push(force);
      if (moved) return "moved";
      polls++;
      if (!canMove) return "failed";
      if (force || polls > safeAfter) {
        moved = true;
        // A moved room closes once its clients have followed.
        setTimeout(() => untrackRoom(this), 20);
        return "moved";
      }
      return "waiting";
    },
  };
}

describe("drainRooms", () => {
  it("moves each room when it reaches a safe point, then waits for them to close", async () => {
    const lobby = fakeRoom("lobby", 0);
    const midGame = fakeRoom("mid-game", 3);
    trackRoom(lobby);
    trackRoom(midGame);

    const result = await drainRooms({ maxSeconds: 30, pollMs: 10, log: () => {} });

    expect(result).toEqual({ moved: 2, remaining: 0 });
    expect(lobby.calls).toEqual([false]);
    expect(midGame.calls.every((f) => f === false)).toBe(true);
    expect(midGame.calls.length).toBe(4);
  });

  it("forces the rooms still mid-game at the deadline", async () => {
    const stuck = fakeRoom("stuck", Infinity);
    trackRoom(stuck);

    const result = await drainRooms({ maxSeconds: 0.05, pollMs: 10, log: () => {} });

    expect(result.moved).toBe(1);
    expect(stuck.calls.at(-1)).toBe(true);
  });

  it("reports rooms with nowhere to go", async () => {
    trackRoom(fakeRoom("alone", 0, false));
    const result = await drainRooms({ maxSeconds: 0.05, pollMs: 10, closeWaitMs: 10, log: () => {} });
    expect(result).toEqual({ moved: 0, remaining: 1 });
  });

  it("stops on abort", async () => {
    trackRoom(fakeRoom("stuck", Infinity));
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 30);
    const started = Date.now();
    const result = await drainRooms({ maxSeconds: 60, pollMs: 10, signal: abort.signal, log: () => {} });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result.remaining).toBe(1);
  });
});

describe("hand-off snapshots", () => {
  const valid = {
    version: ROOM_SNAPSHOT_VERSION,
    roomCode: "ABCD",
    phase: "game_over",
    selectedGame: "registry-01-tap-speed",
    resolvedGameMode: "",
    gameConfig: { roundCount: 3, practiceRoundEnabled: true, relaxedTimers: true, timeLimitSecs: 45, matchMode: "1v1_bracket", gameMode: "default" },
    matchModeBeforeGame: "ffa",
    gameQueue: ["registry-01-tap-speed", "registry-06-hot-potato"],
    queueIndex: 0,
    locationMode: "same",
    activityLevel: "some",
    hasSecondaryDisplay: true,
    colorBlindFilter: false,
    setupStep: 3,
    players: [
      { name: "Avery", score: 12, isReady: true, isEliminated: false, teamName: "", iconEmoji: "", iconText: "", iconBgColor: "#ec4899", iconDesign: "", micPermission: "granted", motionPermission: "unknown", reclaimKey: "abcdefghijklmnop1234", isHost: true },
    ],
    parked: [
      { name: "Casey", score: 40, isEliminated: false, teamName: "", iconEmoji: "", iconText: "", iconBgColor: "#22c55e", iconDesign: "", micPermission: "unknown", motionPermission: "denied", reclaimKey: "caseycaseycasey12345", parkedAgoMs: 5000 },
    ],
    ownerKey: "caseycaseycasey12345",
    bannedNames: ["troll"],
    bannedKeys: [],
  };

  it("round-trips through JSON", () => {
    expect(parseRoomSnapshot(JSON.stringify(valid))).toEqual(valid);
  });

  it("rejects missing, corrupt and other-version snapshots", () => {
    expect(parseRoomSnapshot(null)).toBeNull();
    expect(parseRoomSnapshot("{not json")).toBeNull();
    expect(parseRoomSnapshot(JSON.stringify({ ...valid, version: 2 }))).toBeNull();
    expect(parseRoomSnapshot(JSON.stringify({ ...valid, phase: "in_round" }))).toBeNull();
    expect(parseRoomSnapshot(JSON.stringify({ ...valid, roomCode: "no!" }))).toBeNull();
  });

  it("reads a snapshot from a server without parked players, owner, or relaxedTimers", () => {
    const olderConfig: Record<string, unknown> = { ...valid.gameConfig };
    delete olderConfig.relaxedTimers;
    const older: Record<string, unknown> = { ...valid, gameConfig: olderConfig };
    delete older.parked;
    delete older.ownerKey;
    const parsed = parseRoomSnapshot(JSON.stringify(older));
    expect(parsed?.parked).toEqual([]);
    expect(parsed?.ownerKey).toBeNull();
    expect(parsed?.gameConfig.relaxedTimers).toBe(false);
    expect(parsed?.players).toHaveLength(1);
  });

  it("drops parked players without a usable device key", () => {
    const parsed = parseRoomSnapshot({
      ...valid,
      parked: [
        { ...valid.parked[0], reclaimKey: "short" },
        { ...valid.parked[0], name: "" },
        { ...valid.parked[0], name: "Drew", parkedAgoMs: -5 },
        "junk",
      ],
      ownerKey: "nope",
    });
    expect(parsed?.parked.map((p) => p.name)).toEqual(["Drew"]);
    expect(parsed?.parked[0].parkedAgoMs).toBe(0);
    expect(parsed?.ownerKey).toBeNull();
  });

  it("drops what it can't trust instead of passing it on", () => {
    const parsed = parseRoomSnapshot({
      ...valid,
      queueIndex: 99,
      gameConfig: { ...valid.gameConfig, matchMode: "chaos", roundCount: Number.NaN },
      players: [
        { ...valid.players[0], reclaimKey: "short", micPermission: "root" },
        { name: "" },
        "junk",
      ],
    });
    expect(parsed?.queueIndex).toBe(1);
    expect(parsed?.gameConfig.matchMode).toBe("ffa");
    expect(parsed?.gameConfig.roundCount).toBe(1);
    expect(parsed?.players).toHaveLength(1);
    expect(parsed?.players[0].reclaimKey).toBeNull();
    expect(parsed?.players[0].micPermission).toBe("unknown");
  });

  it("only accepts well-formed hand-off keys from create options", () => {
    const token = newHandoffToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(newHandoffToken()).not.toBe(token);
    expect(readHandoffToken({ handoff: token })).toBe(token);
    expect(readHandoffToken({ handoff: "short" })).toBeNull();
    expect(readHandoffToken({ name: "Avery" })).toBeNull();
    expect(readHandoffToken(null)).toBeNull();
    expect(isHandoffRequest({ handoff: "short" })).toBe(true);
    expect(isHandoffRequest({ role: "player" })).toBe(false);
    expect(handoffSnapshotKey(token)).toBe(`gamma:handoff:${token}`);
  });
});
