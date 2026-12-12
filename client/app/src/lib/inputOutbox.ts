/**
 * client/app/src/lib/inputOutbox.ts
 *
 * RES-10: game input sent into a dead connection is resent after the
 * reconnect, once, and only while it still means the same thing.
 *
 * A socket can die without the page noticing for a few seconds (Wi-Fi ↔
 * cellular, a phone that slept): taps and answers sent meanwhile go nowhere.
 * Every `game_input` sent through an attached room is numbered (`_seq`) and
 * kept for a short while. After a reconnect the outbox asks the server which
 * number it applied last (`input_resume` → `input_ack`) and resends the rest,
 * in order, if it was sent in the same phase of the same round
 * (`phase` + `phaseStartedAt` + `currentRound` unchanged) and not too long
 * ago. The server drops any number it has already applied, so a resend can
 * never count twice. A server that does not answer (older build), or one that
 * has no record of this player (the room moved, or the player came back
 * after the grace as a newcomer), gets nothing resent.
 *
 * Input sent while the resume question is open is held back and sent after
 * the resent input, so numbers reach the server in order.
 *
 * The question is asked on every join, even with nothing to resend: after a
 * page reload this counter starts again at 0 while the server still holds the
 * slot's last number (same session through the reconnection token, or moved
 * with the slot on a reclaim). The answer lifts the counter past it, and the
 * input held meanwhile is renumbered, so nothing new reads as a duplicate.
 */
import type { Room } from "colyseus.js";

/** How long sent input is kept for a possible resend. */
export const OUTBOX_MAX_AGE_MS = 20_000;
/** At most this many inputs are kept (well under the server's 60/s limit). */
export const OUTBOX_MAX_ITEMS = 40;
/** Give up on an `input_ack` after this long (an older server never sends one). */
export const OUTBOX_ACK_TIMEOUT_MS = 3_000;

interface Scope {
  phase: string;
  phaseStartedAt: number;
  round: number;
}

interface Entry {
  seq: number;
  data: Record<string, unknown>;
  at: number;
  scope: Scope;
  /** The room it was sent through (the old one, for input lost in a drop). */
  via: Room;
}

type SendFn = (type: string | number, message?: unknown) => void;

export interface InputOutboxOptions {
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export interface InputOutbox {
  /**
   * Number and keep the game input sent through `room`. `identity` names the
   * player slot (room code + player name): a different identity starts over.
   * Call once per joined room, before any input is sent.
   */
  attach(room: Room, identity: string): void;
  /**
   * After any (re)join: ask the server what arrived, resend the rest, and
   * continue numbering after the server's last number.
   */
  resume(room: Room): void;
  /** Forget everything (the player left the room). */
  reset(): void;
  /** Inputs currently kept (for tests). */
  pendingCount(): number;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof ArrayBuffer) && !ArrayBuffer.isView(v);
}

function scopeOf(room: Room): Scope {
  const s = (room.state ?? {}) as { phase?: unknown; phaseStartedAt?: unknown; currentRound?: unknown };
  return {
    phase: typeof s.phase === "string" ? s.phase : "",
    phaseStartedAt: typeof s.phaseStartedAt === "number" ? s.phaseStartedAt : 0,
    round: typeof s.currentRound === "number" ? s.currentRound : 0,
  };
}

function sameScope(a: Scope, b: Scope): boolean {
  return a.phase === b.phase && a.phaseStartedAt === b.phaseStartedAt && a.round === b.round;
}

function socketOpen(room: Room): boolean {
  const conn = (room as unknown as { connection?: { isOpen?: boolean } }).connection;
  return conn?.isOpen !== false;
}

/** The unwrapped `send` of an attached room. */
const ORIGINAL_SEND = Symbol("gammaOriginalSend");

