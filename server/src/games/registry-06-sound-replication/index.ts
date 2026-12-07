/**
 * server/src/games/registry-06-sound-replication/index.ts
 *
 * "Sound Replication" — Turn-based audio mimicry game.
 *
 * Game Rules
 * ──────────
 * - The TV plays a short target sound (e.g., whoosh.flac). Without a TV the
 *   phones play it themselves (G06-4), and any phone can replay it while
 *   nobody is recording.
 * - Players take turns listening, then recording their best imitation.
 * - Each player gets a prepare phase, countdown, recording window, and
 *   optional retry before submitting.
 * - After all players submit, the server performs basic audio analysis
 *   (amplitude envelope, zero-crossing rate, spectral energy) to compute
 *   similarity scores.
 * - Results are revealed one player at a time on the TV with a fun
 *   comparison visualization.
 *
 * Scoring
 * ───────
 * - Similarity score (0–100) mapped to points:  score * 10
 * - Bonus for closest (non-zero) match:         +200
 * - Participation bonus (valid recording only): +50
 * - No recording submitted:                       0
 *
 * Audio Analysis (simplified for MVP)
 * ────────────────────────────────────
 * Since we're running on the server (Node.js), we do a simplified
 * analysis of the base64-encoded audio:
 * - Amplitude envelope comparison (RMS energy over windows)
 * - Duration similarity
 * - Zero-crossing rate (proxy for pitch/timbre)
 * The analysis produces a 0–100 similarity score.
 *
 * For the MVP, the target audio features are pre-computed from whoosh.flac.
 * Future versions can use Meyda or a proper DSP library.
 *
 * Lifecycle
 * ─────────
 * Uses the standard BaseGame round loop. Each round:
 * 1. Play target sound on TV
 * 2. Turn-by-turn recording (each player in sequence)
 * 3. Scoring all attempts
 * 4. Results reveal on TV
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { seededShuffle, stringSeed } from "../../utils/rng";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Duration to play the target sound on TV (ms). */
const TARGET_PLAYBACK_MS = 5_000;

/** Prepare phase per player before recording (ms). */
const PREPARE_PHASE_MS = 3_000;

/** Recording window per player (ms). */
const RECORDING_DURATION_MS = 5_000;

/** Review/retry window per player (ms). */
const REVIEW_DURATION_MS = 8_000;

/** Maximum retries per player per round. */
const MAX_RETRIES = 1;

/** Duration to display each player's result on TV (ms). */
const RESULT_REVEAL_MS = 5_000;

/**
 * Maximum number of windows to shift in either direction when
 * auto-aligning the recording profile against the target.
 * With 20-window profiles, ±5 means up to 25% shift.
 */
const MAX_ALIGN_SHIFT = 5;

/** Duration to show final leaderboard (ms). */
const LEADERBOARD_DISPLAY_MS = 6_000;

/** Points per similarity unit (0–100 similarity → 0–1000 points). */
const POINTS_PER_SIMILARITY = 10;

/** Bonus for the closest match. */
const BEST_MATCH_BONUS = 200;

/** Participation bonus for submitting a valid recording (G06-5). */
const PARTICIPATION_BONUS = 50;

// ── Target sound features (pre-computed characteristics for whoosh.flac) ──────
// These represent the actual characteristics of the target "whoosh" sound.
// The energy profile is divided into 20 windows across the ~1.5s duration,
// normalized 0–1 where 1.0 = peak energy.
//
// A whoosh has a distinctive fast attack → peak → gradual decay shape.

const TARGET_FEATURES = {
  /** Approximate duration in seconds. */
  durationSecs: 1.5,
  /**
   * Normalized RMS energy profile (20 windows).
   * Shape: silence → rapid rise → peak near center → gradual decay → silence.
   */
  energyProfile: [
    0.02, 0.05, 0.12, 0.25, 0.45,
    0.65, 0.82, 0.94, 1.00, 0.97,
    0.88, 0.75, 0.60, 0.45, 0.32,
    0.20, 0.12, 0.07, 0.03, 0.01,
  ],
  /** Average zero-crossing rate (normalized 0–1). */
  zeroCrossingRate: 0.45,
  /** Spectral centroid (normalized 0–1, higher = brighter). */
  spectralBrightness: 0.6,
  /** Average frame energy (bytes per frame for Opus @ 48kHz). */
  avgFrameEnergy: 0.55,
  /** Energy variability (std dev of frame sizes / mean). Whoosh has moderate variation. */
  energyVariability: 0.45,
};

/** Id of the target clip (served as `/whoosh.flac` by the client). */
const TARGET_ID = "whoosh";

// ── Per-round tracking ────────────────────────────────────────────────────────

interface PlayerAttempt {
  playerId: string;
  playerName: string;
  /** Base64-encoded audio from the player's recording ("" = no submission). */
  audioBase64: string;
  /** Container mime type reported by the client (webm vs mp4). §8.1. */
  mimeType?: string;
  /**
   * Recording length in seconds: the client's report, validated (finite) and
   * clamped to what the server observed — never longer than the recording
   * window or the time since that window opened (G06-3).
   */
  durationSecs: number;
  /** Computed similarity score 0–100. */
  similarityScore: number;
  /** Normalized energy profile (20 windows, 0–1). Delay-compensated. */
  energyProfile: number[];
  /**
   * Alignment offset found by cross-correlation.
   * Negative = recording started early, positive = recording started late.
   * Unit: profile windows (each ~durationSecs/20).
   */
  alignmentOffset: number;
  /** Number of retries used. */
  retries: number;
  /** Timestamp of submission. */
  submittedAt: number;
}

/**
 * Server-side sub-phase of the current round. Drives the mid-round snapshot
 * (`sound_round_sync`) a refreshed phone or a (re)joining TV receives (GX-02).
 */
type RoundStage =
  | "idle"
  | "target"
  | "prepare"
  | "countdown"
  | "recording"
  | "turn_complete"
  | "scoring"
  | "reveal"
  | "leaderboard"
  | "skipped";

interface RevealPayload {
  playerId: string;
  playerName: string;
  similarityScore: number;
  points: number;
  rank: number;
  totalPlayers: number;
  hasAudio: boolean;
  revealIndex: number;
  isLast: boolean;
  targetProfile: number[];
  recordingProfile: number[];
  alignmentOffset: number;
}

interface LeaderboardPayload {
  round: number;
  results: Array<{
    playerId: string;
    playerName: string;
    similarityScore: number;
    points: number;
    rank: number;
  }>;
}

