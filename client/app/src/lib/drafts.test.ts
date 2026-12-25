/**
 * Tests for client/app/src/lib/drafts.ts — unsent work kept across a
 * reconnect or a page reload.
 *
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DRAFTS_STORAGE_KEY,
  DRAFT_TTL_MS,
  MAX_DRAFT_CHARS,
  MAX_TOTAL_CHARS,
  isRecord,
  isString,
  openDrafts,
  resetDraftsForTests,
  roundKey,
  textField,
  type DraftOwnerInput,
} from "./drafts";

const OWNER: DraftOwnerInput = { roomCode: "ABCD", player: "Ada", game: "medical_story", round: "1@1000" };

function open(owner: DraftOwnerInput = OWNER) {
  return openDrafts(() => owner);
}

/** A fresh page: the in-memory copy is gone, sessionStorage is not. */
function reloadPage() {
  resetDraftsForTests();
}

beforeEach(() => {
  sessionStorage.clear();
  resetDraftsForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("drafts: save and load", () => {
  it("keeps a value for a part and gives it back", () => {
    const drafts = open();
    expect(drafts.save("entry", { text: "sore toe" })).toBe(true);
    expect(drafts.load("entry", isRecord)).toEqual({ text: "sore toe" });
    expect(drafts.load("other", isRecord)).toBeNull();
  });

  it("survives a remount (a new book) and a page reload", () => {
    open().save("entry", "typed before the drop");
    expect(open().load("entry", isString)).toBe("typed before the drop");
    reloadPage();
    expect(open().load("entry", isString)).toBe("typed before the drop");
  });

  it("drops a value the guard refuses", () => {
    const drafts = open();
    drafts.save("entry", 42);
    expect(drafts.load("entry", isString)).toBeNull();
    expect(drafts.load("entry", (v): v is number => typeof v === "number")).toBeNull();
  });

  it("save(null) clears the part", () => {
    const drafts = open();
    drafts.save("entry", "x");
    expect(drafts.save("entry", null)).toBe(false);
    expect(drafts.load("entry", isString)).toBeNull();
    expect(sessionStorage.getItem(DRAFTS_STORAGE_KEY)).toBeNull();
  });

  it("does nothing until the owner is complete", () => {
    let player = "";
    const drafts = openDrafts(() => ({ ...OWNER, player }));
    expect(drafts.save("entry", "x")).toBe(false);
    expect(drafts.load("entry", isString)).toBeNull();
    player = "Ada";
    expect(drafts.save("entry", "x")).toBe(true);
    expect(drafts.load("entry", isString)).toBe("x");
  });

  it("never throws when the owner getter does", () => {
    const drafts = openDrafts(() => {
      throw new Error("state gone");
    });
    expect(drafts.save("entry", "x")).toBe(false);
    expect(drafts.load("entry", isString)).toBeNull();
    expect(() => drafts.clear()).not.toThrow();
  });
});

describe("drafts: one owner at a time", () => {
  it("another round, game, room or player does not see the drafts", () => {
    open().save("entry", "round one");
    for (const other of [
      { ...OWNER, round: "2@5000" },
      { ...OWNER, game: "wanted_ad" },
      { ...OWNER, roomCode: "WXYZ" },
      { ...OWNER, player: "Bea" },
    ]) {
      expect(open(other).load("entry", isString)).toBeNull();
    }
    // Looking is not taking over: the owner's draft is still there.
    expect(open().load("entry", isString)).toBe("round one");
  });

  it("saving as someone else drops the old owner's drafts", () => {
    open().save("entry", "round one");
    open({ ...OWNER, round: "2@5000" }).save("entry", "round two");
    expect(open().load("entry", isString)).toBeNull();
    reloadPage();
    expect(open({ ...OWNER, round: "2@5000" }).load("entry", isString)).toBe("round two");
  });

  it("clear() drops one part or all of them", () => {
    const drafts = open();
    drafts.save("a", "1");
    drafts.save("b", "2");
    drafts.clear("a");
    expect(drafts.load("a", isString)).toBeNull();
    expect(drafts.load("b", isString)).toBe("2");
    drafts.clear();
    expect(drafts.load("b", isString)).toBeNull();
  });

  it("clear() as another owner leaves the drafts alone", () => {
    open().save("entry", "mine");
    open({ ...OWNER, player: "Bea" }).clear();
    expect(open().load("entry", isString)).toBe("mine");
  });
});

describe("drafts: expiry and size caps", () => {
  it("drops drafts older than the TTL", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    open().save("entry", "old");
    vi.setSystemTime(1_000_000 + DRAFT_TTL_MS + 1);
    reloadPage();
    expect(open().load("entry", isString)).toBeNull();
    expect(sessionStorage.getItem(DRAFTS_STORAGE_KEY)).toBeNull();
  });

  it("refuses one draft over the cap and forgets the older copy", () => {
    const drafts = open();
    drafts.save("drawing", "small");
    expect(drafts.save("drawing", "x".repeat(MAX_DRAFT_CHARS + 1))).toBe(false);
    expect(drafts.load("drawing", isString)).toBeNull();
  });

  it("keeps a drawing-sized draft (a portrait serialises to at most 20 000 characters)", () => {
    const drafts = open();
    const portrait = JSON.stringify({ v: 2, b: "#6366f1", s: [["#ffffff", 8, "a".repeat(19_900)]] });
    expect(drafts.save("character", { name: "Slim", design: portrait })).toBe(true);
    expect(drafts.load("character", isRecord)?.design).toBe(portrait);
  });

  it("drops the oldest drafts when all of them together are too big", () => {
    vi.useFakeTimers();
    const drafts = open();
    const big = "y".repeat(Math.floor(MAX_DRAFT_CHARS * 0.9));
    let t = 1_000_000;
    const parts = Array.from({ length: Math.ceil(MAX_TOTAL_CHARS / big.length) + 1 }, (_, i) => `p${i}`);
    for (const part of parts) {
      vi.setSystemTime((t += 1_000));
      expect(drafts.save(part, big)).toBe(true);
    }
    expect(drafts.load(parts[0], isString)).toBeNull();
    expect(drafts.load(parts[parts.length - 1], isString)).toBe(big);
    const stored = sessionStorage.getItem(DRAFTS_STORAGE_KEY) ?? "";
    expect(stored.length).toBeLessThan(MAX_TOTAL_CHARS + 1_000);
  });

  it("ignores values that are not data", () => {
    const drafts = open();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(drafts.save("entry", cyclic)).toBe(false);
    expect(drafts.save("entry", () => 1)).toBe(false);
    expect(drafts.load("entry", isRecord)).toBeNull();
  });
});

describe("drafts: storage trouble", () => {
  it("falls back to memory when storage is full, and leaves no stale copy behind", () => {
    const drafts = open();
    drafts.save("entry", "first");
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    expect(drafts.save("entry", "second")).toBe(true);
    expect(open().load("entry", isString)).toBe("second");
    expect(sessionStorage.getItem(DRAFTS_STORAGE_KEY)).toBeNull();
  });

  it("works from memory when storage cannot be read at all", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    const drafts = open();
    expect(drafts.save("entry", "kept")).toBe(true);
    expect(open().load("entry", isString)).toBe("kept");
  });

  it("shrugs off a corrupt stored book", () => {
    sessionStorage.setItem(DRAFTS_STORAGE_KEY, "{not json");
    expect(open().load("entry", isString)).toBeNull();
    sessionStorage.setItem(DRAFTS_STORAGE_KEY, JSON.stringify({ v: 1, owner: "x", drafts: [["a", "nope", 3], null] }));
    reloadPage();
    expect(open().load("a", isString)).toBeNull();
    expect(open().save("entry", "fine")).toBe(true);
  });
});

