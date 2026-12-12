/**
 * server/src/roomCreationLimit.ts
 *
 * Per-address room-creation limit (LAUNCH-02).
 *
 *   ROOM_CREATE_PER_ADDRESS_LIMIT  rooms one address may create per window;
 *                                  0 or unset = no limit
 *   ROOM_CREATE_WINDOW_SECONDS     the window, default 600
 *
 * A fixed window per address that starts with its first room. Only room
 * creation counts: joins, reconnects and hand-offs between pods never reach
 * this (see matchmakeGuards.ts). With Redis (multi-pod) the count lives in
 * Redis with an expiry, so the limit is global; otherwise in memory, swept so
 * the map cannot grow without bound.
 */

// ── Configuration ──────────────────────────────────────────────────────────

export interface RoomCreateLimitConfig {
  /** Rooms per window; 0 = off. */
  limit: number;
  windowSeconds: number;
}

export const DEFAULT_ROOM_CREATE_WINDOW_SECONDS = 600;

function nonNegativeInt(raw: string | undefined, fallback: number): number {
  const text = (raw ?? "").trim();
  if (!text) return fallback;
  const n = Number(text);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function roomCreateLimitFromEnv(env: NodeJS.ProcessEnv = process.env): RoomCreateLimitConfig {
  const windowSeconds = nonNegativeInt(env.ROOM_CREATE_WINDOW_SECONDS, DEFAULT_ROOM_CREATE_WINDOW_SECONDS);
  return {
    limit: nonNegativeInt(env.ROOM_CREATE_PER_ADDRESS_LIMIT, 0),
    windowSeconds: windowSeconds > 0 ? windowSeconds : DEFAULT_ROOM_CREATE_WINDOW_SECONDS,
  };
}

// ── Stores ─────────────────────────────────────────────────────────────────

/** Where the counts live. */
export interface CreationCountStore {
  /** Count one room for `key`; resolves to the count in the current window. */
  hit(key: string, windowSeconds: number): Promise<number>;
  /** Take one back (the room was not created after all). */
  undo(key: string): Promise<void>;
}

/** Most addresses held in memory before old windows are dropped early. */
const MEMORY_STORE_MAX_KEYS = 50_000;

/** Single-process counts with a periodic sweep of finished windows. */
export class MemoryCreationCountStore implements CreationCountStore {
  private readonly windows = new Map<string, { count: number; endsAt: number }>();
  private sweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxKeys = MEMORY_STORE_MAX_KEYS,
  ) {}

  async hit(key: string, windowSeconds: number): Promise<number> {
    const now = this.now();
    let entry = this.windows.get(key);
    if (!entry || entry.endsAt <= now) {
      if (entry) this.windows.delete(key);
      if (this.windows.size >= this.maxKeys) this.sweep();
      entry = { count: 0, endsAt: now + windowSeconds * 1000 };
      this.windows.set(key, entry);
    }
    entry.count += 1;
    return entry.count;
  }

  async undo(key: string): Promise<void> {
    const entry = this.windows.get(key);
    if (entry && entry.count > 0) entry.count -= 1;
  }

  /**
   * Drop finished windows. If a flood of distinct addresses still leaves the
   * map over its cap, the oldest entries go too (they only lose their count).
   */
  sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.windows) {
      if (entry.endsAt <= now) this.windows.delete(key);
    }
    for (const key of this.windows.keys()) {
      if (this.windows.size < this.maxKeys) break;
      this.windows.delete(key);
    }
  }

  /** Sweep every `intervalMs` (unref'd: never keeps the process alive). */
  startSweeping(intervalMs: number): void {
    this.stopSweeping();
    this.sweepTimer = setInterval(() => this.sweep(), intervalMs);
    this.sweepTimer.unref?.();
  }

  stopSweeping(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  get size(): number {
    return this.windows.size;
  }
}

/** The two atomic operations the Redis store needs (GammaRedisPresence has them). */
export interface AtomicCounter {
  incrWithExpiry(key: string, seconds: number): Promise<number>;
  decrIfPresent(key: string): Promise<void>;
}

export function isAtomicCounter(value: unknown): value is AtomicCounter {
  const v = value as Partial<AtomicCounter> | null;
  return typeof v?.incrWithExpiry === "function" && typeof v?.decrIfPresent === "function";
}

/** Counts shared by every pod, in Redis keys that expire with their window. */
export class RedisCreationCountStore implements CreationCountStore {
  constructor(
    private readonly redis: AtomicCounter,
    private readonly prefix = "gamma:roomcreate:",
  ) {}

  hit(key: string, windowSeconds: number): Promise<number> {
    return this.redis.incrWithExpiry(this.prefix + key, windowSeconds);
  }

  undo(key: string): Promise<void> {
    return this.redis.decrIfPresent(this.prefix + key);
  }
}

// ── Limiter ────────────────────────────────────────────────────────────────

export interface CreationTicket {
  allowed: boolean;
  /** Give the room back (creation failed). Safe to call more than once. */
  release(): Promise<void>;
}

const NOOP_TICKET: CreationTicket = { allowed: true, release: async () => {} };

export class RoomCreationLimiter {
  constructor(
    readonly config: RoomCreateLimitConfig,
    private readonly store: CreationCountStore,
    private readonly warn: (message: string, err?: unknown) => void = (m, e) => console.warn(m, e ?? ""),
  ) {}

  get enabled(): boolean {
    return this.config.limit > 0;
  }

  /**
   * Count a room for `key` (see addressLimitKey). Counting first and giving
   * back on failure keeps a burst of parallel requests from all slipping
   * under the limit. If the store fails, creation is allowed: an outage of
   * the counter must not stop every party.
   */
  async tryCreate(key: string): Promise<CreationTicket> {
    if (!this.enabled) return NOOP_TICKET;
    let count: number;
    try {
      count = await this.store.hit(key, this.config.windowSeconds);
    } catch (err) {
      this.warn("[gamma] room-creation limit unavailable — allowing", err);
      return NOOP_TICKET;
    }
    if (count > this.config.limit) return { allowed: false, release: async () => {} };
    let released = false;
    return {
      allowed: true,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await this.store.undo(key);
        } catch (err) {
          this.warn("[gamma] could not give back a room-creation count", err);
        }
      },
    };
  }
}
