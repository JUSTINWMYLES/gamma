/**
 * client/app/src/lib/drafts.ts
 *
 * Unsent work (text being typed, a drawing, picks not yet locked in) kept
 * across a reconnect. When the connection drops and comes back, App.svelte
 * attaches the new Room and the game component remounts, so anything held
 * only in component variables is gone. A game saves its draft here as the
 * player works and puts it back when the server's round-state reply says that
 * part is still open (the server is the truth: a part it already holds clears
 * its draft). iOS can also reload a backgrounded page outright, so drafts live
 * in sessionStorage (per tab, survives a reload) with an in-memory copy that
 * carries on alone when storage is blocked or full.
 *
 * A draft belongs to one room, one player (by name: a returning player keeps
 * it, while the session id can change), one game and one round (`roundKey`),
 * plus a part the game names ("headline", "poster", …). Only one owner's
 * drafts are kept: saving as anyone else (the next round, another game or
 * room) drops the rest. Drafts expire after DRAFT_TTL_MS; each is
 * capped at MAX_DRAFT_CHARS of JSON (a Wanted Ad portrait serialises to at
 * most 20 000) and all of them at MAX_TOTAL_CHARS, oldest dropped first.
 * Nothing here throws.
 */
import type { RoomState } from "../../../shared/types";

export const DRAFTS_STORAGE_KEY = "gamma-drafts";
/** A draft untouched for this long is dropped. */
export const DRAFT_TTL_MS = 30 * 60_000;
/** One draft's JSON, at most. */
export const MAX_DRAFT_CHARS = 32_000;
/** Every draft's JSON together, at most. */
export const MAX_TOTAL_CHARS = 96_000;
const DEFAULT_SOON_MS = 300;

/** Whose drafts: every field is needed, or the book does nothing. */
export interface DraftOwner {
  roomCode: string;
  player: string;
  game: string;
  round: string;
}

export type DraftOwnerInput = { [K in keyof DraftOwner]?: string | null };

export interface Drafts {
  /** The saved value for `part` if `accept` takes it (a draft it refuses is dropped), else null. */
  load<T>(part: string, accept: (value: unknown) => value is T): T | null;
  /** Keep `value` for `part` now; `null` / `undefined` clears it. False when it was not kept (too big, no owner yet). */
  save(part: string, value: unknown): boolean;
  /**
   * Keep `produce()` for `part` after `delayMs` of quiet (for drawings, which
   * change on every pointer move). Runs early on `flush`, `close`, `load` of
   * the same part, and when the page is hidden.
   */
  saveSoon(part: string, produce: () => unknown, delayMs?: number): void;
  /** Drop `part`, or every part of this owner. Also cancels pending `saveSoon`s. */
  clear(part?: string): void;
  /** Run pending `saveSoon`s now. */
  flush(): void;
  /** Flush, then stop listening for the page being hidden (call from onDestroy). */
  close(): void;
}

/**
 * This round's key: constant while the round's `in_round` phase lasts (the
 * game component's lifetime), new for every round and every game, so a draft
 * can never come back in a later round. Take it once, when the component
 * starts.
 */
export function roundKey(state: Pick<RoomState, "currentRound" | "phaseStartedAt"> | null | undefined): string {
  if (!state) return "";
  return `${state.currentRound}@${state.phaseStartedAt}`;
}

interface Entry {
  /** Saved at (ms). */
  t: number;
  /** The value as JSON. */
  j: string;
}

interface Book {
  owner: string;
  drafts: Map<string, Entry>;
}

type StoredBook = { v: 1; owner: string; drafts: [string, number, string][] };

let book: Book | null = null;
let bookLoaded = false;

function storage(): Storage | null {
  try {
    return typeof sessionStorage === "undefined" ? null : sessionStorage;
  } catch {
    return null;
  }
}

function ownerKey(input: DraftOwnerInput | null | undefined): string | null {
  if (!input) return null;
  const fields = [input.roomCode, input.player, input.game, input.round];
  if (!fields.every((f) => typeof f === "string" && f.trim() !== "")) return null;
  return JSON.stringify(fields);
}

