import { describe, expect, it, vi, afterEach } from "vitest";
import { GammaRoom } from "../src/rooms/GammaRoom";
import { PlayerState } from "../src/schema/PlayerState";
import { RECONNECT_GRACE_MS } from "../src/config";
import { initGammaRoomFields } from "./helpers/gammaRoomHarness";

function createPlayer(id: string, name: string, overrides: Partial<PlayerState> = {}) {
  return Object.assign(new PlayerState(), {
    id,
    name,
    isConnected: true,
    disconnectedAt: 0,
    isEliminated: false,
    isReady: false,
    ...overrides,
  });
}

function createRoomHarness() {
  // Structural harness type instead of `GammaRoom & {...}`: GammaRoom declares
  // these members private, and intersecting a private member with a public
  // declaration reduces the whole intersection to `never`.
  const room = Object.create(GammaRoom.prototype) as {
    state: any;
    game: any;
    allowReconnection: ReturnType<typeof vi.fn>;
    pendingReconnects: Map<string, { sessionId: string; name: string }>;
    messageRateMap: Map<string, { count: number; windowStart: number }>;
    customizeLastAt: Map<string, number>;
    viewScreenSessionId: string | null;
    viewScreenSessionIds: Set<string>;
    _slotCleanupTimers: Map<string, ReturnType<typeof setTimeout>>;
    onLeave: GammaRoom["onLeave"];
    _schedulePlayerSlotCleanup: (sessionId: string) => void;
    _cleanupExpiredPlayerSlot: (sessionId: string) => void;
    _onPlayerJoin: (client: { sessionId: string }, options: { role: "player"; name: string }) => void;
  };

  room.state = {
    phase: "lobby",
    roomCode: "TEST",
    hostSessionId: "p1",
    players: new Map<string, PlayerState>(),
  };
  room.game = null;
  room.pendingReconnects = new Map();
  room.messageRateMap = new Map();
  room.customizeLastAt = new Map();
  room.viewScreenSessionId = null;
  // Instance fields normally initialised by the constructor (skipped here):
  // view-screen set (S65), tracked slot-cleanup timers (S14).
  room.viewScreenSessionIds = new Set();
  room._slotCleanupTimers = new Map();
  room.allowReconnection = vi.fn();
  initGammaRoomFields(room);

  return room;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GammaRoom reconnect/drop behavior", () => {
  it("drops an expired host slot and migrates host once", () => {
    const room = createRoomHarness();
    const droppedHost = createPlayer("p1", "Host", {
      isConnected: false,
      disconnectedAt: Date.now() - RECONNECT_GRACE_MS - 1,
    });
    const nextHost = createPlayer("p2", "Blair");
    const droppedHook = vi.fn();

    room.state.players.set("p1", droppedHost);
    room.state.players.set("p2", nextHost);
    room.game = { onPlayerDropped: droppedHook };

    room._cleanupExpiredPlayerSlot("p1");

    expect(room.state.players.has("p1")).toBe(false);
    expect(room.state.hostSessionId).toBe("p2");
    expect(droppedHook).toHaveBeenCalledWith("p1");
  });

  it("schedules cleanup based on remaining grace time", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-05T12:00:00.000Z"));

    const room = createRoomHarness();
    const player = createPlayer("p1", "Alex", {
      isConnected: false,
      disconnectedAt: Date.now() - 5_000,
    });
    const cleanupSpy = vi.spyOn(room as any, "_cleanupExpiredPlayerSlot");

    room.state.players.set("p1", player);

    room._schedulePlayerSlotCleanup("p1");

    vi.advanceTimersByTime(RECONNECT_GRACE_MS - 5_001);
    expect(cleanupSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(cleanupSpy).toHaveBeenCalledWith("p1");
  });

  it("checks again when the cleanup timer fires a little before the grace is over", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-05-05T12:00:00.000Z"));
    const room = createRoomHarness();
    room.state.players.set(
      "p1",
      createPlayer("p1", "Host", { isConnected: false, disconnectedAt: Date.now() - RECONNECT_GRACE_MS + 3 }),
    );
    room.state.players.set("p2", createPlayer("p2", "Blair"));
    room.state.hostSessionId = "p1";

    // The timer fired 3 ms early by the wall clock (a busy event loop).
    room._cleanupExpiredPlayerSlot("p1");
    expect(room.state.players.has("p1")).toBe(true);

    vi.advanceTimersByTime(3);
    expect(room.state.players.has("p1")).toBe(false);
    expect(room.state.hostSessionId).toBe("p2");
  });

  it("allows name-based reclaim after allowReconnection times out", async () => {
    const room = createRoomHarness();
    const player = createPlayer("old", "Alex");
    const scheduleSpy = vi.spyOn(room as any, "_schedulePlayerSlotCleanup").mockImplementation(() => {});

    room.state.hostSessionId = "old";
    room.state.players.set("old", player);
    room.allowReconnection.mockRejectedValue(new Error("timed out"));

    await room.onLeave({ sessionId: "old" } as any, false);

    expect(room.pendingReconnects.has("old")).toBe(false);
    expect(scheduleSpy).toHaveBeenCalledWith("old");

    room._onPlayerJoin({ sessionId: "new" } as any, { role: "player", name: "Alex" });

    expect(room.state.players.has("old")).toBe(false);
    expect(room.state.players.get("new")?.name).toBe("Alex");
    expect(room.state.hostSessionId).toBe("new");
  });

  it("rejects fresh player joins after lobby", () => {
    const room = createRoomHarness();
    room.state.phase = "in_round";

    expect(() => {
      room._onPlayerJoin({ sessionId: "new" } as any, { role: "player", name: "Fresh" });
    }).toThrow(/Game already in progress/);
  });
});
