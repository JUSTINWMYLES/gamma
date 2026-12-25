/**
 * Audio Overlay timing helpers, shared by the phone and the TV.
 *
 * CLI-17: countdowns never subtract the device clock from the server's. A
 * fresh phase broadcast starts "now"; a re-sent one (refresh, late TV) says
 * how long ago it started in `elapsedMs`, measured on the server's own clock.
 *
 * The voting reel: the TV replays every dub back to back while the vote is
 * open, `reelStartDelayMs` after it opens and `reelGapMs` apart. Phones run
 * the same schedule (without audio) to badge the dub that is on the TV. The
 * server sizes the vote with the same arithmetic (`_votingDurationMs`).
 */

/** Local time (ms, this device's clock) at which a timed phase started. */
export function localPhaseStart(elapsedMs: unknown, now = Date.now()): number {
  const elapsed = typeof elapsedMs === "number" && Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
  return now - elapsed;
}

/** Local deadline for a timed phase payload `{ durationMs, elapsedMs? }`. */
export function localDeadline(durationMs: unknown, elapsedMs: unknown, now = Date.now()): number {
  const duration = typeof durationMs === "number" && Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
  return localPhaseStart(elapsedMs, now) + duration;
}

/** Seconds left until `deadline` (never negative). */
export function secondsLeft(deadline: number, now = Date.now()): number {
  return Math.max(0, (deadline - now) / 1000);
}

export interface ReelEntry {
  entryNumber: number;
  audioDurationMs: number;
}

export interface ReelSlot {
  entryNumber: number;
  /** Offset from the start of the vote. */
  startMs: number;
  endMs: number;
}

/** When each dub plays in the voting reel, in entry order. */
export function reelSchedule(entries: readonly ReelEntry[], reelStartDelayMs: number, reelGapMs: number): ReelSlot[] {
  const slots: ReelSlot[] = [];
  let t = Math.max(0, reelStartDelayMs);
  for (const entry of [...entries].sort((a, b) => a.entryNumber - b.entryNumber)) {
    const duration = Math.max(0, entry.audioDurationMs);
    slots.push({ entryNumber: entry.entryNumber, startMs: t, endMs: t + duration });
    t += duration + Math.max(0, reelGapMs);
  }
  return slots;
}

/** The slot playing `elapsedMs` into the vote, or null between and after. */
export function reelSlotAt(slots: readonly ReelSlot[], elapsedMs: number): ReelSlot | null {
  return slots.find((slot) => elapsedMs >= slot.startMs && elapsedMs < slot.endMs) ?? null;
}

/** True once the last dub of the reel has finished. */
export function reelFinished(slots: readonly ReelSlot[], elapsedMs: number): boolean {
  const last = slots[slots.length - 1];
  return !last || elapsedMs >= last.endMs;
}

/**
 * The "3 · 2 · 1 · DUB!" lead-in at the end of a playback intro. Returns the
 * numeral to show `elapsedMs` into an intro of `introMs` (null before the
 * count starts), or "dub" once it is over.
 */
export function leadInStep(elapsedMs: number, introMs: number): 3 | 2 | 1 | "dub" | null {
  const left = introMs - elapsedMs;
  if (left <= 0) return "dub";
  if (left <= 1000) return 1;
  if (left <= 2000) return 2;
  if (left <= 3000) return 3;
  return null;
}
