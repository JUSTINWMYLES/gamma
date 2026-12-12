/**
 * server/src/redisPresence.ts
 *
 * Colyseus' RedisPresence plus the two atomic counters the per-address
 * room-creation limit needs (LAUNCH-02). The Presence API has INCR but no
 * EXPIRE, and INCR followed by a separate EXPIRE could leave a key that never
 * expires if the process dies in between, so both run as one Lua script on
 * the presence's own connection. Everything else is unchanged.
 */
import { RedisPresence } from "@colyseus/redis-presence";
import type { AtomicCounter } from "./roomCreationLimit";

/** INCR; the first increment of a window also sets its expiry. */
const INCR_WITH_EXPIRY = `
local n = redis.call('INCR', KEYS[1])
if n == 1 or redis.call('TTL', KEYS[1]) < 0 then
  redis.call('EXPIRE', KEYS[1], ARGV[1])
end
return n`;

/** DECR only a live key: a window that already ended must not come back at -1. */
const DECR_IF_PRESENT = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return redis.call('DECR', KEYS[1])
end
return 0`;

export class GammaRedisPresence extends RedisPresence implements AtomicCounter {
  async incrWithExpiry(key: string, seconds: number): Promise<number> {
    return Number(await this.pub.eval(INCR_WITH_EXPIRY, 1, key, String(Math.max(1, Math.floor(seconds)))));
  }

  async decrIfPresent(key: string): Promise<void> {
    await this.pub.eval(DECR_IF_PRESENT, 1, key);
  }
}