export function createInputOutbox(opts: InputOutboxOptions = {}): InputOutbox {
  const now = opts.now ?? (() => Date.now());
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

  let identity = "";
  let seq = 0;
  let entries: Entry[] = [];
  /** The room whose resume question is open, if any; its sends are held. */
  let resumingRoom: Room | null = null;
  /** Entries at or below this number predate the open resume question. */
  let resumeFloor = 0;
  let resumeTimer: unknown = null;

  const prune = () => {
    const cutoff = now() - OUTBOX_MAX_AGE_MS;
    entries = entries.filter((e) => e.at >= cutoff);
    if (entries.length > OUTBOX_MAX_ITEMS) entries = entries.slice(entries.length - OUTBOX_MAX_ITEMS);
  };

  const rawSend = (room: Room): SendFn => {
    const original = (room as unknown as Record<symbol, SendFn>)[ORIGINAL_SEND];
    return original ?? ((type, message) => room.send(type, message));
  };

  const transmit = (room: Room, entry: Entry) => {
    if (!socketOpen(room)) return;
    try {
      rawSend(room)("game_input", entry.data);
    } catch {
      /* the socket is closing; the entry stays for the next resume */
    }
  };

  /**
   * The answer came after we stopped waiting. If the server was past our
   * numbers (a reload on a slow link), what we sent since was dropped as a
   * duplicate: number on after it and resend that input once, if its round
   * phase is still on.
   */
  const lateAck = (room: Room, ackSeq: number | null) => {
    if (ackSeq === null || ackSeq <= resumeFloor) return;
    prune();
    const dropped = entries
      .filter((e) => e.via === room && e.seq > resumeFloor && e.seq <= ackSeq)
      .sort((a, b) => a.seq - b.seq);
    let next = Math.max(seq, ackSeq);
    for (const e of dropped) {
      next += 1;
      e.seq = next;
      e.data = { ...e.data, _seq: next };
    }
    seq = next;
    resumeFloor = ackSeq;
    const current = scopeOf(room);
    for (const e of dropped) if (sameScope(e.scope, current)) transmit(room, e);
  };

  const finishResume = (room: Room, ackSeq: number | null) => {
    if (resumingRoom !== room) return;
    resumingRoom = null;
    if (resumeTimer !== null) {
      clearTimer(resumeTimer);
      resumeTimer = null;
    }
    prune();
    const current = scopeOf(room);
    const fresh = (e: Entry) => e.via === room && e.seq > resumeFloor;
    // The server applied numbers this page never sent (a reload): carry on
    // after its number, renumbering what was held while we asked.
    if (ackSeq !== null && ackSeq > resumeFloor) {
      let next = ackSeq;
      for (const e of entries.filter(fresh).sort((a, b) => a.seq - b.seq)) {
        next += 1;
        e.seq = next;
        e.data = { ...e.data, _seq: next };
      }
      seq = Math.max(seq, next);
      resumeFloor = ackSeq;
    }
    const toSend = entries.filter((e) => {
      // Sent on this room while the question was open: goes out as usual.
      if (fresh(e)) return true;
      // No record of us, or no answer: nothing from before is resent.
      if (ackSeq === null) return false;
      return e.seq > ackSeq && sameScope(e.scope, current);
    });
    if (ackSeq === null) entries = entries.filter(fresh);
    for (const e of toSend.sort((a, b) => a.seq - b.seq)) transmit(room, e);
  };

  return {
    attach(room, id) {
      if (id !== identity) {
        identity = id;
        seq = 0;
        entries = [];
      }
      const target = room as unknown as Record<symbol, SendFn> & { send: SendFn };
      if (target[ORIGINAL_SEND]) return;
      const original: SendFn = target.send.bind(room);
      target[ORIGINAL_SEND] = original;
      target.send = (type, message) => {
        if (
          type !== "game_input" ||
          !isPlainObject(message) ||
          message.action === "request_round_state"
        ) {
          original(type, message);
          return;
        }
        seq += 1;
        const entry: Entry = { seq, data: { ...message, _seq: seq }, at: now(), scope: scopeOf(room), via: room };
        entries.push(entry);
        prune();
        if (resumingRoom === room) return; // goes out after the resent input
        transmit(room, entry);
      };
    },

    resume(room) {
      prune();
      if (resumingRoom && resumeTimer !== null) clearTimer(resumeTimer);
      resumingRoom = room;
      resumeFloor = seq;
      room.onMessage("input_ack", (payload: { seq?: unknown } | undefined) => {
        const raw = payload?.seq;
        const ack = typeof raw === "number" && Number.isFinite(raw) ? raw : null;
        if (resumingRoom === room) finishResume(room, ack);
        else lateAck(room, ack);
      });
      resumeTimer = setTimer(() => {
        resumeTimer = null;
        finishResume(room, null);
      }, OUTBOX_ACK_TIMEOUT_MS);
      try {
        rawSend(room)("input_resume", {});
      } catch {
        finishResume(room, null);
      }
    },

    reset() {
      identity = "";
      seq = 0;
      entries = [];
      resumingRoom = null;
      if (resumeTimer !== null) {
        clearTimer(resumeTimer);
        resumeTimer = null;
      }
    },

    pendingCount() {
      prune();
      return entries.length;
    },
  };
}

/** The app's one outbox (one player per tab). */
export const inputOutbox = createInputOutbox();