// ── Input validation ──────────────────────────────────────────────────────────

/** Maximum allowed base64-encoded audio size (~375KB decoded, sufficient for 5s Opus). */
const MAX_AUDIO_BASE64_SIZE = 500_000;

/**
 * Minimum decoded recording size. A real take (even a 0.3 s "Done early")
 * is several KB; anything this small is a container header at best, so it
 * can't be scored and must not earn duration/participation points (G06-3/5).
 */
const MIN_AUDIO_BYTES = 256;

/** Standard base64 alphabet with optional padding (what FileReader emits). */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Longest mime type string we keep (e.g. `audio/webm;codecs=opus`). */
const MAX_MIME_TYPE_LENGTH = 100;

/** Normalise an untrusted mime type: a short string or nothing (G06-1). */
function sanitizeMimeType(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_MIME_TYPE_LENGTH) return undefined;
  return trimmed;
}

/** Approximate decoded byte length of a validated base64 string. */
function decodedBase64Length(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class SoundReplicationGame extends BaseGame {
  // G06-4: playable without a TV — when no display is connected the phones
  // play the target sound themselves (and every phone can replay it on demand
  // while nobody is recording). A TV is still the better shared speaker.
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = 2;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  // GX-07: mirrors the client catalog (client/shared/types.ts GAME_CATALOG).
  // Turns are sequential (~20 s each), so 12 keeps a round under ~5 minutes.
  static override minPlayers = 2;
  static override maxPlayers = 12;

  static override activityLevel: "none" | "some" | "full" = "none";
  // Hearing a shared TV sound is inherently same-room; mirrors GameMeta
  // (client/shared/types.ts:382) which the lobby displays as "Same room required".
  static override requiresSameRoom = true;

  /** All attempts for the current round. */
  private attempts: Map<string, PlayerAttempt> = new Map();

  /** Turn order for the current round. */
  private turnOrder: string[] = [];

  /** Index of the current player's turn. */
  private currentTurnIndex = 0;

  /** Resolve function for waiting on a player's submission. */
  private turnResolve: (() => void) | null = null;

  /** Retry count for current player's turn. */
  private currentRetries = 0;

  /** Whether current player has submitted. */
  private currentSubmitted = false;

  /** Handle to the current submission wait so a retry can re-arm it (2.7). */
  private submissionTimeout: ReturnType<typeof setTimeout> | null = null;

  /**
   * Player whose turn is active. The authoritative "whose turn" id: migrated
   * on reconnect (G06-2) and re-read by `runRound` after every await.
   */
  private currentPlayerId = "";

  /** Absolute deadline (epoch ms) for the current submission (2.7 / M21). */
  private submissionDeadline = 0;

  /** When the current recording window opened (epoch ms; 0 = not open). */
  private recordStartedAt = 0;

  /** Current server-side sub-phase (GX-02 snapshot). */
  private stage: RoundStage = "idle";

  /** When the target playback window ends (epoch ms). */
  private targetEndsAt = 0;

  /** Players whose turn has finished this round, in order. */
  private completedTurnIds: string[] = [];

  /** Last `sound_result_reveal` payload (for mid-reveal resync). */
  private lastReveal: RevealPayload | null = null;

  /** Last `sound_round_leaderboard` payload (for mid-leaderboard resync). */
  private lastLeaderboard: LeaderboardPayload | null = null;

  /** Reason broadcast with `round_skipped` (for resync). */
  private skipReason = "";

  /** Accumulated scores for scoreRound(). */
  private pendingScores: Map<string, number> = new Map();

  /** Extra timers for cleanup. */
  private _extraTimers: ReturnType<typeof setTimeout>[] = [];

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    // GX-06: never touch `score` here — GammaRoom owns cumulative scores.
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
  }

  protected override async runRound(round: number): Promise<void> {
    // GX-03 / GX-05: reset every per-round field synchronously, before the
    // first await — a skipped round must not carry the practice round's
    // pending scores into scoreRound(1), and held sync requests are answered
    // right after this call returns.
    this._resetRoundState();

    const players = this._recordingEligiblePlayers();
    if (players.length < 1) {
      this.stage = "skipped";
      this.skipReason = "No microphone-ready players";
      this.broadcast("round_skipped", { reason: this.skipReason });
      return;
    }

    // ── 1. Determine turn order (shuffle) ──────────────────────────
    this.turnOrder = seededShuffle(
      players.map((p) => p.id),
      stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:shuffle`),
    );

    // ── 2. Play target sound (TV, or the phones when no TV) ────────
    this.stage = "target";
    this.targetEndsAt = Date.now() + TARGET_PLAYBACK_MS;
    this.broadcast("sound_target_play", {
      round,
      targetId: TARGET_ID,
      durationMs: TARGET_PLAYBACK_MS,
      turnOrder: this._turnOrderPayload(),
    });

    // Give time for the target sound to play
    await this.delay(TARGET_PLAYBACK_MS + 1000);
    if (this.isCancelled()) return;

    // ── 3. Turn-by-turn recording ──────────────────────────────────
    for (let i = 0; i < this.turnOrder.length; i++) {
      this.currentTurnIndex = i;
      const turnPlayerId = this.turnOrder[i];
      const player = this.room.state.players.get(turnPlayerId);
      if (!player || !player.isConnected) continue;

      this.currentPlayerId = turnPlayerId;
      this.currentRetries = 0;
      this.currentSubmitted = false;
      this.recordStartedAt = 0;
      this.submissionDeadline = 0;
      this.stage = "prepare";

      // Announce whose turn it is
      this.broadcast("sound_turn_start", {
        playerId: this.currentPlayerId,
        playerName: player.name,
        turnIndex: i,
        totalTurns: this.turnOrder.length,
      });

      // Send prepare signal to the active player
      this.send(this.currentPlayerId, "sound_prepare", {
        durationMs: PREPARE_PHASE_MS,
      });

      await this.delay(PREPARE_PHASE_MS);
      if (this.isCancelled()) return;

      // G06-2: always address the CURRENT id — the player may have refreshed
      // (new sessionId) during any await above.
      if (this._currentTurnPlayerGone()) {
        this._finishTurn(i);
        continue;
      }

      this.stage = "countdown";
      this.send(this.currentPlayerId, "sound_countdown", { durationMs: 3000 });
      this.broadcast("sound_recording_countdown", {
        playerId: this.currentPlayerId,
        playerName: this._playerName(this.currentPlayerId),
      });
      await this.delay(3000);
      if (this.isCancelled()) return;

      if (this._currentTurnPlayerGone()) {
        this._finishTurn(i);
        continue;
      }

      // Recording phase. `endsAt` is the REAL submission deadline
      // (recording + review); the client uses it for its review countdown so
      // hesitating on Submit doesn't silently truncate the window (2.7).
      this.stage = "recording";
      const submitted = this._waitForSubmission();
      this._openRecordingWindow();
      this.broadcast("sound_recording_active", {
        playerId: this.currentPlayerId,
        playerName: this._playerName(this.currentPlayerId),
        durationMs: RECORDING_DURATION_MS,
      });

      // Wait for submission or timeout (recording + review time)
      await submitted;
      if (this.isCancelled()) return;

      this._finishTurn(i);

      // Brief pause between turns
      await this.delay(1500);
      if (this.isCancelled()) return;
    }

    // ── 4. Scoring ─────────────────────────────────────────────────
    this.stage = "scoring";
    this.currentPlayerId = "";
    this.broadcast("sound_scoring", { message: "Analyzing recordings..." });
    await this.delay(2000); // Dramatic pause
    if (this.isCancelled()) return;

    this._computeScores();

    // ── 5. Results reveal (one player at a time) ───────────────────
    const sortedAttempts = [...this.attempts.values()]
      .sort((a, b) => b.similarityScore - a.similarityScore);

    // Reveal from worst to best
    const revealOrder = [...sortedAttempts].reverse();
    for (let i = 0; i < revealOrder.length; i++) {
      const attempt = revealOrder[i];
      this.stage = "reveal";
      this.lastReveal = {
        playerId: attempt.playerId,
        playerName: attempt.playerName,
        similarityScore: attempt.similarityScore,
        points: this.pendingScores.get(attempt.playerId) ?? 0,
        rank: sortedAttempts.indexOf(attempt) + 1,
        totalPlayers: sortedAttempts.length,
        hasAudio: attempt.audioBase64.length > 0,
        revealIndex: i,
        isLast: i === revealOrder.length - 1,
        // Energy profiles for visualization
        targetProfile: TARGET_FEATURES.energyProfile,
        recordingProfile: attempt.energyProfile,
        // Delay compensation info
        alignmentOffset: attempt.alignmentOffset,
      };
      this.broadcast("sound_result_reveal", this.lastReveal);
      await this.delay(RESULT_REVEAL_MS);
      if (this.isCancelled()) return;
    }

    // Final leaderboard
    this.stage = "leaderboard";
    this.lastLeaderboard = {
      round,
      results: sortedAttempts.map((a, idx) => ({
        playerId: a.playerId,
        playerName: a.playerName,
        similarityScore: a.similarityScore,
        points: this.pendingScores.get(a.playerId) ?? 0,
        rank: idx + 1,
      })),
    };
    this.broadcast("sound_round_leaderboard", this.lastLeaderboard);

    await this.delay(LEADERBOARD_DISPLAY_MS);
  }

  protected override scoreRound(_round: number): void {
    for (const [playerId, points] of this.pendingScores.entries()) {
      const player = this.room.state.players.get(playerId);
      if (player && Number.isFinite(points)) player.score += points;
    }
    this.pendingScores.clear();
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const input = data as Record<string, unknown>;
    const sessionId = client.sessionId;

    switch (input.action) {
      case "submit_recording": {
        // Only the current turn player, only while their window is open.
        if (this.stage !== "recording") return;
        if (sessionId !== this.currentPlayerId) return;
        if (this.currentSubmitted) return;

        // G06-1: validate every field synchronously. A wrong-typed field used
        // to be accepted here and throw later inside the async runRound,
        // wedging the room in `in_round`.
        const audioBase64 = input.audioBase64;
        if (typeof audioBase64 !== "string" || audioBase64.length === 0) {
          this._rejectSubmission(sessionId, "No audio recorded");
          return;
        }
        if (audioBase64.length > MAX_AUDIO_BASE64_SIZE) {
          this._rejectSubmission(sessionId, "Audio too large");
          return;
        }
        if (!BASE64_RE.test(audioBase64)) {
          this._rejectSubmission(sessionId, "Invalid audio data");
          return;
        }
        if (decodedBase64Length(audioBase64) < MIN_AUDIO_BYTES) {
          this._rejectSubmission(sessionId, "Recording too short");
          return;
        }
        const reportedSecs = input.durationSecs;
        if (typeof reportedSecs !== "number" || !Number.isFinite(reportedSecs)) {
          this._rejectSubmission(sessionId, "Invalid recording length");
          return;
        }

        this.currentSubmitted = true;
        const player = this.room.state.players.get(sessionId);

        this.attempts.set(sessionId, {
          playerId: sessionId,
          playerName: player?.name ?? "Unknown",
          audioBase64,
          mimeType: sanitizeMimeType(input.mimeType),
          durationSecs: this._boundedDurationSecs(reportedSecs),
          similarityScore: 0, // computed later
          energyProfile: [], // computed later
          alignmentOffset: 0, // computed later
          retries: this.currentRetries,
          submittedAt: Date.now(),
        });

        // Confirm to the player
        this.send(sessionId, "sound_submit_confirmed", {});

        // Broadcast submission
        this.broadcast("sound_player_submitted", {
          playerId: sessionId,
          playerName: player?.name ?? "Unknown",
        });

        // Resolve the turn wait
        this._resolveTurn();
        break;
      }

      case "retry_recording": {
        if (this.stage !== "recording") return;
        if (sessionId !== this.currentPlayerId) return;
        if (this.currentSubmitted) return;
        if (this.currentRetries >= MAX_RETRIES) return;

        this.currentRetries++;

        // 2.7: re-arm the submission wait with a FRESH recording+review
        // deadline. The old one-shot wait otherwise expired mid-retry and
        // truncated (or rejected) the retried take.
        this._openRecordingWindow();

        this.broadcast("sound_player_retry", {
          playerId: sessionId,
          playerName: this._playerName(sessionId),
          retriesUsed: this.currentRetries,
          durationMs: RECORDING_DURATION_MS,
        });
        break;
      }
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearSubmissionTimeout();
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
    this.attempts.clear();
    this.turnResolve = null;
    this.pendingScores.clear();
    this.currentPlayerId = "";
    this.submissionDeadline = 0;
    this.recordStartedAt = 0;
    this.stage = "idle";
    this.lastReveal = null;
    this.lastLeaderboard = null;
    this.completedTurnIds = [];
  }

  /**
   * M21 / GX-02: send an idempotent snapshot of the round so a phone that
   * refreshed mid-turn — or a TV that (re)joined mid-round, which the room
   * pushes this to — resumes the right screen instead of "waiting". The
   * current recorder additionally gets their recording/review window back.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || this.stage === "idle") return;

    client.send("sound_round_sync", this._snapshot());

    if (
      !this.isViewScreenClient(client) &&
      client.sessionId === this.currentPlayerId &&
      this.stage === "recording" &&
      !this.currentSubmitted
    ) {
      const remainingMs = Math.max(0, this.submissionDeadline - Date.now());
      client.send("sound_record_start", {
        durationMs: Math.min(RECORDING_DURATION_MS, remainingMs),
        maxRetries: MAX_RETRIES,
        retriesUsed: this.currentRetries,
        reviewDurationMs: REVIEW_DURATION_MS,
        endsAt: this.submissionDeadline,
        remainingMs,
      });
    }
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    // GX-08 / G06-2: migrate EVERY cached session id. `currentPlayerId` was
    // previously left on the old id, so a mid-turn refresh lost the turn
    // (submission rejected, no record window resent) and the turn loop then
    // added a phantom 0% attempt under the dead id.
    const swap = (id: string) => (id === oldId ? newId : id);
    this.turnOrder = this.turnOrder.map(swap);
    this.completedTurnIds = this.completedTurnIds.map(swap);
    this.currentPlayerId = swap(this.currentPlayerId);

    const attempt = this.attempts.get(oldId);
    if (attempt) {
      this.attempts.delete(oldId);
      // Mutate in place: the reveal loop holds references to these objects.
      attempt.playerId = newId;
      this.attempts.set(newId, attempt);
    }
    if (this.pendingScores.has(oldId)) {
      const score = this.pendingScores.get(oldId) ?? 0;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, (this.pendingScores.get(newId) ?? 0) + score);
    }
    if (this.lastReveal) this.lastReveal.playerId = swap(this.lastReveal.playerId);
    if (this.lastLeaderboard) {
      for (const row of this.lastLeaderboard.results) row.playerId = swap(row.playerId);
    }
  }

  override onPlayerDropped(sessionId: string): void {
    // The slot is gone for good: don't keep the round waiting on their turn.
    if (
      sessionId === this.currentPlayerId &&
      (this.stage === "prepare" || this.stage === "countdown" || this.stage === "recording")
    ) {
      this._resolveTurn();
    }
    // Never score/reveal an empty placeholder for someone who left.
    const attempt = this.attempts.get(sessionId);
    if (attempt && attempt.audioBase64.length === 0 && this.stage !== "reveal" && this.stage !== "leaderboard") {
      this.attempts.delete(sessionId);
    }
  }

  // ── Round-state helpers ───────────────────────────────────────────────────

  private _resetRoundState(): void {
    this._clearSubmissionTimeout();
    this.turnResolve = null;
    this.attempts.clear();
    this.pendingScores.clear();
    this.turnOrder = [];
    this.currentTurnIndex = 0;
    this.currentPlayerId = "";
    this.currentRetries = 0;
    this.currentSubmitted = false;
    this.submissionDeadline = 0;
    this.recordStartedAt = 0;
    this.targetEndsAt = 0;
    this.completedTurnIds = [];
    this.lastReveal = null;
    this.lastLeaderboard = null;
    this.skipReason = "";
    this.stage = "idle";
  }

  private _snapshot() {
    const now = Date.now();
    const recordingEndsAt = this.recordStartedAt > 0 ? this.recordStartedAt + RECORDING_DURATION_MS : 0;
    return {
      round: this.room.state.currentRound,
      stage: this.stage,
      targetId: TARGET_ID,
      targetRemainingMs: Math.max(0, this.targetEndsAt - now),
      turnOrder: this._turnOrderPayload(),
      currentPlayerId: this.currentPlayerId,
      currentPlayerName: this.currentPlayerId ? this._playerName(this.currentPlayerId) : "",
      turnIndex: this.currentTurnIndex,
      totalTurns: this.turnOrder.length,
      completedPlayerIds: [...this.completedTurnIds],
      recordingRemainingMs: Math.max(0, recordingEndsAt - now),
      submissionRemainingMs: Math.max(0, this.submissionDeadline - now),
      submitted: this.currentSubmitted,
      retriesUsed: this.currentRetries,
      maxRetries: MAX_RETRIES,
      reveal: this.lastReveal,
      leaderboard: this.lastLeaderboard,
      skipReason: this.skipReason,
    };
  }

  private _turnOrderPayload(): Array<{ id: string; name: string }> {
    return this.turnOrder.map((id) => ({ id, name: this._playerName(id) }));
  }

  private _playerName(id: string): string {
    return this.room.state.players.get(id)?.name ?? "Unknown";
  }

  /** True when the turn's player has left the room entirely (dropped). */
  private _currentTurnPlayerGone(): boolean {
    return !this.room.state.players.has(this.currentPlayerId);
  }

  /** Close the current turn: placeholder attempt for a no-show, then notify. */
  private _finishTurn(turnIndex: number): void {
    this.stage = "turn_complete";
    this._clearSubmissionTimeout();
    this.turnResolve = null;
    const playerId = this.currentPlayerId;
    const player = this.room.state.players.get(playerId);
    // Only players still in the room get a (0-point) "no recording" row —
    // never a phantom row under a stale or dropped id (G06-2).
    if (player && !this.attempts.has(playerId)) {
      this.attempts.set(playerId, {
        playerId,
        playerName: player.name,
        audioBase64: "",
        durationSecs: 0,
        similarityScore: 0,
        energyProfile: [],
        alignmentOffset: 0,
        retries: this.currentRetries,
        submittedAt: Date.now(),
      });
    }
    if (!this.completedTurnIds.includes(playerId)) this.completedTurnIds.push(playerId);
    this.broadcast("sound_turn_complete", {
      playerId,
      playerName: player?.name ?? "Unknown",
      turnIndex,
    });
  }

  /**
   * Clamp a validated client-reported duration to what the server observed
   * (G06-3): never longer than the recording window, nor than the time since
   * the window opened.
   */
  private _boundedDurationSecs(reportedSecs: number): number {
    const windowSecs = RECORDING_DURATION_MS / 1000;
    const observedSecs = this.recordStartedAt > 0
      ? (Date.now() - this.recordStartedAt) / 1000
      : windowSecs;
    const cap = Math.max(0, Math.min(windowSecs, observedSecs));
    return Math.min(Math.max(0, reportedSecs), cap);
  }

  private _rejectSubmission(sessionId: string, reason: string): void {
    this.send(sessionId, "sound_submit_rejected", { reason });
  }

  // ── Turn waiting ──────────────────────────────────────────────────────────

  private _waitForSubmission(): Promise<void> {
    return new Promise((resolve) => {
      this.turnResolve = resolve;
    });
  }

  private _resolveTurn(): void {
    this._clearSubmissionTimeout();
    const resolve = this.turnResolve;
    this.turnResolve = null;
    resolve?.();
  }

  /**
   * Open (or, on retry, re-open) the current player's recording window: a
   * fresh recording+review deadline (2.7) and a `sound_record_start` to the
   * player's CURRENT session id.
   */
  private _openRecordingWindow(): void {
    const timeoutMs = RECORDING_DURATION_MS + REVIEW_DURATION_MS;
    this.recordStartedAt = Date.now();
    this._armSubmissionTimeout(timeoutMs);
    this.send(this.currentPlayerId, "sound_record_start", {
      durationMs: RECORDING_DURATION_MS,
      maxRetries: MAX_RETRIES,
      retriesUsed: this.currentRetries,
      reviewDurationMs: REVIEW_DURATION_MS,
      endsAt: this.submissionDeadline,
      remainingMs: timeoutMs,
    });
  }

  private _clearSubmissionTimeout(): void {
    if (this.submissionTimeout) {
      clearTimeout(this.submissionTimeout);
      const i = this._extraTimers.indexOf(this.submissionTimeout);
      if (i !== -1) this._extraTimers.splice(i, 1);
      this.submissionTimeout = null;
    }
  }

  /** Clear + re-arm the current submission timeout (2.7: a retried take gets a
   * fresh recording+review deadline instead of being truncated by the stale
   * one-shot wait). On expiry the turn simply ends; `_finishTurn` records the
   * no-show under the player's current id. */
  private _armSubmissionTimeout(timeoutMs: number): void {
    this._clearSubmissionTimeout();
    this.submissionDeadline = Date.now() + timeoutMs;
    const timeout = setTimeout(() => {
      if (this.submissionTimeout === timeout) this.submissionTimeout = null;
      const i = this._extraTimers.indexOf(timeout);
      if (i !== -1) this._extraTimers.splice(i, 1);
      this._resolveTurn();
    }, timeoutMs);
    this.submissionTimeout = timeout;
    this._extraTimers.push(timeout);
  }

  // ── Audio Analysis & Scoring ──────────────────────────────────────────────

  /**
   * Compute similarity scores for all attempts.
   *
   * Analysis approach (server-side, no native DSP):
   * We parse the WebM container to extract Opus frame sizes as an energy
   * proxy. Larger Opus frames encode more audio content/energy. We then:
   *
   * 1. Duration similarity (20% weight, 20 pts max)
   *    How close the recording length matches the target.
   *
   * 2. Energy envelope shape (35% weight, 35 pts max)
   *    Resample both target and recording energy profiles to 20 windows
   *    and compute cosine similarity of the shapes.
   *
   * 3. Energy dynamics (20% weight, 20 pts max)
   *    Compare the variability (coefficient of variation) of frame sizes.
   *    A whoosh has moderate dynamics; flat recordings or chaotic ones differ.
   *
   * 4. Attack-decay shape (15% weight, 15 pts max)
   *    Check if the recording has a similar attack-peak-decay pattern:
   *    peak position, attack steepness, and decay ratio.
   *
   * 5. Average level match (10% weight, 10 pts max)
   *    Compare mean energy levels. Very quiet or very loud recordings
   *    score lower even if the shape is somewhat right.
   *
   * Total: 100 points max.
   *
   * Never throws (G06-1): a recording that fails analysis scores 0 instead
   * of rejecting the async `runRound` and wedging the room.
   */
  private _computeScores(): void {
    this.pendingScores.clear();

    let bestScore = 0;
    const bestPlayerIds: string[] = [];

    for (const attempt of this.attempts.values()) {
      if (typeof attempt.audioBase64 !== "string" || attempt.audioBase64.length === 0) {
        // G06-5: no recording → no similarity and no participation bonus.
        attempt.similarityScore = 0;
        attempt.energyProfile = [];
        attempt.alignmentOffset = 0;
        this.pendingScores.set(attempt.playerId, 0);
        continue;
      }

      let similarity = 0;
      try {
        similarity = this._analyzeAttempt(attempt);
      } catch (err) {
        console.error("[SoundReplication] audio analysis failed:", err);
        similarity = 0;
        attempt.energyProfile = [];
        attempt.alignmentOffset = 0;
      }
      if (!Number.isFinite(similarity)) similarity = 0;

      // Clamp to 0–100
      attempt.similarityScore = Math.round(Math.min(100, Math.max(0, similarity)));

      // Track best — every player tied at the top (non-zero) score is tracked
      // so the bonus isn't first-wins-by-iteration-order on exact ties.
      if (attempt.similarityScore > bestScore) {
        bestScore = attempt.similarityScore;
        bestPlayerIds.length = 0;
        bestPlayerIds.push(attempt.playerId);
      } else if (attempt.similarityScore > 0 && attempt.similarityScore === bestScore) {
        bestPlayerIds.push(attempt.playerId);
      }

      // Calculate points
      const points =
        PARTICIPATION_BONUS +
        attempt.similarityScore * POINTS_PER_SIMILARITY;
      this.pendingScores.set(attempt.playerId, points);
    }

    // Award best match bonus to ALL tied top scorers (shared, like S45/S58).
    for (const pid of bestPlayerIds) {
      if (!pid) continue;
      const current = this.pendingScores.get(pid) ?? 0;
      this.pendingScores.set(pid, current + BEST_MATCH_BONUS);
    }
  }

  /**
   * Analyse one submitted recording; returns the raw (unclamped) 0–100
   * similarity and fills in the attempt's profile/alignment.
   */
  private _analyzeAttempt(attempt: PlayerAttempt): number {
    attempt.energyProfile = [];
    attempt.alignmentOffset = 0;

    // Decode base64 and extract frame-level energy proxy
    const audioBytes = Buffer.from(attempt.audioBase64, "base64");
    // G06-3: a header-sized blob carries no audio — it must not collect the
    // duration/level points a well-formed claim would otherwise earn.
    if (audioBytes.length < MIN_AUDIO_BYTES) return 0;

    const frameSizes = this._extractFrameSizes(audioBytes, attempt.mimeType);
    let peakFrame = 0;
    for (const size of frameSizes) if (size > peakFrame) peakFrame = size;
    if (!(peakFrame > 0)) return 0; // no measurable energy at all

    let totalScore = 0;

    // Build a 20-window energy profile from the frame sizes
    const rawRecordingProfile = this._buildEnergyProfile(frameSizes, 20);

    // ── 0. Delay compensation (auto-alignment) ───────────────
    // The user's recording may not start at the same instant as
    // the target. We slide the recording profile ±MAX_ALIGN_SHIFT
    // windows along the target and pick the offset that maximizes
    // cosine similarity. This corrects for reaction-time delays
    // or early starts without requiring manual user adjustment.
    const alignResult = this._findBestAlignment(
      TARGET_FEATURES.energyProfile,
      rawRecordingProfile,
    );
    const alignedProfile = alignResult.alignedProfile;
    attempt.energyProfile = alignedProfile;
    attempt.alignmentOffset = alignResult.offset;

    // ── 1. Duration similarity (20 pts) ──────────────────────
    const durationSecs = Number.isFinite(attempt.durationSecs) ? Math.max(0, attempt.durationSecs) : 0;
    const durationDiff = Math.abs(durationSecs - TARGET_FEATURES.durationSecs);
    const durationRatio = durationDiff / TARGET_FEATURES.durationSecs;
    // Perfect match = 20, off by 100%+ = 0
    const durationScore = Math.max(0, 20 * (1 - durationRatio));
    totalScore += durationScore;

    // ── 2. Energy envelope shape (35 pts) ────────────────────
    // Uses the delay-compensated (aligned) profile
    if (alignedProfile.length >= 5) {
      const cosSim = this._cosineSimilarity(
        TARGET_FEATURES.energyProfile,
        alignedProfile,
      );
      // cosSim ranges -1 to 1, practically 0 to 1 for audio
      // Map: 1.0 → 35 pts, 0.0 → 0 pts
      const envelopeScore = Math.max(0, cosSim * 35);
      totalScore += envelopeScore;
    }

    // ── 3. Energy dynamics / variability (20 pts) ────────────
    if (frameSizes.length > 2) {
      const mean = frameSizes.reduce((a, b) => a + b, 0) / frameSizes.length;
      const variance = frameSizes.reduce((a, b) => a + (b - mean) ** 2, 0) / frameSizes.length;
      const coeffVar = mean > 0 ? Math.sqrt(variance) / mean : 0;
      // Target has ~0.45 variability. Score based on how close.
      const varDiff = Math.abs(coeffVar - TARGET_FEATURES.energyVariability);
      // 0 diff → 20 pts, >0.5 diff → 0 pts
      const dynamicsScore = Math.max(0, 20 * (1 - varDiff / 0.5));
      totalScore += dynamicsScore;
    }

    // ── 4. Attack-decay shape (15 pts) ────────────────────────
    // Uses the delay-compensated (aligned) profile
    if (alignedProfile.length >= 5) {
      const shapeScore = this._scoreAttackDecay(alignedProfile);
      totalScore += shapeScore; // 0–15
    }

    // ── 5. Average level match (10 pts) ───────────────────────
    if (alignedProfile.length > 0) {
      const recMean = alignedProfile.reduce((a, b) => a + b, 0) / alignedProfile.length;
      const targetMean = TARGET_FEATURES.energyProfile.reduce((a, b) => a + b, 0) / TARGET_FEATURES.energyProfile.length;
      const levelDiff = Math.abs(recMean - targetMean);
      // 0 diff → 10 pts, >0.5 diff → 0 pts
      const levelScore = Math.max(0, 10 * (1 - levelDiff / 0.5));
      totalScore += levelScore;
    }

    return totalScore;
  }

  /**
   * Extract frame/block sizes from a recording as an energy proxy.
   *
   * Dispatches on the container: WebM (Matroska/EBML) recordings from desktop
   * browsers are parsed for SimpleBlock sizes; MP4 recordings from iOS
   * WKWebView (audio/mp4) are parsed for sample sizes. Unknown containers
   * fall back to byte-chunk variance. §8.2.
   */
  private _extractFrameSizes(data: Buffer, mimeType?: string): number[] {
    if (this._isWebM(data, mimeType)) {
      const frameSizes = this._extractWebMFrameSizes(data);
      if (frameSizes.length >= 5) return frameSizes;
    } else if (this._isMP4(data, mimeType)) {
      const sampleSizes = this._extractMP4SampleSizes(data);
      if (sampleSizes.length >= 5) return sampleSizes;
    }

    // Fallback: if container parsing found very few frames, use a chunking
    // approach. This handles edge cases where the container format is
    // slightly different or the recording is tiny.
    return this._chunkBasedEnergy(data);
  }

  /** True if the bytes look like a WebM/Matroska stream (EBML magic). */
  private _isWebM(data: Buffer, mimeType?: string): boolean {
    if (mimeType && mimeType.includes("mp4")) return false;
    if (mimeType && mimeType.includes("webm")) return true;
    // EBML magic: 0x1A 0x45 0xDF 0xA3
    return (
      data.length >= 4 &&
      data[0] === 0x1a &&
      data[1] === 0x45 &&
      data[2] === 0xdf &&
      data[3] === 0xa3
    );
  }

  /** True if the bytes look like an MP4/M4A stream (ftyp box at offset 4). */
  private _isMP4(data: Buffer, mimeType?: string): boolean {
    if (mimeType && mimeType.includes("webm")) return false;
    if (mimeType && mimeType.includes("mp4")) return true;
    // MP4 starts with a 4-byte box size followed by "ftyp".
    return (
      data.length >= 12 &&
      data[4] === 0x66 && // f
      data[5] === 0x74 && // t
      data[6] === 0x79 && // y
      data[7] === 0x70 //   p
    );
  }

  /**
   * Extract frame/block sizes from a WebM (Matroska) container as an energy proxy.
   *
   * WebM uses EBML (Extensible Binary Meta Language). Audio data lives inside
   * Cluster → SimpleBlock elements. Each SimpleBlock's size correlates with
   * the amount of audio energy encoded (Opus uses variable bitrate).
   *
   * We don't need a full parser — just scan for SimpleBlock element IDs (0xA3)
   * and read their sizes.
   */
  private _extractWebMFrameSizes(data: Buffer): number[] {
    const frameSizes: number[] = [];

    // SimpleBlock element ID = 0xA3
    // We scan for this byte and attempt to read EBML variable-length size after it.
    for (let i = 0; i < data.length - 4; i++) {
      if (data[i] === 0xa3) {
        // Try to read EBML VINT size
        const sizeResult = this._readEBMLVint(data, i + 1);
        if (sizeResult && sizeResult.value > 0 && sizeResult.value < 65536) {
          frameSizes.push(sizeResult.value);
          i += sizeResult.length; // skip past this block
        }
      }
    }

    return frameSizes;
  }

  /**
   * Extract sample sizes from an MP4/M4A container as an energy proxy.
   *
   * MP4 audio is stored as a sequence of samples whose sizes are listed in
   * the `stsz` (sample size) box inside the `moov`/`trak`/`mdia`/`minf`/
   * `stbl` hierarchy. AAC uses variable bitrate, so sample size correlates
   * with encoded energy — the same proxy the WebM path uses.
   *
   * We walk top-level boxes, find `moov`, then walk its children for
   * `trak` → `mdia` → `minf` → `stbl` → `stsz`. Boxes are length-prefixed
   * (4-byte big-endian size + 4-byte type), so this is a simple scan.
   */
  private _extractMP4SampleSizes(data: Buffer): number[] {
    const sampleSizes: number[] = [];

    // Find the moov box (top-level).
    const moov = this._findBox(data, 0, "moov");
    if (!moov) return sampleSizes;

    // moov → trak → mdia → minf → stbl → stsz
    // Each nested scan starts after the parent's 8-byte box header so we
    // iterate the parent's children, not the parent itself.
    const trak = this._findBox(data, moov.start + 8, "trak");
    if (!trak) return sampleSizes;
    const mdia = this._findBox(data, trak.start + 8, "mdia");
    if (!mdia) return sampleSizes;
    const minf = this._findBox(data, mdia.start + 8, "minf");
    if (!minf) return sampleSizes;
    const stbl = this._findBox(data, minf.start + 8, "stbl");
    if (!stbl) return sampleSizes;
    const stsz = this._findBox(data, stbl.start + 8, "stsz");
    if (!stsz) return sampleSizes;

    // stsz: 4 bytes version/flags, 4 bytes sample_size (0 = per-sample),
    // 4 bytes sample_count, then sample_count × 4-byte sizes.
    const body = stsz.start + 8; // skip box header (size + type)
    if (body + 12 > data.length) return sampleSizes;

    const uniformSize = data.readUInt32BE(body);
    const sampleCount = data.readUInt32BE(body + 8);
    if (sampleCount === 0 || sampleCount > 100_000) return sampleSizes;

    if (uniformSize > 0) {
      // Constant sample size — no per-sample table. Fall back to chunking.
      return sampleSizes;
    }

    const tableStart = body + 12;
    const tableEnd = Math.min(tableStart + sampleCount * 4, data.length);
    for (let i = tableStart; i + 4 <= tableEnd; i += 4) {
      const size = data.readUInt32BE(i);
      if (size > 0 && size < 65536) sampleSizes.push(size);
    }

    return sampleSizes;
  }

  /**
   * Find a box with the given 4-char type at or after `start`, scanning
   * top-level boxes only (each box is length-prefixed). Returns the byte
   * offset of the box header, or null.
   */
  private _findBox(
    data: Buffer,
    start: number,
    type: string,
  ): { start: number } | null {
    let offset = start;
    while (offset + 8 <= data.length) {
      const size = data.readUInt32BE(offset);
      const boxType = data.toString("latin1", offset + 4, offset + 8);
      if (boxType === type) return { start: offset };
      if (size < 8) return null; // malformed
      offset += size;
    }
    return null;
  }

  /**
   * Read an EBML variable-length integer (VINT) from the buffer.
   * Returns { value, length } or null if invalid.
   */
  private _readEBMLVint(data: Buffer, offset: number): { value: number; length: number } | null {
    if (offset >= data.length) return null;

    const first = data[offset];
    if (first === 0) return null;

    // Count leading zeros to determine VINT width
    let width = 1;
    let mask = 0x80;
    while (width <= 8 && (first & mask) === 0) {
      width++;
      mask >>= 1;
    }

    if (width > 4 || offset + width > data.length) return null;

    // Read the value
    let value = first & (mask - 1); // strip the VINT marker bit
    for (let i = 1; i < width; i++) {
      value = (value << 8) | data[offset + i];
    }

    return { value, length: width };
  }

  /**
   * Fallback energy extraction: divide the raw bytes into equal chunks
   * and use byte variance within each chunk as an energy proxy.
   * Compressed silence has very uniform bytes; audio content has more variation.
   */
  private _chunkBasedEnergy(data: Buffer): number[] {
    const numChunks = Math.min(40, Math.max(5, Math.floor(data.length / 500)));
    const chunkSize = Math.floor(data.length / numChunks);
    const energies: number[] = [];

    // Skip the first ~200 bytes (WebM header)
    const headerOffset = Math.min(200, Math.floor(data.length * 0.05));

    for (let c = 0; c < numChunks; c++) {
      const start = headerOffset + c * chunkSize;
      const end = Math.min(start + chunkSize, data.length);
      if (start >= data.length) break;

      // Compute byte-level variance as energy proxy
      const n = end - start;
      // Guard against a zero-length chunk (tiny buffers make chunkSize floor to
      // 0): sum/0 yields NaN, which poisons the whole energy profile downstream.
      if (n <= 0) {
        energies.push(0);
        continue;
      }
      let sum = 0;
      let sumSq = 0;
      for (let i = start; i < end; i++) {
        sum += data[i];
        sumSq += data[i] * data[i];
      }
      const mean = sum / n;
      const variance = sumSq / n - mean * mean;
      energies.push(Math.sqrt(Math.max(0, variance)));
    }

    return energies;
  }

  /**
   * Resample a variable-length energy array to `windowCount` windows
   * and normalize to 0–1 range.
   */
  private _buildEnergyProfile(frameSizes: number[], windowCount: number): number[] {
    if (frameSizes.length === 0) return Array(windowCount).fill(0);

    // Group frames into windows
    const framesPerWindow = Math.max(1, Math.floor(frameSizes.length / windowCount));
    const profile: number[] = [];

    for (let w = 0; w < windowCount; w++) {
      const start = w * framesPerWindow;
      const end = Math.min(start + framesPerWindow, frameSizes.length);
      if (start >= frameSizes.length) {
        profile.push(0);
        continue;
      }

      let sum = 0;
      for (let i = start; i < end; i++) {
        sum += frameSizes[i];
      }
      profile.push(sum / (end - start));
    }

    // Normalize to 0–1
    const max = Math.max(...profile, 0.001);
    return profile.map((v) => v / max);
  }

  /**
   * Cosine similarity between two equal-length vectors.
   * Returns a value between -1 and 1 (1 = identical shape).
   */
  private _cosineSimilarity(a: number[], b: number[]): number {
    const len = Math.min(a.length, b.length);
    if (len === 0) return 0;

    let dotProduct = 0;
    let normA = 0;
    let normB = 0;

    for (let i = 0; i < len; i++) {
      dotProduct += a[i] * b[i];
      normA += a[i] * a[i];
      normB += b[i] * b[i];
    }

    const denom = Math.sqrt(normA) * Math.sqrt(normB);
    if (denom === 0) return 0;
    return dotProduct / denom;
  }

  /**
   * Score the attack-decay shape of the recording (0–15 pts).
   *
   * A "whoosh" has:
   * - Peak energy near the 40-55% mark (not at the start or end)
   * - Rising energy in the first half
   * - Falling energy in the second half
   *
   * We check: peak position, attack ratio, decay ratio.
   */
  private _scoreAttackDecay(profile: number[]): number {
    if (profile.length < 5) return 0;

    let maxVal = 0;
    let maxIdx = 0;
    for (let i = 0; i < profile.length; i++) {
      if (profile[i] > maxVal) {
        maxVal = profile[i];
        maxIdx = i;
      }
    }

    let score = 0;
    const peakPosition = maxIdx / (profile.length - 1); // 0–1

    // Target peak position is ~0.4–0.5
    const peakTarget = 0.45;
    const peakDist = Math.abs(peakPosition - peakTarget);
    // Within 0.15 of target → full marks (6 pts)
    score += Math.max(0, 6 * (1 - peakDist / 0.35));

    // Attack: average energy in first third should be lower than peak region
    const thirdLen = Math.floor(profile.length / 3);
    const firstThird = profile.slice(0, thirdLen);
    const middleThird = profile.slice(thirdLen, thirdLen * 2);
    const lastThird = profile.slice(thirdLen * 2);

    const avgFirst = firstThird.reduce((a, b) => a + b, 0) / firstThird.length;
    const avgMiddle = middleThird.reduce((a, b) => a + b, 0) / middleThird.length;
    const avgLast = lastThird.reduce((a, b) => a + b, 0) / lastThird.length;

    // Middle should be highest (5 pts)
    if (avgMiddle > avgFirst && avgMiddle > avgLast) {
      score += 5;
    } else if (avgMiddle > avgFirst || avgMiddle > avgLast) {
      score += 2.5;
    }

    // Decay: last third should be less than middle (4 pts)
    if (avgMiddle > 0) {
      const decayRatio = avgLast / avgMiddle; // target: ~0.3-0.5
      const decayTarget = 0.4;
      const decayDist = Math.abs(decayRatio - decayTarget);
      score += Math.max(0, 4 * (1 - decayDist / 0.5));
    }

    return Math.min(15, score);
  }

  /**
   * Find the best time-alignment between the target and recording profiles
   * using sliding cross-correlation.
   *
   * The recording may be delayed (user reacted late) or early (user
   * anticipated). We slide the recording profile across the target by
   * ±MAX_ALIGN_SHIFT windows and return the offset that produces the
   * highest cosine similarity, along with the shifted recording profile
   * (padded with zeros so it stays the same length as the target).
   *
   * @returns { offset, alignedProfile, bestSimilarity }
   *   - offset: negative = recording started early, positive = started late
   *   - alignedProfile: 20-window profile shifted to best-match the target
   *   - bestSimilarity: the cosine similarity at that offset (for diagnostics)
   */
  private _findBestAlignment(
    target: number[],
    recording: number[],
  ): { offset: number; alignedProfile: number[]; bestSimilarity: number } {
    const len = target.length; // 20

    // If the recording is too short to meaningfully align, return as-is
    if (recording.length < 3) {
      // Pad/trim to match target length
      const padded = Array(len).fill(0);
      for (let i = 0; i < Math.min(recording.length, len); i++) {
        padded[i] = recording[i];
      }
      return { offset: 0, alignedProfile: padded, bestSimilarity: 0 };
    }

    let bestOffset = 0;
    let bestSim = -Infinity;
    let bestProfile: number[] = recording.length === len
      ? [...recording]
      : this._padOrTrimProfile(recording, len);

    // Try each offset from -MAX_ALIGN_SHIFT to +MAX_ALIGN_SHIFT
    for (let shift = -MAX_ALIGN_SHIFT; shift <= MAX_ALIGN_SHIFT; shift++) {
      // Create shifted version of recording:
      // shift > 0 means we think the recording started late,
      //   so we shift recording LEFT (earlier samples matter more)
      // shift < 0 means recording started early,
      //   so we shift recording RIGHT (later samples matter more)
      const shifted = Array(len).fill(0);

      for (let i = 0; i < len; i++) {
        const srcIdx = i + shift; // index into recording
        if (srcIdx >= 0 && srcIdx < recording.length) {
          shifted[i] = recording[srcIdx];
        }
        // else: stays 0 (zero-padded)
      }

      // Re-normalize shifted profile so zero-padding doesn't
      // artificially deflate the similarity. Only normalize if
      // there are non-zero values.
      const maxVal = Math.max(...shifted, 0.001);
      const normalized = shifted.map((v: number) => v / maxVal);

      const sim = this._cosineSimilarity(target, normalized);

      if (sim > bestSim) {
        bestSim = sim;
        bestOffset = shift;
        bestProfile = normalized;
      }
    }

    return {
      offset: bestOffset,
      alignedProfile: bestProfile,
      bestSimilarity: bestSim,
    };
  }

  /**
   * Pad a profile with trailing zeros or trim it to exactly `len` elements.
   */
  private _padOrTrimProfile(profile: number[], len: number): number[] {
    if (profile.length >= len) return profile.slice(0, len);
    const result = [...profile];
    while (result.length < len) result.push(0);
    return result;
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  private _recordingEligiblePlayers() {
    return this._activePlayers().filter((p) => this.hasMicPermission(p));
  }
}
