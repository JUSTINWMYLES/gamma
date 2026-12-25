/**
 * server/src/drain.ts
 *
 * Multi-pod drain and room placement (INF-10).
 *
 * With Redis, several server processes share one room directory. When one of
 * them is asked to stop (SIGTERM from a rollout, node drain or scale-down) it
 * drains instead of ending its games:
 *
 *  - it is marked draining in presence, so new rooms are created elsewhere;
 *  - each of its rooms moves to another process as soon as it is at a safe
 *    point (lobby or results — see GammaRoom.tryHandoff); a game in progress
 *    finishes first;
 *  - once no room is left (or after GAMMA_DRAIN_MAX_SECONDS, when any room
 *    still mid-game is ended early and moved anyway) it shuts down.
 *
 * With no other process to move to, rooms simply finish where they are until
 * the limit — the single-pod behaviour.
 *
 * Each pod advertises its own public address (GAMMA_PUBLIC_ADDRESS, e.g.
 * "gamma.example.com/ws/p/{ordinal}"), which Colyseus hands to clients in seat
 * reservations, so a client always connects to the pod hosting its room.
 */
import { matchMaker } from "@colyseus/core";
import { isHandoffRequest } from "./rooms/roomHandoff";
import { matchmakeRefusal } from "./matchmakeRefusals";

/** What a room reports when asked to move. */
export type HandoffOutcome = "moved" | "waiting" | "failed";

/** A room this process can move elsewhere. */
export interface DrainableRoom {
  readonly roomId: string;
  /** True once the room has moved (it closes shortly after). */
  hasMoved(): boolean;
  /**
   * Move now if the room is at a safe point; with `force`, end a running game
   * first. Never throws.
   */
  tryHandoff(opts: { force: boolean }): Promise<HandoffOutcome>;
}

const liveRooms = new Set<DrainableRoom>();
let draining = false;

/** GammaRoom registers itself on create and unregisters on dispose. */
export function trackRoom(room: DrainableRoom): void {
  liveRooms.add(room);
}

export function untrackRoom(room: DrainableRoom): void {
  liveRooms.delete(room);
}

/** True while this process drains: it takes no new rooms. */
export function isDraining(): boolean {
  return draining;
}

/** Test seam: forget drain state between tests. */
export function resetDrainStateForTests(): void {
  draining = false;
  liveRooms.clear();
}

function drainingKey(processId: string): string {
  return `gamma:draining:${processId}`;
}

// ── Configuration ──────────────────────────────────────────────────────────

/**
 * GAMMA_DRAIN_MAX_SECONDS: how long SIGTERM waits for rooms to move before
 * shutting down. 0 (the default, e.g. local dev) shuts down at once.
 */
export function drainMaxSecondsFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.GAMMA_DRAIN_MAX_SECONDS ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * MAX_ROOMS_PER_PROCESS (LAUNCH-03): new rooms skip a process hosting this
 * many; when every process is full they are refused (4015). 0 or unset = no
 * cap. Joins, reconnects and hand-offs are never refused by it.
 */
export function maxRoomsPerProcessFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number((env.MAX_ROOMS_PER_PROCESS ?? "").trim() || 0);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

/**
 * The address this process advertises to clients (Colyseus `publicAddress`),
 * from GAMMA_PUBLIC_ADDRESS. `{ordinal}` is replaced with the StatefulSet pod
 * ordinal — the number at the end of POD_NAME. Undefined when unset; throws
 * when the template needs an ordinal and POD_NAME has none, because clients
 * would then be sent to the wrong pod.
 */
/**
 * Express middleware: map `/ws/p/<n>/…` to `/ws/…`. The Ingress sends a pod's
 * public path to that pod unchanged; WebSocket upgrades never pass through
 * Express, so only HTTP routes (health, speech clips) are affected.
 */
export function stripPerPodPrefix(
  req: { url: string },
  _res: unknown,
  next: () => void,
): void {
  const match = /^\/ws\/p\/\d+(\/.*)?$/.exec(req.url);
  if (match) req.url = `/ws${match[1] ?? "/"}`;
  next();
}

export function publicAddressFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const template = (env.GAMMA_PUBLIC_ADDRESS ?? "").trim();
  if (!template) return undefined;
  const address = template.replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "");
  if (!address.includes("{ordinal}")) return address;
  const ordinal = /-(\d+)$/.exec(env.POD_NAME ?? "")?.[1];
  if (ordinal === undefined) {
    throw new Error(
      `GAMMA_PUBLIC_ADDRESS (${template}) needs a pod ordinal, but POD_NAME (${env.POD_NAME ?? "unset"}) does not end in -<number>`,
    );
  }
  return address.split("{ordinal}").join(ordinal);
}

// ── Room placement ─────────────────────────────────────────────────────────

export interface ProcessStat {
  processId: string;
  roomCount: number;
}

/**
 * Pick the process for a new room: the least-loaded one that is not
 * draining. A hand-off must leave `self`; anything else falls back to `self`
 * when every process drains (better a room on a draining pod than none).
 *
 * `maxRooms` (MAX_ROOMS_PER_PROCESS, 0 = none) skips processes at or above
 * the cap. A new room with no process under the cap gets undefined (refused
 * as "servers busy"); a hand-off is never held back by it — a draining pod
 * must still move its rooms — so it takes the least-loaded process anyway.
 *
 * Undefined means "no process can take it".
 */
