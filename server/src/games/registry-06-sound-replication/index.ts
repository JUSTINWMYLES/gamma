/**
 * server/src/games/registry-06-sound-replication/index.ts
 *
 * "Sound Replication" — Turn-based audio mimicry game.
 *
 * Game Rules
 * ──────────
 * - Each round has a target sound from a small library (`targets.ts`): a
 *   clap, a shout, a whoosh, a whip crack — easy first, trickier later. The
 *   TV plays it two or three times (it is short). Without a TV the phones
 *   play it themselves (G06-4), and any phone can replay it while nobody is
 *   recording.
 * - Players take turns: prepare → 3-2-1 → record (the phone shows a live
 *   level meter) → listen back → submit, or retry once.
 * - While recording, the phone measures the take's loudness envelope (RMS of
 *   40 ms frames from the mic) and its brightness (log spectral centroid of
 *   the same frames) and sends both with the audio. The server compares
 *   them with the target's real envelope and brightness
 *   (`envelopeScore.ts`): onset-aligned, a little speed tolerance, extra
 *   sound outside the match penalised, the wrong kind of sound (a clap for a
 *   shout) capped low. Silence, a steady tone or noise score low; a take
 *   shaped and coloured like the target scores high. The audio is only kept
 *   so the TV can play each take during its reveal.
 * - Results are revealed one player at a time, worst to best.
 *
 * Scoring
 * ───────
 * - Similarity (0–100) × 10 points
 * - +200 for the closest match (shared on a tie, never for 0 %)
 * - +50 for taking part with an audible take
 * - No take, or a silent one: 0
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { PlayerState } from "../../schema/PlayerState";
import { seededShuffle, stringSeed } from "../../utils/rng";
import { SOUND_TARGETS, SoundTarget, targetSequence } from "./targets";
import { EnvelopeMatch, TakeHint, checkBrightness, checkEnvelope, matchEnvelope } from "./envelopeScore";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Silence before the first play of the target (ms). */
const TARGET_LEAD_IN_MS = 700;

/** Gap between repeats of the target (ms). */
const TARGET_GAP_MS = 750;

/** Quiet time after the last repeat before turns start (ms). */
const TARGET_TAIL_MS = 1_000;

/** Prepare phase per player before recording (ms). */
const PREPARE_PHASE_MS = 3_000;

/** 3-2-1 countdown before recording (ms). */
const COUNTDOWN_MS = 3_000;

/** Review/retry window per player after the recording window (ms). */
const REVIEW_DURATION_MS = 15_000;

/** Maximum retries per player per round. */
const MAX_RETRIES = 1;

/** Pause between turns (ms). */
const BETWEEN_TURNS_MS = 1_500;

/** "Comparing…" pause before the reveals (ms). */
const SCORING_PAUSE_MS = 2_000;

/** Reveal time per player without a take to play (ms). */
const RESULT_REVEAL_MS = 5_000;

/** Longest reveal when the TV plays the take (ms). */
const RESULT_REVEAL_MAX_MS = 8_500;

/** TV starts a take this long into its reveal (ms) — after the card lands. */
const REVEAL_AUDIO_AT_MS = 900;

/** Longest stretch of a take the TV plays in a reveal (ms). */
const REVEAL_AUDIO_MAX_MS = 4_000;

/** Duration to show the round leaderboard (ms). */
const LEADERBOARD_DISPLAY_MS = 6_000;

/** Points per similarity unit (0–100 similarity → 0–1000 points). */
const POINTS_PER_SIMILARITY = 10;

/** Bonus for the closest match. */
const BEST_MATCH_BONUS = 200;

/** Participation bonus for an audible take (G06-5). */
const PARTICIPATION_BONUS = 50;

/** Minimum gap between relayed live levels (ms) — ≤ ~14 per second. */
const LEVEL_RELAY_MIN_GAP_MS = 70;

/** Live level steps the phone reports (0 … LEVEL_STEPS). */
const LEVEL_STEPS = 15;

/** How many times the target plays: short clips three times, long ones twice. */
function targetPlays(target: SoundTarget): number {
  return target.durationMs <= 1_000 ? 3 : 2;
}

/** Total length of the target stage (ms). */
function targetWindowMs(target: SoundTarget): number {
  const plays = targetPlays(target);
  return TARGET_LEAD_IN_MS + plays * target.durationMs + (plays - 1) * TARGET_GAP_MS + TARGET_TAIL_MS;
}

