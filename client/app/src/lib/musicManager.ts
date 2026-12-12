/**
 * client/app/src/lib/musicManager.ts
 *
 * Manages viewer-only background music playback.
 * Extracted from App.svelte (M1).
 */
import { GAME_REGISTRY } from "../../../shared/types";
import type { Phase } from "../../../shared/types";

export type TrackId =
  | "cloud"
  | "discovery_hit"
  | "fart"
  | "newer_wave"
  | "zazie"
  | "pixelland"
  | "vivacity"
  | "le_grand_chase"
  | "thinking"
  | "entertainer"
  | "ouroboros"
  | "two_finger_johnny"
  | "pinball_spring_160"
  | "hyperfun"
  | "celebration";

interface TrackConfig {
  file: string;
  volume: number;
  attribution: string;
  loop?: boolean;
}

const TRACK_CONFIG: Record<TrackId, TrackConfig> = {
  cloud:          { file: "/cloud_dancer.mp3",    volume: 0.35, attribution: '"Cloud Dancer" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  discovery_hit:  { file: "/discovery_hit.mp3",   volume: 0.35, attribution: '"Discovery Hit" — Kevin MacLeod (incompetech.com), CC BY 4.0', loop: false },
  fart:           { file: "/farting_around.mp3",   volume: 0.42, attribution: '"Farting Around" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  newer_wave:     { file: "/newer_wave.mp3",       volume: 0.35, attribution: '"Newer Wave" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  zazie:          { file: "/zazie.mp3",            volume: 0.35, attribution: '"Zazie" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  pixelland:      { file: "/pixelland.mp3",        volume: 0.35, attribution: '"Pixelland" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  vivacity:       { file: "/vivacity.mp3",         volume: 0.35, attribution: '"Vivacity" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  le_grand_chase: { file: "/le_grand_chase.mp3",   volume: 0.35, attribution: '"Le Grand Chase" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  thinking:       { file: "/thinking_music.mp3",   volume: 0.35, attribution: '"Thinking Music" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  entertainer:    { file: "/the_entertainer.mp3",  volume: 0.34, attribution: '"The Entertainer" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  ouroboros:      { file: "/ouroboros.mp3",        volume: 0.36, attribution: '"Ouroboros" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  two_finger_johnny: { file: "/two_finger_johnny.mp3", volume: 0.35, attribution: '"Two Finger Johnny" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  pinball_spring_160: { file: "/pinball_spring_160.mp3", volume: 0.35, attribution: '"Pinball Spring 160" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  hyperfun:       { file: "/hyperfun.mp3",       volume: 0.35, attribution: '"Hyperfun" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
  celebration:    { file: "/celebration.mp3",    volume: 0.35, attribution: '"Celebration" — Kevin MacLeod (incompetech.com), CC BY 4.0' },
};

function roundTrack(
  selectedGame: string,
  phase: Phase,
  viewerTrackOverride: TrackId | null | undefined,
  includePostRoundAttribution: boolean,
): TrackId | null {
  const isActiveGamePhase = phase === "instructions" || phase === "countdown" || phase === "in_round";
  const isPostRoundAttributionPhase = includePostRoundAttribution && (phase === "round_end" || phase === "scoreboard");

  if (!isActiveGamePhase && !isPostRoundAttributionPhase) {
    return null;
  }

  if (selectedGame === "registry-43-medical-story") return "entertainer";

  if (selectedGame === "registry-26-audio-overlay") {
    if (phase === "instructions" || phase === "countdown") return "two_finger_johnny";
    if (phase === "in_round") {
      return viewerTrackOverride !== undefined ? viewerTrackOverride : "two_finger_johnny";
    }
    return viewerTrackOverride !== undefined ? viewerTrackOverride : "two_finger_johnny";
  }

  if (selectedGame === "registry-45-news-broadcast") {
    if (phase === "instructions" || phase === "countdown") return "celebration";
    if (phase === "in_round") {
      return viewerTrackOverride !== undefined ? viewerTrackOverride : "celebration";
    }
    return viewerTrackOverride !== undefined ? viewerTrackOverride : "celebration";
  }

  // Western Standoff's TV silences its music from calibration to the shot
  // (trackId null) so the whip-crack lands in a quiet room.
  if (selectedGame === "registry-44-western-standoff" && phase === "in_round" && viewerTrackOverride !== undefined) {
    return viewerTrackOverride;
  }

  return gameMusicTrack(selectedGame);
}

export function desiredAttributionTrack(
  role: string,
  phase: Phase,
  selectedGame: string,
  viewerTrackOverride: TrackId | null | undefined,
): TrackId | null {
  if (role !== "viewer") return null;
  if (phase === "lobby") return "cloud";
  if (phase === "game_over") return "discovery_hit";
  return roundTrack(selectedGame, phase, viewerTrackOverride, true);
}

export function trackAttribution(trackId: TrackId | null): string {
  return trackId ? `Music: ${TRACK_CONFIG[trackId].attribution}` : "";
}

/** Look up the music track for a game from the shared registry. */
function gameMusicTrack(gameId: string): TrackId | null {
  const meta = GAME_REGISTRY.find((g) => g.id === gameId);
  if (!meta || !meta.musicTrack) return null;
  return meta.musicTrack as TrackId;
}

/** Compute which track should be playing given current room state. */
export function desiredTrack(
  role: string,
  phase: Phase,
  selectedGame: string,
  viewerTrackOverride: TrackId | null | undefined,
): TrackId | null {
  if (role !== "viewer") return null;
  if (phase === "lobby") return "cloud";
  if (phase === "game_over") return "discovery_hit";
  return roundTrack(selectedGame, phase, viewerTrackOverride, false);
}

/** Svelte-compatible music manager that wraps an HTMLAudioElement. */
export class MusicManager {
  private audio: HTMLAudioElement | null = null;
  private currentTrack: TrackId | null = null;
  private userHasInteracted = false;
  // C18: serialize sync() calls so the newest invocation wins and an in-flight
  // older sync abandons once a newer one arrives. Without this, a second
  // sync() during a back-to-back phase transition (countdown→in_round→
  // round_end) can pause() and swap `src` before the first sync()'s
  // `await play()` resolves, leaving the element paused with a stale track
  // until the next user gesture.
  private syncGen = 0;
  private syncChain: Promise<void> = Promise.resolve();

  bind(audio: HTMLAudioElement | null): void {
    this.audio = audio;
    if (audio) {
      audio.preload = "auto";
      audio.loop = false;
      audio.setAttribute("playsinline", "");
      audio.setAttribute("webkit-playsinline", "true");
    }
  }

  onUserInteraction(): void {
    const hadInteraction = this.userHasInteracted;
    this.userHasInteracted = true;
    if (this.audio) {
      this.audio.muted = false;
      if ((!hadInteraction || this.audio.paused) && this.audio.src) {
        this.audio.play().catch(() => {});
      }
    }
  }

  sync(
    role: string,
    phase: Phase,
    selectedGame: string,
    viewerTrackOverride: TrackId | null | undefined,
    connecting: boolean,
    error: string,
    statePresent: boolean,
  ): Promise<void> {
    // C18: chain syncs so they run in arrival order; each impl checks its gen
    // token and abandons if a newer sync landed. The newest always wins.
    const gen = ++this.syncGen;
    const run = (): Promise<void> =>
      this._syncImpl(gen, role, phase, selectedGame, viewerTrackOverride, connecting, error, statePresent);
    this.syncChain = this.syncChain.then(run, run);
    return this.syncChain;
  }

  private async _syncImpl(
    gen: number,
    role: string,
    phase: Phase,
    selectedGame: string,
    viewerTrackOverride: TrackId | null | undefined,
    connecting: boolean,
    error: string,
    statePresent: boolean,
  ): Promise<void> {
    if (!this.audio) return;
    if (gen !== this.syncGen) return; // superseded by a newer sync before we started

    if (role !== "viewer" || error || !statePresent) {
      // C13: terminal/non-viewer — stop AND drop the track entirely (clear
      // `src`), not just pause. Otherwise a later user interaction (e.g.
      // clicking "Back to Start" after a kick/disconnect) resumes the stale
      // track audibly before the screen transitions, because onUserInteraction
      // plays whenever `audio.src` is set.
      this.pause();
      this.currentTrack = null;
      this.audio.src = "";
      this.audio.load();
      return;
    }

    if (connecting) {
      // Brief in-progress reconnect — pause but keep the track buffered so it
      // can resume cleanly when the room returns.
      this.pause();
      this.currentTrack = null;
      return;
    }

    const next = desiredTrack(role, phase, selectedGame, viewerTrackOverride);
    if (!next) {
      // Clear the source so a later viewer click doesn't resume a stale track
      // (previously only paused — the old audio kept playing on interaction).
      this.pause();
      this.audio.loop = false;
      this.audio.currentTime = 0;
      this.audio.src = "";
      this.audio.load();
      this.currentTrack = null;
      return;
    }

    const config = TRACK_CONFIG[next];
    const targetSrc = new URL(config.file, window.location.href).href;
    const sourceChanged = this.audio.src !== targetSrc;

    this.audio.loop = config.loop ?? true;
    this.audio.volume = config.volume;
    this.audio.muted = !this.userHasInteracted;

    if (sourceChanged) {
      this.audio.pause();
      this.audio.src = targetSrc;
      this.audio.load();
      this.audio.currentTime = 0;
    }

    if (!sourceChanged && next === this.currentTrack && !this.audio.paused) {
      return;
    }

    this.currentTrack = next;

    try {
      await this.audio.play();
    } catch {
      // Browser blocked playback; keep the intended track so attribution and
      // the next user interaction can still recover playback.
    }

    // C18: a newer sync may have pause()d/swapped `src` while we were awaiting
    // play(). If superseded, leave state to the newer sync. If still current
    // but playback didn't actually start (the await was raced by a concurrent
    // pause), retry once.
    if (gen !== this.syncGen) return;
    if (!this.audio.paused) return;
    if (this.audio.src && this.currentTrack === next) {
      try {
        await this.audio.play();
      } catch {
        // give up; next user gesture / sync will retry
      }
    }
  }

  onMusicEnded(
    role: string,
    phase: Phase,
    selectedGame: string,
    viewerTrackOverride: TrackId | null | undefined,
  ): void {
    if (!this.audio) return;

    const next = desiredTrack(role, phase, selectedGame, viewerTrackOverride);
    if (!next || this.currentTrack !== next) return;

    // C16: this handler only fires for `loop:false` tracks — native looping
    // suppresses the `ended` event for `loop:true` tracks. Restart so the
    // track keeps playing for the phase rather than falling silent. The
    // previous `if (config.loop === false) return` made the entire handler
    // dead code (it only ever fired for loop:false tracks, then bailed) and
    // would silently no-op any future non-looping track that expected replay.
    this.audio.currentTime = 0;
    this.audio.play().catch(() => {
      // Browser blocked replay — next state sync or user gesture will retry.
    });
  }

  pause(): void {
    if (this.audio) this.audio.pause();
  }

  cleanup(): void {
    this.pause();
    if (this.audio) {
      this.audio.src = "";
      this.audio.load();
    }
    this.currentTrack = null;
  }

  get currentTrackId(): TrackId | null {
    return this.currentTrack;
  }

  get attribution(): string {
    return trackAttribution(this.currentTrack);
  }

  getAttribution(
    role: string,
    phase: Phase,
    selectedGame: string,
    viewerTrackOverride: TrackId | null | undefined,
  ): string {
    return trackAttribution(desiredAttributionTrack(role, phase, selectedGame, viewerTrackOverride));
  }
}