export function pickProcess(
  stats: ProcessStat[],
  drainingIds: ReadonlySet<string>,
  self: string,
  opts: { handoff: boolean; maxRooms?: number },
): string | undefined {
  const cap = opts.maxRooms ?? 0;
  const hasRoom = (s: ProcessStat) => cap <= 0 || s.roomCount < cap;
  const candidates = stats
    .filter((s) => !drainingIds.has(s.processId))
    .filter((s) => !(opts.handoff && s.processId === self))
    .sort((a, b) => a.roomCount - b.roomCount || a.processId.localeCompare(b.processId));
  const open = candidates.find(hasRoom);
  if (open) return open.processId;
  if (opts.handoff) return candidates[0]?.processId;
  if (candidates.length > 0) return undefined; // every live process is full
  const selfStat = stats.find((s) => s.processId === self);
  return selfStat && !hasRoom(selfStat) ? undefined : self;
}

/**
 * Colyseus `selectProcessIdToCreateRoom`: like the default (fewest rooms),
 * but skipping processes that are draining or at MAX_ROOMS_PER_PROCESS. A new
 * room nobody can take is refused here with 4015 ("servers busy") — the only
 * point where every process's room count is known. Counts come from
 * `matchMaker.stats` (this process: live; others: persisted about once a
 * second), so under concurrent creation a process can end a room or two over
 * the cap: it is a soft cap.
 */
export async function selectProcessIdToCreateRoom(
  _roomName: string,
  clientOptions: unknown,
): Promise<string | undefined> {
  const self = matchMaker.processId;
  const stats = (await matchMaker.stats.fetchAll()) as ProcessStat[];
  if (!stats.some((s) => s.processId === self)) {
    stats.push({ processId: self, roomCount: matchMaker.stats.local.roomCount });
  }
  const drainingIds = new Set<string>();
  if (draining) drainingIds.add(self);
  await Promise.all(
    stats
      .filter((s) => s.processId !== self)
      .map(async (s) => {
        try {
          // `get`, not `presence.exists`: in Colyseus `exists` asks whether a
          // pub/sub channel has subscribers, so it never sees this key.
          if (await matchMaker.presence.get(drainingKey(s.processId))) drainingIds.add(s.processId);
        } catch {
          /* presence hiccup: treat as available */
        }
      }),
  );
  const handoff = isHandoffRequest(clientOptions);
  const picked = pickProcess(stats, drainingIds, self, { handoff, maxRooms: maxRoomsPerProcessFromEnv() });
  if (picked === undefined && !handoff) throw matchmakeRefusal("servers_busy");
  return picked;
}

// ── Drain ──────────────────────────────────────────────────────────────────

export interface DrainOptions {
  /** Give up waiting for games after this long, then move them anyway. */
  maxSeconds: number;
  /** How often rooms are asked to move. */
  pollMs?: number;
  /** After the last move, how long to wait for moved rooms to close. */
  closeWaitMs?: number;
  /** Abort (e.g. a second signal): stop waiting and return. */
  signal?: AbortSignal;
  log?: (message: string) => void;
}

export interface DrainResult {
  moved: number;
  /** Rooms still on this process (nowhere to move them). */
  remaining: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });

/** Mark this process draining (locally and in presence). */
export async function markDraining(maxSeconds: number): Promise<void> {
  draining = true;
  try {
    await matchMaker.presence.setex(drainingKey(matchMaker.processId), "1", Math.max(60, maxSeconds + 120));
  } catch (err) {
    console.warn("[gamma] could not publish the draining flag:", err);
  }
}

/**
 * Move every room off this process: each moves at its next safe point; at
 * the deadline, rooms still mid-game are moved anyway (their game ends).
 * Resolves once nothing is left to move (moved rooms have closed, or
 * `closeWaitMs` passed), or on abort.
 */
export async function drainRooms(opts: DrainOptions): Promise<DrainResult> {
  const log = opts.log ?? ((m: string) => console.log(m));
  const pollMs = opts.pollMs ?? 1000;
  const deadline = Date.now() + opts.maxSeconds * 1000;
  let moved = 0;
  let lastWaiting = -1;

  const pending = () => [...liveRooms].filter((r) => !r.hasMoved());

  while (!opts.signal?.aborted) {
    const rooms = pending();
    if (rooms.length === 0) break;
    const force = Date.now() >= deadline;
    for (const room of rooms) {
      if (opts.signal?.aborted) break;
      const outcome = await room.tryHandoff({ force });
      if (outcome === "moved") moved++;
    }
    const waiting = pending().length;
    if (waiting !== lastWaiting) {
      log(`[gamma] drain: ${moved} room(s) moved, ${waiting} waiting`);
      lastWaiting = waiting;
    }
    if (force) break; // one last forced pass; whatever is left has nowhere to go
    await sleep(pollMs, opts.signal);
  }

  // Moved rooms close on their own once their clients have followed.
  const closeBy = Date.now() + (opts.closeWaitMs ?? 5000);
  while (!opts.signal?.aborted && liveRooms.size > pending().length && Date.now() < closeBy) {
    await sleep(200, opts.signal);
  }
  return { moved, remaining: pending().length };
}
