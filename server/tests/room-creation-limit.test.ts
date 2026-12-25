/**
 * server/tests/room-creation-limit.test.ts
 *
 * LAUNCH-02: per-address room-creation counting — configuration, the
 * in-memory store (windows, sweep, bound), the Redis store and the limiter.
 */
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_ROOM_CREATE_WINDOW_SECONDS,
  MemoryCreationCountStore,
  RedisCreationCountStore,
  RoomCreationLimiter,
  isAtomicCounter,
  roomCreateLimitFromEnv,
  type AtomicCounter,
  type CreationCountStore,
} from "../src/roomCreationLimit";

describe("roomCreateLimitFromEnv", () => {
  it("is off with a 10-minute window by default", () => {
    expect(roomCreateLimitFromEnv({})).toEqual({ limit: 0, windowSeconds: DEFAULT_ROOM_CREATE_WINDOW_SECONDS });
    expect(DEFAULT_ROOM_CREATE_WINDOW_SECONDS).toBe(600);
  });

  it("reads the limit and window, ignoring junk", () => {
    expect(roomCreateLimitFromEnv({ ROOM_CREATE_PER_ADDRESS_LIMIT: "5", ROOM_CREATE_WINDOW_SECONDS: "120" }))
      .toEqual({ limit: 5, windowSeconds: 120 });
    expect(roomCreateLimitFromEnv({ ROOM_CREATE_PER_ADDRESS_LIMIT: "-3", ROOM_CREATE_WINDOW_SECONDS: "0" }))
      .toEqual({ limit: 0, windowSeconds: 600 });
    expect(roomCreateLimitFromEnv({ ROOM_CREATE_PER_ADDRESS_LIMIT: "2.5", ROOM_CREATE_WINDOW_SECONDS: "soon" }))
      .toEqual({ limit: 0, windowSeconds: 600 });
  });
});

describe("MemoryCreationCountStore", () => {
  function clock(start = 1_000_000) {
    let t = start;
    return { now: () => t, advance: (ms: number) => { t += ms; } };
  }

  it("counts within a window and starts over after it", async () => {
    const c = clock();
    const store = new MemoryCreationCountStore(c.now);
    expect(await store.hit("a", 60)).toBe(1);
    expect(await store.hit("a", 60)).toBe(2);
    expect(await store.hit("b", 60)).toBe(1);
    c.advance(59_999);
    expect(await store.hit("a", 60)).toBe(3);
    c.advance(1);
    expect(await store.hit("a", 60)).toBe(1);
  });

  it("gives a count back, never below zero", async () => {
    const store = new MemoryCreationCountStore();
    await store.hit("a", 60);
    await store.undo("a");
    await store.undo("a");
    await store.undo("missing");
    expect(await store.hit("a", 60)).toBe(1);
  });

  it("sweeps finished windows", async () => {
    const c = clock();
    const store = new MemoryCreationCountStore(c.now);
    await store.hit("old", 10);
    c.advance(5_000);
    await store.hit("new", 10);
    c.advance(6_000);
    store.sweep();
    expect(store.size).toBe(1);
  });

  it("never holds more than its cap of addresses", async () => {
    const store = new MemoryCreationCountStore(Date.now, 100);
    for (let i = 0; i < 1000; i++) await store.hit(`addr-${i}`, 600);
    expect(store.size).toBeLessThanOrEqual(100);
    // The newest address is still counted.
    expect(await store.hit("addr-999", 600)).toBe(2);
  });

  it("sweeps on a timer that does not keep the process alive", async () => {
    vi.useFakeTimers();
    try {
      const store = new MemoryCreationCountStore(() => Date.now());
      await store.hit("a", 1);
      store.startSweeping(500);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(store.size).toBe(0);
      store.stopSweeping();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("RedisCreationCountStore", () => {
  function fakeRedis() {
    const calls: string[] = [];
    const counts = new Map<string, number>();
    const redis: AtomicCounter = {
      async incrWithExpiry(key, seconds) {
        calls.push(`incr ${key} ${seconds}`);
        const n = (counts.get(key) ?? 0) + 1;
        counts.set(key, n);
        return n;
      },
      async decrIfPresent(key) {
        calls.push(`decr ${key}`);
        if (counts.has(key)) counts.set(key, counts.get(key)! - 1);
      },
    };
    return { redis, calls };
  }

  it("counts in prefixed keys that expire with the window", async () => {
    const { redis, calls } = fakeRedis();
    const store = new RedisCreationCountStore(redis);
    expect(await store.hit("198.51.100.7", 600)).toBe(1);
    expect(await store.hit("198.51.100.7", 600)).toBe(2);
    await store.undo("198.51.100.7");
    expect(calls).toEqual([
      "incr gamma:roomcreate:198.51.100.7 600",
      "incr gamma:roomcreate:198.51.100.7 600",
      "decr gamma:roomcreate:198.51.100.7",
    ]);
  });

  it("recognises a presence that can count atomically", () => {
    expect(isAtomicCounter(fakeRedis().redis)).toBe(true);
    expect(isAtomicCounter({ incr: () => 1 })).toBe(false);
    expect(isAtomicCounter(undefined)).toBe(false);
  });
});

describe("RoomCreationLimiter", () => {
  it("lets every room through when off", async () => {
    const store: CreationCountStore = { hit: vi.fn(), undo: vi.fn() };
    const limiter = new RoomCreationLimiter({ limit: 0, windowSeconds: 600 }, store);
    expect(limiter.enabled).toBe(false);
    expect((await limiter.tryCreate("a")).allowed).toBe(true);
    expect(store.hit).not.toHaveBeenCalled();
  });

  it("allows `limit` rooms per address per window, then refuses", async () => {
    const limiter = new RoomCreationLimiter({ limit: 2, windowSeconds: 600 }, new MemoryCreationCountStore());
    expect((await limiter.tryCreate("a")).allowed).toBe(true);
    expect((await limiter.tryCreate("a")).allowed).toBe(true);
    expect((await limiter.tryCreate("a")).allowed).toBe(false);
    expect((await limiter.tryCreate("b")).allowed).toBe(true);
  });

  it("gives the room back once when creation fails", async () => {
    const limiter = new RoomCreationLimiter({ limit: 1, windowSeconds: 600 }, new MemoryCreationCountStore());
    const ticket = await limiter.tryCreate("a");
    await ticket.release();
    await ticket.release();
    expect((await limiter.tryCreate("a")).allowed).toBe(true);
    expect((await limiter.tryCreate("a")).allowed).toBe(false);
  });

  it("does not let a parallel burst slip under the limit", async () => {
    const limiter = new RoomCreationLimiter({ limit: 3, windowSeconds: 600 }, new MemoryCreationCountStore());
    const results = await Promise.all(Array.from({ length: 20 }, () => limiter.tryCreate("a")));
    expect(results.filter((r) => r.allowed)).toHaveLength(3);
  });

  it("allows creation when the counter store is down", async () => {
    const warn = vi.fn();
    const store: CreationCountStore = {
      hit: async () => { throw new Error("redis down"); },
      undo: async () => { throw new Error("redis down"); },
    };
    const limiter = new RoomCreationLimiter({ limit: 1, windowSeconds: 600 }, store, warn);
    const ticket = await limiter.tryCreate("a");
    expect(ticket.allowed).toBe(true);
    await ticket.release();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
