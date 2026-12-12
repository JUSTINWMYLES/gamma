import { describe, expect, it, vi } from "vitest";
import type { Room } from "colyseus.js";
import { createInputOutbox, OUTBOX_ACK_TIMEOUT_MS, OUTBOX_MAX_AGE_MS } from "./inputOutbox";

interface FakeRoom {
  state: { phase: string; phaseStartedAt: number; currentRound: number };
  connection: { isOpen: boolean };
  sent: [string, unknown][];
  handlers: Map<string, (payload: unknown) => void>;
  send: (type: string, message?: unknown) => void;
  onMessage: (type: string, cb: (payload: unknown) => void) => void;
}

function fakeRoom(state = { phase: "in_round", phaseStartedAt: 1000, currentRound: 2 }): FakeRoom {
  const room: FakeRoom = {
    state: { ...state },
    connection: { isOpen: true },
    sent: [],
    handlers: new Map(),
    send(type, message) {
      room.sent.push([type, message]);
    },
    onMessage(type, cb) {
      room.handlers.set(type, cb);
    },
  };
  return room;
}

function setup() {
  let t = 0;
  const timers: { at: number; fn: () => void; cleared: boolean }[] = [];
  const outbox = createInputOutbox({
    now: () => t,
    setTimer: (fn, ms) => {
      const timer = { at: t + ms, fn, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (h) => {
      (h as { cleared: boolean }).cleared = true;
    },
  });
  const advance = (ms: number) => {
    t += ms;
    for (const timer of timers.splice(0)) {
      if (timer.cleared) continue;
      if (timer.at <= t) timer.fn();
      else timers.push(timer);
    }
  };
  return { outbox, advance };
}

const asRoom = (r: FakeRoom) => r as unknown as Room;
const gameInputs = (r: FakeRoom) => r.sent.filter(([type]) => type === "game_input").map(([, m]) => m);

describe("inputOutbox", () => {
  it("numbers game input and leaves other messages alone", () => {
    const { outbox } = setup();
    const room = fakeRoom();
    outbox.attach(asRoom(room), "ABCD|alex");
    room.send("game_input", { action: "vote", target: "p2" });
    room.send("player_ready", {});
    room.send("game_input", { action: "request_round_state" });
    room.send("game_input", { action: "answer" });
    expect(room.sent).toEqual([
      ["game_input", { action: "vote", target: "p2", _seq: 1 }],
      ["player_ready", {}],
      ["game_input", { action: "request_round_state" }],
      ["game_input", { action: "answer", _seq: 2 }],
    ]);
  });

  it("resends what the server never got, after a reconnect to the same round", () => {
    const { outbox } = setup();
    const old = fakeRoom();
    outbox.attach(asRoom(old), "ABCD|alex");
    old.send("game_input", { action: "a" }); // arrived
    old.connection.isOpen = false; // half-open, then gone
    old.send("game_input", { action: "b" });
    old.send("game_input", { action: "c" });
    expect(gameInputs(old)).toHaveLength(1);

    const fresh = fakeRoom();
    outbox.attach(asRoom(fresh), "ABCD|alex");
    outbox.resume(asRoom(fresh));
    expect(fresh.sent).toEqual([["input_resume", {}]]);
    fresh.handlers.get("input_ack")!({ seq: 1 });
    expect(gameInputs(fresh)).toEqual([
      { action: "b", _seq: 2 },
      { action: "c", _seq: 3 },
    ]);
  });

  it("holds new input until the resend is out, so numbers stay in order", () => {
    const { outbox } = setup();
    const old = fakeRoom();
    outbox.attach(asRoom(old), "ABCD|alex");
    old.connection.isOpen = false;
    old.send("game_input", { action: "lost" });

    const fresh = fakeRoom();
    outbox.attach(asRoom(fresh), "ABCD|alex");
    outbox.resume(asRoom(fresh));
    fresh.send("game_input", { action: "new" });
    expect(gameInputs(fresh)).toEqual([]);
    fresh.handlers.get("input_ack")!({ seq: 0 });
    expect(gameInputs(fresh)).toEqual([
      { action: "lost", _seq: 1 },
      { action: "new", _seq: 2 },
    ]);
    fresh.send("game_input", { action: "later" });
    expect(gameInputs(fresh)).toHaveLength(3);
  });

  it("does not resend input from another phase or round", () => {
    const { outbox } = setup();
    const old = fakeRoom();
    outbox.attach(asRoom(old), "ABCD|alex");
    old.connection.isOpen = false;
    old.send("game_input", { action: "vote" });

    const fresh = fakeRoom({ phase: "in_round", phaseStartedAt: 9000, currentRound: 3 });
    outbox.attach(asRoom(fresh), "ABCD|alex");
    outbox.resume(asRoom(fresh));
    fresh.handlers.get("input_ack")!({ seq: 0 });
    expect(gameInputs(fresh)).toEqual([]);
  });

  it("does not resend old input", () => {
    const { outbox, advance } = setup();
    const old = fakeRoom();
    outbox.attach(asRoom(old), "ABCD|alex");
    old.connection.isOpen = false;
    old.send("game_input", { action: "stale" });
    advance(OUTBOX_MAX_AGE_MS + 1);

    const fresh = fakeRoom();
    outbox.attach(asRoom(fresh), "ABCD|alex");
    outbox.resume(asRoom(fresh));
    fresh.handlers.get("input_ack")!({ seq: 0 });
    expect(gameInputs(fresh)).toEqual([]);
  });

  it("resends nothing when the server has no record of the player", () => {
    const { outbox } = setup();
    const old = fakeRoom();
    outbox.attach(asRoom(old), "ABCD|alex");
    old.connection.isOpen = false;
    old.send("game_input", { action: "a" });

    const fresh = fakeRoom();
    outbox.attach(asRoom(fresh), "ABCD|alex");
    outbox.resume(asRoom(fresh));
    fresh.handlers.get("input_ack")!({ seq: null });
    expect(gameInputs(fresh)).toEqual([]);
    expect(outbox.pendingCount()).toBe(0);
  });

  it("gives up on a server that never answers, but still sends new input", () => {
    const { outbox, advance } = setup();
    const old = fakeRoom();
    outbox.attach(asRoom(old), "ABCD|alex");
    old.connection.isOpen = false;
    old.send("game_input", { action: "a" });

    const fresh = fakeRoom();
    outbox.attach(asRoom(fresh), "ABCD|alex");
    outbox.resume(asRoom(fresh));
    fresh.send("game_input", { action: "b" });
    advance(OUTBOX_ACK_TIMEOUT_MS);
    expect(gameInputs(fresh)).toEqual([{ action: "b", _seq: 2 }]);
  });

  it("starts over for another room or player", () => {
    const { outbox } = setup();
    const old = fakeRoom();
    outbox.attach(asRoom(old), "ABCD|alex");
    old.connection.isOpen = false;
    old.send("game_input", { action: "a" });

    const other = fakeRoom();
    outbox.attach(asRoom(other), "WXYZ|alex");
    outbox.resume(asRoom(other));
    other.handlers.get("input_ack")!({ seq: 0 });
    expect(gameInputs(other)).toEqual([]);
    other.send("game_input", { action: "b" });
    expect(gameInputs(other)).toEqual([{ action: "b", _seq: 1 }]);
  });

  it("after a page reload, carries on after the server's number instead of starting at 1", () => {
    // A fresh outbox, as after a reload; the server's slot has applied 40.
    const { outbox } = setup();
    const room = fakeRoom();
    outbox.attach(asRoom(room), "ABCD|alex");
    outbox.resume(asRoom(room));
    expect(room.sent).toEqual([["input_resume", {}]]);
    room.send("game_input", { action: "tap" }); // held while asking
    expect(gameInputs(room)).toEqual([]);
    room.handlers.get("input_ack")!({ seq: 40 });
    expect(gameInputs(room)).toEqual([{ action: "tap", _seq: 41 }]);
    room.send("game_input", { action: "tap" });
    expect(gameInputs(room)).toEqual([
      { action: "tap", _seq: 41 },
      { action: "tap", _seq: 42 },
    ]);
  });

  it("an answer after the timeout still lifts the numbering and resends what the server dropped", () => {
    const { outbox, advance } = setup();
    const room = fakeRoom();
    outbox.attach(asRoom(room), "ABCD|alex");
    outbox.resume(asRoom(room));
    room.send("game_input", { action: "a" });
    advance(OUTBOX_ACK_TIMEOUT_MS); // no answer in time: the held input goes out as 1
    expect(gameInputs(room)).toEqual([{ action: "a", _seq: 1 }]);
    room.handlers.get("input_ack")!({ seq: 40 }); // the server was at 40: 1 was dropped
    room.send("game_input", { action: "b" });
    expect(gameInputs(room)).toEqual([
      { action: "a", _seq: 1 },
      { action: "a", _seq: 41 },
      { action: "b", _seq: 42 },
    ]);
  });

  it("asks on a first join too, and sends nothing until answered", () => {
    const { outbox } = setup();
    const room = fakeRoom({ phase: "lobby", phaseStartedAt: 0, currentRound: 0 });
    outbox.attach(asRoom(room), "ABCD|alex");
    outbox.resume(asRoom(room));
    expect(room.sent).toEqual([["input_resume", {}]]);
    room.handlers.get("input_ack")!({ seq: 0 });
    expect(gameInputs(room)).toEqual([]);
  });

  it("does not wrap a room twice", () => {
    const { outbox } = setup();
    const room = fakeRoom();
    outbox.attach(asRoom(room), "ABCD|alex");
    outbox.attach(asRoom(room), "ABCD|alex");
    room.send("game_input", { action: "a" });
    expect(gameInputs(room)).toEqual([{ action: "a", _seq: 1 }]);
  });

  it("survives a send that throws", () => {
    const { outbox } = setup();
    const room = fakeRoom();
    const send = vi.fn(() => {
      throw new Error("InvalidStateError");
    });
    room.send = send;
    outbox.attach(asRoom(room), "ABCD|alex");
    expect(() => room.send("game_input", { action: "a" })).not.toThrow();
    expect(outbox.pendingCount()).toBe(1);
  });
});
