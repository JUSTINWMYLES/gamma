/**
 * dubDraft.ts — Audio Overlay's recorded-but-unsent dub, kept across a
 * remount of the phone component (a reconnect remounts the game).
 *
 * In module memory, not sessionStorage: a take is a few hundred KB of audio
 * (base64 too), past what storage quotas allow, and it only has to outlive
 * the component, not a page reload. One slot: a phone is one player.
 *
 * Keyed by room code + player + round so a take never lands in another room,
 * player or round. The phone restores it only when the server's round-state
 * reply says the dub was not received, and clears it once the server confirms
 * it, when a new take replaces it, and when the round moves on.
 */

export interface DubDraft {
  /** The recorded audio (the preview plays a fresh object URL of it). */
  blob: Blob;
  audioBase64: string;
  mimeType: string;
  durationSecs: number;
  /** The clip it was dubbed over: a different assignment never gets it. */
  gifUrl: string;
}

let slot: { key: string; draft: DubDraft } | null = null;

/**
 * The key for one player's dub in one round. `player` should survive a
 * rejoin (the name: a rejoin by name gets a new session id); `round` is the
 * room's round ("practice" for the practice round).
 */
export function dubDraftKey(roomCode: string, player: string, round: string | number): string {
  return `${roomCode.trim().toUpperCase()}|${player}|${round}`;
}

/** Keep `draft` under `key`, replacing whatever was kept. */
export function saveDubDraft(key: string, draft: DubDraft): void {
  slot = { key, draft };
}

/** The dub kept under `key`, or null. */
export function peekDubDraft(key: string): DubDraft | null {
  return slot && slot.key === key ? slot.draft : null;
}

/** Forget the kept dub (only if it is under `key`, when given). */
export function clearDubDraft(key?: string): void {
  if (!key || slot?.key === key) slot = null;
}