function readStored(): Book | null {
  try {
    const raw = storage()?.getItem(DRAFTS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredBook> | null;
    if (!parsed || parsed.v !== 1 || typeof parsed.owner !== "string" || !Array.isArray(parsed.drafts)) return null;
    const drafts = new Map<string, Entry>();
    for (const row of parsed.drafts) {
      if (!Array.isArray(row)) continue;
      const [part, t, j] = row;
      if (typeof part === "string" && typeof t === "number" && Number.isFinite(t) && typeof j === "string") {
        drafts.set(part, { t, j });
      }
    }
    return { owner: parsed.owner, drafts };
  } catch {
    return null;
  }
}

/** Mirror the book to storage. A failed write removes the stored copy, so a reload never brings back older text. */
function writeStored(): void {
  const store = storage();
  if (!store) return;
  try {
    if (!book || book.drafts.size === 0) {
      store.removeItem(DRAFTS_STORAGE_KEY);
      return;
    }
    const stored: StoredBook = {
      v: 1,
      owner: book.owner,
      drafts: [...book.drafts].map(([part, e]) => [part, e.t, e.j]),
    };
    store.setItem(DRAFTS_STORAGE_KEY, JSON.stringify(stored));
  } catch {
    try {
      store.removeItem(DRAFTS_STORAGE_KEY);
    } catch {
      /* storage unusable: the in-memory copy carries on */
    }
  }
}

/** The book as it stands, expired drafts dropped. */
function currentBook(): Book | null {
  if (!bookLoaded) {
    bookLoaded = true;
    book = readStored();
  }
  if (!book) return null;
  const now = Date.now();
  let changed = false;
  for (const [part, e] of book.drafts) {
    if (now - e.t > DRAFT_TTL_MS || e.t > now + DRAFT_TTL_MS) {
      book.drafts.delete(part);
      changed = true;
    }
  }
  if (changed) writeStored();
  return book;
}

/** The book for `owner`, starting a fresh one (and dropping another owner's) when needed. */
function bookFor(owner: string): Book {
  const current = currentBook();
  if (current && current.owner === owner) return current;
  book = { owner, drafts: new Map() };
  if (current && current.drafts.size > 0) writeStored();
  return book;
}

/** Drop the oldest drafts other than `keep` until the total fits. */
function enforceTotal(target: Book, keep: string): void {
  let total = 0;
  for (const e of target.drafts.values()) total += e.j.length;
  while (total > MAX_TOTAL_CHARS) {
    let oldest: string | null = null;
    let oldestT = Infinity;
    for (const [part, e] of target.drafts) {
      if (part !== keep && e.t < oldestT) {
        oldest = part;
        oldestT = e.t;
      }
    }
    if (oldest === null) return;
    total -= target.drafts.get(oldest)?.j.length ?? 0;
    target.drafts.delete(oldest);
  }
}

// Every open book flushes its pending saves when the page is hidden: iOS may
// reload a backgrounded page without any further warning.
const openBooks = new Set<{ flush(): void }>();
let pageHideWired = false;

function flushAll(): void {
  for (const drafts of openBooks) drafts.flush();
}

function wirePageHide(): void {
  if (pageHideWired || typeof window === "undefined" || typeof document === "undefined") return;
  pageHideWired = true;
  try {
    window.addEventListener("pagehide", flushAll);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flushAll();
    });
  } catch {
    /* no page events: pending saves still run on their timers */
  }
}

/**
 * Open the drafts of whoever `owner()` names. The getter is read on every
 * call, so it may return an incomplete owner at first (no player name yet):
 * until it is complete, loads return null and saves are skipped.
 */
export function openDrafts(owner: () => DraftOwnerInput | null | undefined): Drafts {
  const pending = new Map<string, { produce: () => unknown; timer: ReturnType<typeof setTimeout> }>();

  function key(): string | null {
    try {
      return ownerKey(owner());
    } catch {
      return null;
    }
  }

  function cancel(part?: string): void {
    for (const [p, job] of pending) {
      if (part !== undefined && p !== part) continue;
      clearTimeout(job.timer);
      pending.delete(p);
    }
  }

  function runPending(part: string): void {
    const job = pending.get(part);
    if (!job) return;
    clearTimeout(job.timer);
    pending.delete(part);
    let value: unknown;
    try {
      value = job.produce();
    } catch {
      return;
    }
    save(part, value);
  }

  function clear(part?: string): void {
    cancel(part);
    const owned = key();
    const current = owned ? currentBook() : null;
    if (!current || current.owner !== owned) return;
    if (part === undefined) current.drafts.clear();
    else if (!current.drafts.delete(part)) return;
    writeStored();
  }

  function save(part: string, value: unknown): boolean {
    cancel(part);
    if (value === null || value === undefined) {
      clear(part);
      return false;
    }
    const owned = key();
    if (!owned) return false;
    let json: string | undefined;
    try {
      json = JSON.stringify(value);
    } catch {
      json = undefined;
    }
    const target = bookFor(owned);
    if (typeof json !== "string" || json.length > MAX_DRAFT_CHARS) {
      // Too big (or not data): an older, smaller copy would only mislead.
      if (target.drafts.delete(part)) writeStored();
      return false;
    }
    target.drafts.set(part, { t: Date.now(), j: json });
    enforceTotal(target, part);
    writeStored();
    return true;
  }

  const drafts: Drafts = {
    load<T>(part: string, accept: (value: unknown) => value is T): T | null {
      runPending(part);
      const owned = key();
      const target = owned ? currentBook() : null;
      if (!target || target.owner !== owned) return null;
      const entry = target.drafts.get(part);
      if (!entry) return null;
      try {
        const value: unknown = JSON.parse(entry.j);
        if (accept(value)) return value;
      } catch {
        /* corrupt: dropped below */
      }
      target.drafts.delete(part);
      writeStored();
      return null;
    },
    save,
    saveSoon(part: string, produce: () => unknown, delayMs = DEFAULT_SOON_MS): void {
      const previous = pending.get(part);
      if (previous) clearTimeout(previous.timer);
      const timer = setTimeout(() => runPending(part), Math.max(0, delayMs));
      pending.set(part, { produce, timer });
      openBooks.add(drafts);
      wirePageHide();
    },
    clear,
    flush(): void {
      for (const part of [...pending.keys()]) runPending(part);
    },
    close(): void {
      drafts.flush();
      openBooks.delete(drafts);
    },
  };
  return drafts;
}

/** Tests only: forget the in-memory book so the next call reads storage again. */
export function resetDraftsForTests(): void {
  book = null;
  bookLoaded = false;
}

// ── Small guards for `load` ─────────────────────────────────────────────────

export function isString(value: unknown): value is string {
  return typeof value === "string";
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A string field of a loaded draft object ("" when missing or not a string), cut to `max` characters. */
export function textField(value: Record<string, unknown>, field: string, max = 2_000): string {
  const v = value[field];
  return typeof v === "string" ? v.slice(0, max) : "";
}