/**
 * Recording window for a target: room to react (~1 s), make the sound at a
 * relaxed pace and let it ring out — 3.5 s for the short clips, up to 6 s.
 */
function recordingWindowMs(target: SoundTarget): number {
  const raw = Math.round((target.durationMs * 1.6 + 2_500) / 100) * 100;
  return Math.min(6_000, Math.max(3_500, raw));
}

// ── Per-round tracking ────────────────────────────────────────────────────────

interface PlayerAttempt {
  playerId: string;
  playerName: string;
  /** Base64-encoded audio of the take ("" = none; playback only). */
  audioBase64: string;
  /** Container mime type reported by the client (webm vs mp4). §8.1. */
  mimeType?: string;
  /** The take's loudness envelope (25 Hz frame RMS) — what is scored. */
  envelope: number[];
  /** Brightness of each envelope frame (0–1); null = not sent (old client). */
  brightness: number[] | null;
  /**
   * Take length in seconds: the client's report, validated (finite) and
   * clamped to what the server observed — never longer than the recording
   * window or the time since that window opened (G06-3).
   */
  durationSecs: number;
  /** Computed similarity score 0–100. */
  similarityScore: number;
  /** Comparison details (null until scored, or for a no-show). */
  match: EnvelopeMatch | null;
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

/** What clients need to play and draw a target (no scoring data). */
interface TargetPayload {
  id: string;
  label: string;
  hint: string;
  file: string;
  durationMs: number;
  waveform: readonly number[];
}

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
  /** How long this reveal stays up (ms). */
  revealMs: number;
  /** TV: how much of the take to play, from its start (ms; 0 = no playback). */
  playToMs: number;
  /** When the % starts counting up, from the reveal's start (ms). */
  countUpAtMs: number;
  targetLabel: string;
  /** Target loudness over the compared segment (0–1). */
  targetCurve: number[];
  /** The matched part of the take on the same frames (0–1). */
  takeCurve: number[];
  /** Where the match sits in the take (s) — drives the TV playhead. */
  matchStartSec: number;
  matchEndSec: number;
  hint: TakeHint | "no_take";
  /** 0–100 breakdown, for plain-words feedback. */
  shape: number;
  timing: number;
  clean: number;
  /** 0–100 brightness match; −1 when the take came without brightness. */
  timbre: number;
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

/** Maximum allowed base64-encoded audio size (~375KB decoded, plenty for 6 s). */
const MAX_AUDIO_BASE64_SIZE = 500_000;

/**
 * Minimum decoded audio size. A real take (even a 0.3 s "Done") is several
 * KB; anything this small is a container header at best (G06-3).
 */
const MIN_AUDIO_BYTES = 256;

/** Standard base64 alphabet with optional padding (what FileReader emits). */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/** Longest mime type string we keep (e.g. `audio/webm;codecs=opus`). */
const MAX_MIME_TYPE_LENGTH = 100;

/** Normalise an untrusted mime type: a short audio/* string or nothing (G06-1). */
function sanitizeMimeType(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed || trimmed.length > MAX_MIME_TYPE_LENGTH) return undefined;
  if (!/^audio\/[a-z0-9.+-]+(;[a-z0-9=.,+\- "]*)?$/.test(trimmed)) return undefined;
  return trimmed;
}

/** Approximate decoded byte length of a validated base64 string. */
function decodedBase64Length(b64: string): number {
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - padding;
}

function targetPayload(target: SoundTarget): TargetPayload {
  return {
    id: target.id,
    label: target.label,
    hint: target.hint,
    file: target.file,
    durationMs: target.durationMs,
    waveform: target.waveform,
  };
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
  // Turns are sequential (~15 s each), so 12 keeps a round under ~4 minutes.
  static override minPlayers = 2;
  static override maxPlayers = 12;

  static override activityLevel: "none" | "some" | "full" = "none";
  // Hearing a shared TV sound is inherently same-room; mirrors GameMeta
  // (client/shared/types.ts) which the lobby displays as "Same room required".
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

  /** The current recorder's phone stopped recording and is in review. */
  private currentReviewing = false;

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

  /** Last relayed live level (epoch ms), for the relay throttle. */
  private lastLevelRelayAt = 0;

  /** Current server-side sub-phase (GX-02 snapshot). */
  private stage: RoundStage = "idle";

  /** This round's target (defaults to the first library entry). */
  private currentTarget: SoundTarget = SOUND_TARGETS[0];

  /** When the target playback window started / ends (epoch ms). */
  private targetStartedAt = 0;
  private targetEndsAt = 0;

  /** Players whose turn has finished this round, in order. */
  private completedTurnIds: string[] = [];

  /** Players whose turn was skipped (offline when it came round). */
  private skippedTurnIds: string[] = [];

  /** Connected players without a mic this round (they sit out). */
  private sittingOut: Array<{ id: string; name: string }> = [];

  /** Last `sound_result_reveal` payload (for mid-reveal resync). */
  private lastReveal: RevealPayload | null = null;

  /** When the last reveal started (epoch ms), for resync timing. */
  private lastRevealAt = 0;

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

  /** The recording window for the current target (ms). */
  private get recordingMs(): number {
    return recordingWindowMs(this.currentTarget);
  }

  /** Pick this round's target: easy first, harder later, no early repeats. */
  private _pickTarget(round: number): SoundTarget {
    const pickEasy = stringSeed(`${this.seedPrefix}:targets`) % 2;
    const sequence = targetSequence(pickEasy);
    if (this.isPracticeRoundNow()) return sequence.practice;
    const index = Math.max(0, Math.floor(round) - 1) % sequence.rounds.length;
    return sequence.rounds[index];
  }

  protected override async runRound(round: number): Promise<void> {
    // GX-03 / GX-05: reset every per-round field synchronously, before the
    // first await — a skipped round must not carry the practice round's
    // pending scores into scoreRound(1), and held sync requests are answered
    // right after this call returns.
    this._resetRoundState();
    this.currentTarget = this._pickTarget(round);

    const players = this._recordingEligiblePlayers();
    this.sittingOut = this._activePlayers()
      .filter((p) => !this.hasMicPermission(p))
      .map((p) => ({ id: p.id, name: p.name }));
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
    const windowMs = targetWindowMs(this.currentTarget);
    this.stage = "target";
    this.targetStartedAt = Date.now();
    this.targetEndsAt = this.targetStartedAt + windowMs;
    this.broadcast("sound_target_play", {
      round,
      practice: this.isPracticeRoundNow(),
      ...this._targetTiming(),
      durationMs: windowMs,
      turnOrder: this._turnOrderPayload(),
      sittingOut: this.sittingOut,
    });

    await this.delay(windowMs);
    if (this.isCancelled()) return;

    // ── 3. Turn-by-turn recording ──────────────────────────────────
    for (let i = 0; i < this.turnOrder.length; i++) {
      this.currentTurnIndex = i;
      const turnPlayerId = this.turnOrder[i];
      const player = this.room.state.players.get(turnPlayerId);
      if (!this._canTakeTurn(player)) {
        // Offline (or dropped) when their turn came round: say so (the TV
        // roster would otherwise show them "Waiting" for the rest of the round).
        this._skipTurn(i, turnPlayerId);
        continue;
      }

      this.currentPlayerId = turnPlayerId;
      this.currentRetries = 0;
      this.currentSubmitted = false;
      this.currentReviewing = false;
      this.recordStartedAt = 0;
      this.submissionDeadline = 0;
      this.stage = "prepare";

      // Announce whose turn it is
      this.broadcast("sound_turn_start", {
        playerId: this.currentPlayerId,
        playerName: player.name,
        turnIndex: i,
        totalTurns: this.turnOrder.length,
        ...this._nextAfter(i),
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
      this.send(this.currentPlayerId, "sound_countdown", { durationMs: COUNTDOWN_MS });
      this.broadcast("sound_recording_countdown", {
        playerId: this.currentPlayerId,
        playerName: this._playerName(this.currentPlayerId),
        durationMs: COUNTDOWN_MS,
      });
      await this.delay(COUNTDOWN_MS);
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
        durationMs: this.recordingMs,
        reviewDurationMs: this.scaleTimerMs(REVIEW_DURATION_MS),
      });

      // Wait for submission or timeout (recording + review time)
      await submitted;
      if (this.isCancelled()) return;

      this._finishTurn(i);

      // Brief pause between turns
      await this.delay(BETWEEN_TURNS_MS);
      if (this.isCancelled()) return;
    }

    // ── 4. Scoring ─────────────────────────────────────────────────
    this.stage = "scoring";
    this.currentPlayerId = "";
    this.broadcast("sound_scoring", { message: "Comparing takes..." });
    await this.delay(SCORING_PAUSE_MS);
    if (this.isCancelled()) return;

    this._computeScores();

    // ── 5. Results reveal (one player at a time) ───────────────────
    const sortedAttempts = [...this.attempts.values()]
      .sort((a, b) => b.similarityScore - a.similarityScore);

    // Reveal from worst to best
    const revealOrder = [...sortedAttempts].reverse();
    const tvConnected = this.viewScreenSessionIds().size > 0;
    for (let i = 0; i < revealOrder.length; i++) {
      const attempt = revealOrder[i];
      this.stage = "reveal";
      this.lastReveal = this._revealPayload(attempt, {
        revealIndex: i,
        isLast: i === revealOrder.length - 1,
        rank: sortedAttempts.indexOf(attempt) + 1,
        totalPlayers: sortedAttempts.length,
        playTake: tvConnected,
      });
      this.lastRevealAt = Date.now();
      this.broadcast("sound_result_reveal", this.lastReveal);
      if (this.lastReveal.playToMs > 0) {
        // The TV plays each take during its reveal; phones never get others'
        // audio (they'd all play it at once).
        this.sendToViewScreens("sound_reveal_audio", {
          playerId: attempt.playerId,
          revealIndex: i,
          mimeType: attempt.mimeType ?? "",
          audioBase64: attempt.audioBase64,
        });
      }
      await this.delay(this.lastReveal.revealMs);
      if (this.isCancelled()) return;
    }

    // Perf: the takes were only for the TV's reveal playback. Free them (up
    // to 12 × 500 KB) instead of holding them through the leaderboard and,
    // after the last round, game_over.
    for (const attempt of this.attempts.values()) attempt.audioBase64 = "";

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
    // RES-02: a take submitted before its player dropped is still revealed
    // and scored; `awardPoints` lands the points on their parked record (or
    // their new slot if they came back).
    for (const [playerId, points] of this.pendingScores.entries()) {
      if (Number.isFinite(points)) this.awardPoints(playerId, points);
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
        const reportedSecs = input.durationSecs;
        if (typeof reportedSecs !== "number" || !Number.isFinite(reportedSecs)) {
          this._rejectSubmission(sessionId, "Invalid recording length");
          return;
        }
        const durationSecs = this._boundedDurationSecs(reportedSecs);
        const envelopeCheck = checkEnvelope(input.envelope, durationSecs, this._boundedDurationSecs(Infinity));
        if (!envelopeCheck.ok) {
          this._rejectSubmission(sessionId, envelopeCheck.reason);
          return;
        }
        // Optional for older phones (scored with a low timbre credit), but
        // frame-for-frame with the envelope and 0–1 when sent.
        const brightnessCheck = checkBrightness(input.brightness, envelopeCheck.envelope.length);
        if (!brightnessCheck.ok) {
          this._rejectSubmission(sessionId, brightnessCheck.reason);
          return;
        }

        // The audio is optional (playback only) but must be sane if sent.
        let audioBase64 = "";
        if (input.audioBase64 !== undefined && input.audioBase64 !== "") {
          const audio = input.audioBase64;
          if (typeof audio !== "string") {
            this._rejectSubmission(sessionId, "Invalid audio data");
            return;
          }
          if (audio.length > MAX_AUDIO_BASE64_SIZE) {
            this._rejectSubmission(sessionId, "Audio too large");
            return;
          }
          if (!BASE64_RE.test(audio)) {
            this._rejectSubmission(sessionId, "Invalid audio data");
            return;
          }
          if (decodedBase64Length(audio) < MIN_AUDIO_BYTES) {
            this._rejectSubmission(sessionId, "Recording too short");
            return;
          }
          audioBase64 = audio;
        }

        this.currentSubmitted = true;
        this.currentReviewing = false;
        const player = this.room.state.players.get(sessionId);

        this.attempts.set(sessionId, {
          playerId: sessionId,
          playerName: player?.name ?? "Unknown",
          audioBase64,
          mimeType: audioBase64 ? sanitizeMimeType(input.mimeType) : undefined,
          envelope: envelopeCheck.envelope,
          brightness: brightnessCheck.brightness,
          durationSecs,
          similarityScore: 0, // computed later
          match: null, // computed later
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
        this.currentReviewing = false;

        // 2.7: re-arm the submission wait with a FRESH recording+review
        // deadline. The old one-shot wait otherwise expired mid-retry and
        // truncated (or rejected) the retried take.
        this._openRecordingWindow();

        this.broadcast("sound_player_retry", {
          playerId: sessionId,
          playerName: this._playerName(sessionId),
          retriesUsed: this.currentRetries,
          durationMs: this.recordingMs,
        });
        break;
      }

      case "recording_stopped": {
        // The recorder's phone finished recording (Done, or the window ran
        // out): the TV switches from "REC" to "listening back".
        if (this.stage !== "recording") return;
        if (sessionId !== this.currentPlayerId) return;
        if (this.currentSubmitted || this.currentReviewing) return;
        this.currentReviewing = true;
        this.broadcast("sound_player_reviewing", {
          playerId: sessionId,
          playerName: this._playerName(sessionId),
          remainingMs: Math.max(0, this.submissionDeadline - Date.now()),
        });
        break;
      }

      case "level": {
        // Live mic level of the take in progress, relayed so the TV (and the
        // other phones) show the real thing instead of a fake meter.
        if (this.stage !== "recording") return;
        if (sessionId !== this.currentPlayerId) return;
        if (this.currentSubmitted || this.currentReviewing) return;
        const v = input.v;
        if (typeof v !== "number" || !Number.isFinite(v)) return;
        const now = Date.now();
        if (now - this.lastLevelRelayAt < LEVEL_RELAY_MIN_GAP_MS) return;
        this.lastLevelRelayAt = now;
        this.broadcast("sound_level", {
          playerId: sessionId,
          v: Math.min(LEVEL_STEPS, Math.max(0, Math.round(v))),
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
    this.skippedTurnIds = [];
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
        durationMs: Math.min(this.recordingMs, remainingMs),
        maxRetries: MAX_RETRIES,
        retriesUsed: this.currentRetries,
        reviewDurationMs: this.scaleTimerMs(REVIEW_DURATION_MS),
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
    this.skippedTurnIds = this.skippedTurnIds.map(swap);
    this.currentPlayerId = swap(this.currentPlayerId);
    for (const entry of this.sittingOut) entry.id = swap(entry.id);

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
    if (attempt && attempt.envelope.length === 0 && this.stage !== "reveal" && this.stage !== "leaderboard") {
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
    this.currentReviewing = false;
    this.submissionDeadline = 0;
    this.recordStartedAt = 0;
    this.lastLevelRelayAt = 0;
    this.targetStartedAt = 0;
    this.targetEndsAt = 0;
    this.completedTurnIds = [];
    this.skippedTurnIds = [];
    this.sittingOut = [];
    this.lastReveal = null;
    this.lastRevealAt = 0;
    this.lastLeaderboard = null;
    this.skipReason = "";
    this.stage = "idle";
  }

  /** The target and how the clients should play it. */
  private _targetTiming() {
    return {
      target: targetPayload(this.currentTarget),
      plays: targetPlays(this.currentTarget),
      gapMs: TARGET_GAP_MS,
      leadInMs: TARGET_LEAD_IN_MS,
    };
  }

  private _snapshot() {
    const now = Date.now();
    const recordingEndsAt = this.recordStartedAt > 0 ? this.recordStartedAt + this.recordingMs : 0;
    return {
      round: this.room.state.currentRound,
      practice: this.isPracticeRoundNow(),
      stage: this.stage,
      targetId: this.currentTarget.id,
      ...this._targetTiming(),
      targetElapsedMs: this.targetStartedAt > 0 ? Math.max(0, now - this.targetStartedAt) : 0,
      targetRemainingMs: Math.max(0, this.targetEndsAt - now),
      turnOrder: this._turnOrderPayload(),
      sittingOut: this.sittingOut,
      currentPlayerId: this.currentPlayerId,
      currentPlayerName: this.currentPlayerId ? this._playerName(this.currentPlayerId) : "",
      turnIndex: this.currentTurnIndex,
      totalTurns: this.turnOrder.length,
      ...this._nextAfter(this.currentTurnIndex),
      completedPlayerIds: [...this.completedTurnIds],
      skippedPlayerIds: [...this.skippedTurnIds],
      recordingMs: this.recordingMs,
      recordingRemainingMs: Math.max(0, recordingEndsAt - now),
      submissionRemainingMs: Math.max(0, this.submissionDeadline - now),
      submitted: this.currentSubmitted,
      reviewing: this.currentReviewing,
      retriesUsed: this.currentRetries,
      maxRetries: MAX_RETRIES,
      reveal: this.lastReveal,
      revealElapsedMs: this.lastRevealAt > 0 ? Math.max(0, now - this.lastRevealAt) : 0,
      leaderboard: this.lastLeaderboard,
      skipReason: this.skipReason,
    };
  }

  private _turnOrderPayload(): Array<{ id: string; name: string }> {
    return this.turnOrder.map((id) => ({ id, name: this._playerName(id) }));
  }

  /** Who records after turn `index` ("" when nobody). */
  private _nextAfter(index: number): { nextPlayerId: string; nextPlayerName: string } {
    for (let j = index + 1; j < this.turnOrder.length; j++) {
      const id = this.turnOrder[j];
      const p = this.room.state.players.get(id);
      if (this._canTakeTurn(p)) return { nextPlayerId: id, nextPlayerName: p.name };
    }
    return { nextPlayerId: "", nextPlayerName: "" };
  }

  /**
   * A turn goes to a player who can take part now (`isPlayerActive`: never
   * eliminated or a sitting-out returner, whose input the room drops) and
   * whose phone is connected right now: the turn needs their mic, and one
   * handed to a dead socket only runs out its timer.
   */
  private _canTakeTurn(p: PlayerState | undefined): p is PlayerState {
    return !!p && p.isConnected && this.isPlayerActive(p);
  }

  private _playerName(id: string): string {
    return this.room.state.players.get(id)?.name ?? "Unknown";
  }

  /** True when the turn's player has left the game (dropped, or no longer active). */
  private _currentTurnPlayerGone(): boolean {
    return !this.isPlayerActive(this.room.state.players.get(this.currentPlayerId));
  }

  /** A player who was offline when their turn came round: no row, but say so. */
  private _skipTurn(turnIndex: number, playerId: string): void {
    if (!this.skippedTurnIds.includes(playerId)) this.skippedTurnIds.push(playerId);
    this.broadcast("sound_turn_complete", {
      playerId,
      playerName: this._playerName(playerId),
      turnIndex,
      submitted: false,
      skipped: true,
      ...this._nextAfter(turnIndex),
    });
  }

  /** Close the current turn: placeholder attempt for a no-show, then notify. */
  private _finishTurn(turnIndex: number): void {
    this.stage = "turn_complete";
    this._clearSubmissionTimeout();
    this.turnResolve = null;
    this.currentReviewing = false;
    const playerId = this.currentPlayerId;
    const player = this.room.state.players.get(playerId);
    // Only players still in the room get a (0-point) "no recording" row —
    // never a phantom row under a stale or dropped id (G06-2).
    if (player && !this.attempts.has(playerId)) {
      this.attempts.set(playerId, {
        playerId,
        playerName: player.name,
        audioBase64: "",
        envelope: [],
        brightness: null,
        durationSecs: 0,
        similarityScore: 0,
        match: null,
        retries: this.currentRetries,
        submittedAt: Date.now(),
      });
    }
    if (!this.completedTurnIds.includes(playerId)) this.completedTurnIds.push(playerId);
    this.broadcast("sound_turn_complete", {
      playerId,
      playerName: player?.name ?? "Unknown",
      turnIndex,
      submitted: (this.attempts.get(playerId)?.envelope.length ?? 0) > 0,
      skipped: false,
      ...this._nextAfter(turnIndex),
    });
  }

  /**
   * Clamp a validated client-reported duration to what the server observed
   * (G06-3): never longer than the recording window, nor than the time since
   * the window opened.
   */
  private _boundedDurationSecs(reportedSecs: number): number {
    const windowSecs = this.recordingMs / 1000;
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
    const reviewDurationMs = this.scaleTimerMs(REVIEW_DURATION_MS);
    const timeoutMs = this.recordingMs + reviewDurationMs;
    this.recordStartedAt = Date.now();
    this.lastLevelRelayAt = 0;
    this._armSubmissionTimeout(timeoutMs);
    this.send(this.currentPlayerId, "sound_record_start", {
      durationMs: this.recordingMs,
      maxRetries: MAX_RETRIES,
      retriesUsed: this.currentRetries,
      reviewDurationMs,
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

  // ── Scoring ───────────────────────────────────────────────────────────────

  /**
   * Score every attempt against the round's target (`envelopeScore.ts`).
   * Never throws (G06-1): an attempt that fails analysis scores 0 instead of
   * rejecting the async `runRound` and wedging the room.
   */
  private _computeScores(): void {
    this.pendingScores.clear();

    let bestScore = 0;
    const bestPlayerIds: string[] = [];

    for (const attempt of this.attempts.values()) {
      if (!Array.isArray(attempt.envelope) || attempt.envelope.length === 0) {
        // G06-5: no take → no similarity and no participation bonus.
        attempt.similarityScore = 0;
        attempt.match = null;
        this.pendingScores.set(attempt.playerId, 0);
        continue;
      }

      let match: EnvelopeMatch | null = null;
      try {
        match = matchEnvelope(this.currentTarget.envelope, attempt.envelope, {
          target: this.currentTarget.brightness,
          take: attempt.brightness,
        });
      } catch (err) {
        console.error("[SoundReplication] envelope analysis failed:", err);
        match = null;
      }
      const similarity = match && Number.isFinite(match.score) ? match.score : 0;
      attempt.match = match;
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

      // A silent / flat take is not participation (G06-3/5).
      const audible = !!match && match.hint !== "silent" && match.hint !== "flat";
      const points = (audible ? PARTICIPATION_BONUS : 0) + attempt.similarityScore * POINTS_PER_SIMILARITY;
      this.pendingScores.set(attempt.playerId, points);
    }

    // Award best match bonus to ALL tied top scorers (shared, like S45/S58).
    for (const pid of bestPlayerIds) {
      if (!pid) continue;
      const current = this.pendingScores.get(pid) ?? 0;
      this.pendingScores.set(pid, current + BEST_MATCH_BONUS);
    }
  }

  private _revealPayload(
    attempt: PlayerAttempt,
    at: { revealIndex: number; isLast: boolean; rank: number; totalPlayers: number; playTake: boolean },
  ): RevealPayload {
    const match = attempt.match;
    const hasAudio = attempt.audioBase64.length > 0;
    // Play from the start of the take to just after the matched part — the
    // part that was scored — never the whole 6 s window of room noise.
    let playToMs = 0;
    if (at.playTake && hasAudio && match) {
      const endSecs = Math.min(attempt.durationSecs, match.matchEndSec + 0.5);
      playToMs = Math.round(Math.min(REVEAL_AUDIO_MAX_MS, Math.max(600, endSecs * 1000)));
    }
    const revealMs = playToMs > 0
      ? Math.min(RESULT_REVEAL_MAX_MS, Math.max(RESULT_REVEAL_MS, REVEAL_AUDIO_AT_MS + playToMs + 2_600))
      : RESULT_REVEAL_MS;
    const countUpAtMs = playToMs > 0 ? REVEAL_AUDIO_AT_MS + playToMs + 200 : 1_400;
    const pct = (v: number | undefined) => Math.round(Math.min(1, Math.max(0, v ?? 0)) * 100);

    return {
      playerId: attempt.playerId,
      playerName: attempt.playerName,
      similarityScore: attempt.similarityScore,
      points: this.pendingScores.get(attempt.playerId) ?? 0,
      rank: at.rank,
      totalPlayers: at.totalPlayers,
      hasAudio,
      revealIndex: at.revealIndex,
      isLast: at.isLast,
      revealMs,
      playToMs,
      countUpAtMs,
      targetLabel: this.currentTarget.label,
      targetCurve: match?.targetCurve ?? [],
      takeCurve: match?.takeCurve ?? [],
      matchStartSec: match?.matchStartSec ?? 0,
      matchEndSec: match?.matchEndSec ?? 0,
      hint: match ? match.hint : "no_take",
      shape: pct(match?.shape),
      timing: pct(match?.timing),
      clean: pct(match?.clean),
      timbre: match && match.timbre !== null ? pct(match.timbre) : -1,
    };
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
