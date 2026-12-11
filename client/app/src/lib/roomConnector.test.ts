/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applySavedPlayerDrawingToRoom,
  clearSession,
  loadSavedPlayerDrawing,
  loadSavedPlayerProfile,
  loadSession,
  loadLastRoomHint,
  saveSavedPlayerDrawing,
  saveSavedPlayerName,
  saveSession,
  sendPlayerDrawingToRoom,
  wireRoom,
  CLOSE_CODE_ROOM_MOVED,
  ROOM_MOVED_INTERRUPTED_MESSAGE,
} from "./roomConnector";
import { createEmptyIconDesign, serializeIconDesign } from "../../../shared/playerIconDesign";

function createStorageMock() {
  const values = new Map<string, string>();

  return {
    getItem(key: string) {
      return values.has(key) ? values.get(key)! : null;
    },
    setItem(key: string, value: string) {
      values.set(key, String(value));
    },
    removeItem(key: string) {
      values.delete(key);
    },
    clear() {
      values.clear();
    },
  };
}

describe("roomConnector storage", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("sessionStorage", createStorageMock());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("stores player profile in localStorage separately from the active session", async () => {
    const drawing = serializeIconDesign(createEmptyIconDesign("#22c55e"));

    saveSavedPlayerName(" Monica ");
    saveSavedPlayerDrawing(drawing);
    await saveSession({ roomCode: "ABCD", name: "Monica", role: "player" });

    expect(loadSavedPlayerProfile()).toEqual({
      name: "Monica",
      drawing,
    });
    expect(await loadSession()).toEqual({ roomCode: "ABCD", name: "Monica", role: "player" });
  });

  it("clears only the active session cache", async () => {
    const drawing = serializeIconDesign(createEmptyIconDesign("#6366f1"));

    saveSavedPlayerName("Monica");
    saveSavedPlayerDrawing(drawing);
    await saveSession({ roomCode: "WXYZ", name: "Monica", role: "player" });

    await clearSession();

    expect(await loadSession()).toBeNull();
    expect(loadSavedPlayerProfile()).toEqual({
      name: "Monica",
      drawing,
    });
  });

  it("drops invalid saved drawings instead of reusing them", () => {
    localStorage.setItem("gamma-player-drawing", "not-json");

    expect(loadSavedPlayerDrawing()).toBe("");
    expect(localStorage.getItem("gamma-player-drawing")).toBeNull();
  });
});

describe("roomConnector drawing sync", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("sessionStorage", createStorageMock());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends customize_player using a saved drawing", () => {
    const send = vi.fn();
    const room = { send } as unknown as Parameters<typeof applySavedPlayerDrawingToRoom>[0];
    const drawing = serializeIconDesign(createEmptyIconDesign("#ec4899"));

    saveSavedPlayerDrawing(drawing);

    expect(applySavedPlayerDrawingToRoom(room)).toBe(true);
    expect(send).toHaveBeenCalledWith("customize_player", {
      iconEmoji: "",
      iconText: "",
      iconBgColor: "#ec4899",
      iconDesign: drawing,
    });
  });

  it("does not send customize_player when the drawing is invalid", () => {
    const send = vi.fn();
    const room = { send } as unknown as Parameters<typeof sendPlayerDrawingToRoom>[0];

    expect(sendPlayerDrawingToRoom(room, "bad-data")).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });
});

describe("RES-08: last-room hint", () => {
  beforeEach(() => {
    vi.stubGlobal("localStorage", createStorageMock());
    vi.stubGlobal("sessionStorage", createStorageMock());
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("survives the tab's session storage and expires", async () => {
    await saveSession({ roomCode: "ABCD", name: "Monica", role: "player", reconnectionToken: "x:y" });
    sessionStorage.clear(); // the tab was closed
    expect(await loadSession()).toBeNull();
    expect(loadLastRoomHint()).toEqual({ roomCode: "ABCD", name: "Monica" });
    expect(localStorage.getItem("gamma-last-room")).not.toContain("x:y");
    expect(loadLastRoomHint(Date.now() + 4 * 60 * 60 * 1000)).toBeNull();
  });

  it("is cleared with the session and never set for a TV", async () => {
    await saveSession({ roomCode: "ABCD", name: "Monica", role: "player" });
    await clearSession();
    expect(loadLastRoomHint()).toBeNull();
    await saveSession({ roomCode: "WXYZ", name: "", role: "viewer" });
    expect(loadLastRoomHint()).toBeNull();
  });
});

describe("roomConnector room moves", () => {
  /** A Room stand-in that records the listeners wireRoom registers. */
  function fakeRoom() {
    const messages = new Map<string, (payload?: unknown) => void>();
    let leave: ((code: number) => void) | null = null;
    const room = {
      onStateChange: vi.fn(),
      onError: vi.fn(),
      onMessage: (type: string, cb: (payload?: unknown) => void) => messages.set(type, cb),
      onLeave: (cb: (code: number) => void) => { leave = cb; },
      removeAllListeners: vi.fn(),
    };
    return {
      room: room as unknown as Parameters<typeof wireRoom>[0],
      message: (type: string, payload?: unknown) => messages.get(type)?.(payload),
      close: (code: number) => leave?.(code),
    };
  }

  function wire() {
    const fake = fakeRoom();
    const onLeave = vi.fn();
    wireRoom(fake.room, { onStateChange: vi.fn(), onServerMessage: vi.fn(), onLeave });
    return { ...fake, onLeave };
  }

  it("follows the room as soon as the server says it moved", () => {
    const { message, onLeave } = wire();
    message("room_moved", { roomId: "abc" });
    expect(onLeave).toHaveBeenCalledWith("", "moved");
  });

  it("explains a move that ended a game early", () => {
    const { message, onLeave } = wire();
    message("room_moved", { roomId: "abc", interrupted: true });
    expect(onLeave).toHaveBeenCalledWith(ROOM_MOVED_INTERRUPTED_MESSAGE, "moved");
  });

  it("treats the room-moved close code as a move, not a drop", () => {
    const { close, onLeave } = wire();
    close(CLOSE_CODE_ROOM_MOVED);
    expect(onLeave).toHaveBeenCalledWith("", "moved");
    close(1006);
    expect(onLeave).toHaveBeenLastCalledWith("Lost connection to the game server.", "dropped");
  });
});