describe("drafts: saveSoon", () => {
  it("saves after a quiet spell, with the latest value", () => {
    vi.useFakeTimers();
    const drafts = open();
    let strokes = 1;
    drafts.saveSoon("drawing", () => ({ strokes }), 400);
    strokes = 2;
    drafts.saveSoon("drawing", () => ({ strokes }), 400);
    expect(sessionStorage.getItem(DRAFTS_STORAGE_KEY)).toBeNull();
    vi.advanceTimersByTime(400);
    reloadPage();
    expect(open().load("drawing", isRecord)).toEqual({ strokes: 2 });
  });

  it("runs early on flush, close, load of the part, and when the page is hidden", () => {
    vi.useFakeTimers();
    const drafts = open();
    drafts.saveSoon("a", () => "flushed", 10_000);
    drafts.flush();
    expect(open().load("a", isString)).toBe("flushed");

    drafts.saveSoon("b", () => "loaded", 10_000);
    expect(drafts.load("b", isString)).toBe("loaded");

    drafts.saveSoon("c", () => "hidden", 10_000);
    window.dispatchEvent(new Event("pagehide"));
    reloadPage();
    expect(open().load("c", isString)).toBe("hidden");

    drafts.saveSoon("d", () => "closed", 10_000);
    drafts.close();
    expect(open().load("d", isString)).toBe("closed");
  });

  it("clear cancels a pending save, so a submitted part stays cleared", () => {
    vi.useFakeTimers();
    const drafts = open();
    drafts.saveSoon("entry", () => "late", 300);
    drafts.clear("entry");
    vi.advanceTimersByTime(1_000);
    expect(drafts.load("entry", isString)).toBeNull();
  });

  it("a throwing producer is ignored", () => {
    vi.useFakeTimers();
    const drafts = open();
    drafts.saveSoon("entry", () => {
      throw new Error("boom");
    });
    expect(() => vi.advanceTimersByTime(1_000)).not.toThrow();
    expect(drafts.load("entry", isString)).toBeNull();
  });
});

describe("drafts: helpers", () => {
  it("roundKey is per round and per in-round phase start", () => {
    expect(roundKey({ currentRound: 2, phaseStartedAt: 12345 })).toBe("2@12345");
    expect(roundKey(undefined)).toBe("");
  });

  it("textField reads a capped string or nothing", () => {
    expect(textField({ a: "hello" }, "a", 3)).toBe("hel");
    expect(textField({ a: 5 }, "a")).toBe("");
    expect(textField({}, "a")).toBe("");
  });
});
