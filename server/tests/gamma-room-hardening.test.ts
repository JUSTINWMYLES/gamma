/**
 * server/tests/gamma-room-hardening.test.ts
 *
 * Regression coverage for the 2026-12-06 audit server-core fixes:
 *   SRV-01  malformed payloads never throw out of a handler
 *   SRV-03  the room always regains a host
 *   SRV-05  slots can only be reclaimed by their owner (reclaim key)
 *   SRV-12  reclaiming really cancels the old Colyseus reconnection
 *   SRV-14  the owner can take over a half-open (still "connected") slot
 *   SRV-17  selecting a game applies its defaults; config does not leak
 *   SRV-19  a throwing game constructor doesn't wedge Start
 *   SRV-23  kicked players stay out
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { ServerError } from "@colyseus/core";
import { BracketRound, Heat } from "../src/schema/BracketState";

// The real loader `require`s plugin .ts files, which vitest can't do; tests
// control the game class it returns.
const loadGameMock = vi.hoisted(() => vi.fn());
vi.mock("../src/games/gameLoader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/games/gameLoader")>();
  return { ...actual, loadGame: loadGameMock };
});

class FakeGame {
  static requiresTV = false;
  static supportsBracket = false;
  static bracketCapable = false;
  static defaultRoundCount = 3;
  static minRounds = 2;
  static maxRounds = 5;
  static hasInstructionsPhase = false;
  static instructionsDelivery = "broadcast";
  static minPlayers = 0;
  static maxPlayers = 0;
}

beforeEach(() => {
  loadGameMock.mockReset();
  loadGameMock.mockResolvedValue(FakeGame);
});
import { createBareGammaRoom } from "./helpers/gammaRoomHarness";
import { PlayerState } from "../src/schema/PlayerState";
import { RoomState } from "../src/schema/RoomState";
import { GameConfig } from "../src/schema/GameConfig";
import { CLOSE_CODE_KICKED, CLOSE_CODE_SESSION_REPLACED } from "../src/rooms/GammaRoom";

const KEY_A = "aaaaaaaaaaaaaaaaaaaaaaaa";
const KEY_B = "bbbbbbbbbbbbbbbbbbbbbbbb";

function fakeClient(sessionId: string) {
  return { sessionId, send: vi.fn(), leave: vi.fn() };
}

function createRoom() {
  const room = createBareGammaRoom();
  const handlers = new Map<string, (client: any, data: unknown) => unknown>();
  const state = new RoomState();
  state.gameConfig = new GameConfig();
  state.roomCode = "TEST";
  room.state = state;
  room.clients = [] as ReturnType<typeof fakeClient>[];
  room.broadcast = vi.fn();
  room.clock = { setTimeout: vi.fn(), setInterval: vi.fn() };
  room.onMessage = (type: string, cb: (client: any, data: unknown) => unknown) => {
    handlers.set(type, cb);
  };
  room._registerMessages();

  const join = (sessionId: string, name: string, reclaimKey?: string) => {
    const client = fakeClient(sessionId);
    const options = { role: "player", name, reclaimKey };
    room.onAuth(client, options, { headers: {} });
    room.onJoin(client, options);
    room.clients.push(client);
    return client;
  };
  const drop = (sessionId: string) => {
    const p = room.state.players.get(sessionId)!;
    p.isConnected = false;
    p.disconnectedAt = Date.now();
    room.clients = room.clients.filter((c: { sessionId: string }) => c.sessionId !== sessionId);
  };
  return { room, handlers, join, drop };
}

describe("SRV-01: malformed payloads", () => {
  const junk: unknown[] = [undefined, null, 0, 42, "str", true, [], [1, 2], new Uint8Array([1]), { x: { y: 1 } }];

  it("no handler throws for any junk payload, in any phase", async () => {
    for (const phase of ["lobby", "in_round", "game_over"]) {
      const { room, handlers, join } = createRoom();
      const host = join("host", "Host", KEY_A);
      join("p2", "Pat", KEY_B);
      room.state.phase = phase;
      room.game = { handleInput: vi.fn(), sendRoundStateSync: vi.fn(), teardown: vi.fn() };
      for (const [type, handler] of handlers) {
        for (const payload of junk) {
          // Reset the per-client budget so rate limiting doesn't mask a throw.
          room.controlRateMap.clear();
          room.messageRateMap.clear();
          let result: unknown;
          expect(() => {
            result = handler(host, payload);
          }, `${type}(${JSON.stringify(payload)}) in ${phase}`).not.toThrow();
          await result;
        }
      }
    }
  });

  it("game_input only forwards plain-object payloads to the game", () => {
    const { room, handlers, join } = createRoom();
    const p = join("p1", "Ana", KEY_A);
    room.state.phase = "in_round";
    const handleInput = vi.fn();
    room.game = { handleInput };
    const gameInput = handlers.get("game_input")!;
    for (const payload of [null, 3, "x", [1]]) gameInput(p, payload);
    expect(handleInput).not.toHaveBeenCalled();
    gameInput(p, { action: "tap" });
    expect(handleInput).toHaveBeenCalledTimes(1);
  });

  it("onUncaughtException logs instead of rethrowing", () => {
    const { room } = createRoom();
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => room.onUncaughtException(new Error("boom"), "onMessage")).not.toThrow();
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });

  it("onAuth tolerates non-object join options", () => {
    const { room } = createRoom();
    expect(room.onAuth(fakeClient("x"), null, { headers: {} })).toBe(true);
    expect(() => room.onAuth(fakeClient("y"), { role: 7 }, { headers: {} })).toThrow(ServerError);
  });
});

describe("SRV-05 / SRV-12 / SRV-14: slot reclaim", () => {
  it("rejects a different device using a disconnected player's name", () => {
    const { room, join, drop } = createRoom();
    join("p1", "Alex", KEY_A);
    drop("p1");
    expect(() => join("evil", "alex", KEY_B)).toThrow(/already taken/);
    expect(() => join("evil2", "Alex")).toThrow(/already taken/);
    expect(room.state.players.get("p1")?.name).toBe("Alex");
  });

  it("lets the owner reclaim the slot (keeping score and host) and cancels the old reconnection", () => {
    const { room, join, drop } = createRoom();
    join("p1", "Alex", KEY_A);
    room.state.players.get("p1")!.score = 7;
    drop("p1");
    const reject = vi.fn();
    room.pendingReconnects.set("p1", { sessionId: "p1", name: "Alex", client: fakeClient("p1"), reconnection: { reject } });

    join("p1b", "Alex", KEY_A);

    expect(reject).toHaveBeenCalledTimes(1);
    expect(room.pendingReconnects.has("p1")).toBe(false);
    expect(room.state.players.has("p1")).toBe(false);
    expect(room.state.players.get("p1b")?.score).toBe(7);
    expect(room.state.hostSessionId).toBe("p1b");
  });

  it("lets the owner take over a half-open slot and retires the stale socket", () => {
    const { room, join } = createRoom();
    const stale = join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    // p1 still looks connected (half-open socket) — the owner rejoins.
    join("p1b", "Alex", KEY_A);
    expect(stale.leave).toHaveBeenCalledWith(CLOSE_CODE_SESSION_REPLACED);
    expect(room.state.players.get("p1b")?.isConnected).toBe(true);
    expect(room.state.players.has("p1")).toBe(false);
    // …and nobody else can do that.
    expect(() => join("evil", "Blair", KEY_A)).toThrow(/already taken/);
  });

  it("legacy keyless slots keep name-only reclaim within grace", () => {
    const { room, join, drop } = createRoom();
    join("p1", "Legacy");
    drop("p1");
    join("p1b", "Legacy");
    expect(room.state.players.has("p1b")).toBe(true);
  });

  it("migrates bracket references on reclaim (SRV-18)", () => {
    const { room, join, drop } = createRoom();
    join("p1", "Alex", KEY_A);
    join("p2", "Blair", KEY_B);
    const round = new BracketRound();
    const heat = new Heat();
    heat.playerIds.push("p1", "p2");
    heat.advancingIds.push("p1");
    round.heats.push(heat);
    room.state.bracket.rounds.push(round);
    room.state.bracket.championId = "p1";
    drop("p1");
    join("p1b", "Alex", KEY_A);
    expect([...heat.playerIds]).toEqual(["p1b", "p2"]);
    expect([...heat.advancingIds]).toEqual(["p1b"]);
    expect(room.state.bracket.championId).toBe("p1b");
  });
});

describe("SRV-03: host election", () => {
  it("falls back to an eliminated player when no active player is left", () => {
    const { room, join } = createRoom();
    join("p1", "Host", KEY_A);
    join("p2", "Out", KEY_B);
    room.state.players.get("p2")!.isEliminated = true;
    room._removePlayerSlot("p1");
    expect(room.state.hostSessionId).toBe("p2");
  });

  it("re-elects a host when a player joins a hostless room", () => {
    const { room, join } = createRoom();
    join("p1", "Host", KEY_A);
    room._removePlayerSlot("p1");
    expect(room.state.hostSessionId).toBe("");
    join("p2", "Next", KEY_B);
    expect(room.state.hostSessionId).toBe("p2");
  });
});

describe("SRV-23: kick", () => {
  it("removes the player, closes with the kick code and blocks rejoin by name or key", () => {
    const { room, handlers, join } = createRoom();
    const host = join("host", "Host", KEY_A);
    const target = join("p2", "Pat", KEY_B);
    handlers.get("kick_player")!(host, { targetId: "p2" });
    expect(room.state.players.has("p2")).toBe(false);
    expect(target.leave).toHaveBeenCalledWith(CLOSE_CODE_KICKED);
    expect(() => join("p3", "pat", "cccccccccccccccccccccccc")).toThrow(/removed/);
    expect(() => join("p4", "Someone Else", KEY_B)).toThrow(/removed/);
  });

  it("only the host can kick", () => {
    const { room, handlers, join } = createRoom();
    join("host", "Host", KEY_A);
    const p2 = join("p2", "Pat", KEY_B);
    handlers.get("kick_player")!(p2, { targetId: "host" });
    expect(room.state.players.has("host")).toBe(true);
  });
});

describe("SRV-17 / GX-04 / GX-09: game selection config", () => {
  it("applies the selected game's defaults and resets leaked config", async () => {
    const { room, handlers, join } = createRoom();
    const host = join("host", "Host", KEY_A);
    room.state.gameConfig.timeLimitSecs = 20;
    room.state.gameConfig.gameMode = "team";
    room.state.resolvedGameMode = "team";
    await handlers.get("select_game")!(host, { gameId: "registry-10-grid-tap-colors" });
    expect(room.state.selectedGame).toBe("registry-10-grid-tap-colors");
    expect(room.state.gameConfig.gameMode).toBe("default");
    expect(room.state.resolvedGameMode).toBe("");
    // No default time limit on the game → the global default, not the leak.
    expect(room.state.gameConfig.timeLimitSecs).toBe(60);
    expect(room.state.gameConfig.roundCount).toBe(3);
  });

  it("keeps a rounds/time change the host makes while the game module loads", async () => {
    let finishLoad!: (cls: typeof FakeGame) => void;
    loadGameMock.mockReturnValueOnce(new Promise((resolve) => { finishLoad = resolve; }));
    const { room, handlers, join } = createRoom();
    const host = join("host", "Host", KEY_A);
    const selecting = handlers.get("select_game")!(host, { gameId: "registry-10-grid-tap-colors" });
    handlers.get("update_config")!(host, { roundCount: 1, timeLimitSecs: 30 });
    finishLoad(FakeGame);
    await selecting;
    // Clamped to the game's bounds (2–5), not reset to its default of 3.
    expect(room.state.gameConfig.roundCount).toBe(2);
    expect(room.state.gameConfig.timeLimitSecs).toBe(30);
    // A later selection with no edits during the load applies the defaults again.
    room.controlRateMap.clear();
    await handlers.get("select_game")!(host, { gameId: "registry-10-grid-tap-colors" });
    expect(room.state.gameConfig.roundCount).toBe(3);
    expect(room.state.gameConfig.timeLimitSecs).toBe(60);
  });

  it("clamps round count to the selected game's bounds", async () => {
    const { room, handlers, join } = createRoom();
    const host = join("host", "Host", KEY_A);
    await handlers.get("select_game")!(host, { gameId: "registry-10-grid-tap-colors" });
    handlers.get("update_config")!(host, { roundCount: 9 });
    expect(room.state.gameConfig.roundCount).toBe(5);
    room.controlRateMap.clear();
    handlers.get("update_config")!(host, { roundCount: 1 });
    expect(room.state.gameConfig.roundCount).toBe(2);
  });

  it("uses a per-mode round range when the game defines one (Lowball Funny Messages 1–3)", async () => {
    // Same shape as LowballMarketplaceGame.roundRangeForMode.
    class PerModeGame extends FakeGame {
      static override minRounds = 1;
      static override maxRounds = 10;
      static roundRangeForMode(mode: string) {
        return mode === "funny_messages" ? { min: 1, max: 3, default: 2 } : { min: 3, max: 10, default: 5 };
      }
    }
    loadGameMock.mockResolvedValue(PerModeGame);
    const { room, handlers, join } = createRoom();
    const host = join("host", "Host", KEY_A);
    await handlers.get("select_game")!(host, { gameId: "registry-25-lowball-marketplace" });
    expect(room.state.gameConfig.roundCount).toBe(5);
    room.controlRateMap.clear();
    handlers.get("update_config")!(host, { gameMode: "funny_messages" });
    expect(room.state.gameConfig.roundCount).toBe(2);
    room.controlRateMap.clear();
    handlers.get("update_config")!(host, { roundCount: 9 });
    expect(room.state.gameConfig.roundCount).toBe(3);
    room.controlRateMap.clear();
    handlers.get("update_config")!(host, { gameMode: "classic" });
    expect(room.state.gameConfig.roundCount).toBe(5);
    room.controlRateMap.clear();
    handlers.get("update_config")!(host, { roundCount: 1 });
    expect(room.state.gameConfig.roundCount).toBe(3);
  });

  it("drops the bracket mode when the newly selected game can't run one", async () => {
    const { room, handlers, join } = createRoom();
    const host = join("host", "Host", KEY_A);
    room.state.gameConfig.matchMode = "1v1_bracket";
    await handlers.get("select_game")!(host, { gameId: "registry-10-grid-tap-colors" });
    expect(room.state.gameConfig.matchMode).toBe("ffa");
  });

  it("restores the host's match mode after a game rewrote it", () => {
    const { room, join } = createRoom();
    join("host", "Host", KEY_A);
    room._matchModeBeforeGame = "ffa";
    room.state.gameConfig.matchMode = "1v1_bracket";
    room.state.phase = "game_over";
    room._resetToLobby();
    expect(room.state.gameConfig.matchMode).toBe("ffa");
  });
});

describe("SRV-19: start robustness", () => {
  it("a throwing game constructor releases the start guard", async () => {
    const { room, join } = createRoom();
    join("host", "Host", KEY_A);
    join("p2", "Pat", KEY_B);
    room.state.players.get("p2")!.isReady = true;
    room.state.selectedGame = "registry-10-grid-tap-colors";
    const Broken = class {
      static minPlayers = 0;
      static maxPlayers = 0;
      static minRounds = 1;
      static maxRounds = 10;
      static requiresTV = false;
      constructor() {
        throw new Error("ctor boom");
      }
    };
    loadGameMock.mockResolvedValue(Broken);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await room._startGame();
    expect(err.mock.calls.some((c) => String(c[0]).includes("failed to construct"))).toBe(true);
    expect(room._startInProgress).toBe(false);
    expect(room.game).toBeNull();
    err.mockRestore();
  });
});

describe("SRV-24: names", () => {
  it("normalises names and strips invisible characters", async () => {
    const { sanitizePlayerName, playerNamesMatch } = await import("../src/rooms/playerNameUtils");
    expect(sanitizePlayerName(123 as unknown as string)).toBe("Player");
    expect(playerNamesMatch("Bob", "B​ob")).toBe(true);
    expect(playerNamesMatch("ＢＯＢ", "bob")).toBe(true);
    const emoji = "😀".repeat(25);
    expect(Array.from(sanitizePlayerName(emoji))).toHaveLength(20);
    expect(sanitizePlayerName(emoji)).not.toMatch(/\uD83D$/);
  });
});

// Keep PlayerState import used for type-level clarity in future cases.
void PlayerState;
