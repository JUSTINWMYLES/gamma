/**
 * server/src/games/registry-19-shave-the-yak/index.ts
 *
 * "Shave The Yak" — 20-second swipe mini-game.
 *
 * Game Rules
 * ──────────
 * • Each player sees a cartoon yak on their phone.
 * • They swipe ON the yak to shave fur; every on-target swipe clears cells of
 *   a pixel mask that tracks how much fur has been removed.
 * • Slipping off the yak mid-swipe is a miss: the yak is shoved (slides and
 *   turns, the way the swipe pushed it) and starts to wobble, and the combo
 *   resets. Left alone it only settles slowly; shaking the phone (or holding
 *   the Steady button when there's no motion sensor) steadies it fast.
 * • At time's up each phone photographs its own shaved yak (a render, not
 *   the camera) and the TV shows the photos with the results.
 * • Shaving without slipping builds a combo: every 2 % in a row adds a level,
 *   up to ×1.05 on the fur you shave (shavedPercent.ts). The score is mainly
 *   the % shaved.
 * • After 20 s the round ends: a ~3.5 s "time's up" reveal (rank, place,
 *   score) while the phase is still in_round, then round_end.
 * • The yak has two fur shells — body and head — each a full UV texture on
 *   the phone. The server keeps one mask per shell (the head at half
 *   resolution) and weighs every cell by the fur surface it covers, with
 *   cells buried inside other parts worth nothing (furWeights.ts), so 100 %
 *   is reachable.
 *
 * Swipe protocol (client → server)
 * ─────────────────────────────────
 * {
 *   action  : "swipe",
 *   strokeId: number   — constant for one finger-down gesture; combo and hits
 *                        count once per stroke, not once per message (G19-1)
 *   part    : "body" | "head" — which fur shell the points are on (G19-3)
 *   points  : number[] — flattened [x0,y0, x1,y1, …] polyline (2–32 points)
 *                        in yak-canvas coordinates (0–YAK_W, 0–YAK_H). The
 *                        phone batches its per-frame samples into ≤ 20 msg/s
 *                        so 90–120 Hz displays stay under the room's 60 msg/s
 *                        limit (G19-1).
 *   x1,y1,x2,y2        — legacy single-segment form (still accepted)
 *   onTarget: boolean  — true while the stroke is on the fur
 * }
 * A miss (onTarget false) carries two points in VIEWPORT space scaled to
 * YAK_W × YAK_H (0,0 = top-left of the phone's 3D view): where the finger
 * last was on the fur, and where it left the yak. The viewport centre is the
 * yak's centre, so (start − centre) × (end − start) is the push's torque.
 *
 * { action: "steady" } — one jolt: a shake peak (devicemotion) or a tick of
 *                        the Steady button. Jolts closer than
 *                        STEADY_MIN_INTERVAL_MS count once.
 * { action: "yak_photo", image } — during the reveal only, once per round:
 *                        a small JPEG/WebP/PNG data URL of the phone's own
 *                        shaved yak, relayed to the displays.
 *
 * Messages (server → clients)
 * ───────────────────────────
 * "yak_round_start"    { round, participantIds, bracket, rules } → everyone;
 *                      phones not in participantIds sit the round out (G19-2).
 *                      `rules` = rank ladder + combo constants (one source)
 * "shave_update"       HUD stats (%, rank, score, combo, multiplier) + yak
 *                      pose → the swiping phone
 * "yak_nudge"          { dx, dy, dRotation, yakOffsetX, yakOffsetY, yakRotation,
 *                        wobble, unsteady, combo, comboMax, multiplier,
 *                        misses } → the swiping phone. Pose values (and
 *                      wobble / unsteady) are ABSOLUTE at send time and decay
 *                      toward 0 with time constant rules.poseRecoverMs
 * "yak_steady"         { yakOffsetX, yakOffsetY, yakRotation, wobble,
 *                        unsteady, steadied, steadies } → the shaking phone,
 *                      after each accepted jolt (steadied = back to calm)
 * "yak_mask_sync"      { body, head } run-length masks → a phone that
 *                      refreshed mid-round, so its yak shows what it shaved
 * "shave_progress_all" { players } every 500 ms while dirty → displays only
 * "yak_round_over"     { round, practice, players[] (by place) } → everyone,
 *                      when the timer ends; the phase stays in_round for
 *                      REVEAL_HOLD_MS so phones and TV can show the result
 * "yak_photo"          { playerId, image } → displays only, during the reveal
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, type Finisher } from "../../utils/bracket";
import { pickTopN } from "../../utils/ranking";
import { stringSeed } from "../../utils/rng";
import {
  createFullMask,
  applySwipe,
  assignRank,
  comboLevel,
  comboMultiplier,
  computeShavedPercentFromCounts,
  computeScore,
  streakBonusPoints,
  COMBO_BONUS_PER_LEVEL,
  COMBO_MAX_LEVEL,
  COMBO_STEP_PERCENT,
  RANK_THRESHOLDS,
  SHAVE_RADIUS,
  YakMask,
  type Rank,
} from "./shavedPercent";
import { getFurWeights } from "./furWeights";

// ── Constants ──────────────────────────────────────────────────────────────

/** Default round duration (seconds) — matches the spec. */
const DEFAULT_ROUND_TIME_SECS = 20;

/** Yak canvas size (virtual pixels) — clients render to this coordinate space. */
export const YAK_W = 300;
export const YAK_H = 280;

/** How far one miss shoves the yak (viewport px in YAK_W × YAK_H space). */
export const NUDGE_PX = 30;
/** How far one miss turns the yak (radians of yaw). */
export const NUDGE_ROT = 0.2;
/** The shove never takes the yak further than this from the centre. */
export const MAX_OFFSET_PX = 90;
export const MAX_ROTATION = 0.7;
/**
 * P1: a shove is a setback, not a new normal — the pose (and the wobble)
 * decay back to the centre with this time constant (≈ 63 % recovered after
 * it, 95 % after 3×). It is slow on purpose: shaking the phone is the quick
 * way to steady the yak. The phone and the TV run the same decay between
 * messages.
 */
export const POSE_RECOVER_MS = 6000;
/**
 * Shake to steady (the design's optional accelerometer mechanic). A slip
 * rattles the yak: on the phone it teeters on its hooves in proportion to
 * `wobble` (0–1), which makes the next swipe easier to slip off.
 */
export const WOBBLE_PER_MISS = 0.45;
/**
 * One jolt (a shake peak, or a tick of the Steady button) keeps this share
 * of the shove and turn and takes STEADY_WOBBLE_STEP off the wobble. A slip
 * takes about three jolts to undo, a fully rattled yak four or five.
 */
export const STEADY_POSE_KEEP = 0.5;
export const STEADY_WOBBLE_STEP = 0.3;
/** Jolts closer together than this count once (a hard shake makes ~5–8 a second). */
export const STEADY_MIN_INTERVAL_MS = 90;
/**
 * The yak counts as steady below this much unsteadiness (the larger of the
 * wobble, the shove as a share of MAX_OFFSET_PX and the turn as a share of
 * MAX_ROTATION). A jolt that gets it there snaps it back to the centre.
 */
export const STEADY_EPSILON = 0.06;
/** Photo finish: the longest image data URL accepted (a ~240×180 JPEG is ~12–20 k). */
export const PHOTO_MAX_CHARS = 60_000;
const PHOTO_DATA_URL = /^data:image\/(?:jpeg|webp|png);base64,[A-Za-z0-9+/]+={0,2}$/;
/** P4: how long the "time's up" reveal holds in_round before round_end. */
// Long enough for the phones' photo finish (taken ~0.5 s in) to stay up ~4 s.
export const REVEAL_HOLD_MS = 5000;
/** Head fur mask resolution relative to the body (G19-3). */
const HEAD_SCALE = 0.5;
/** Max points accepted in one batched swipe message. */
const MAX_PATH_POINTS = 32;
/**
 * Consecutive points further apart than this (yak px) are not shaved: on a
 * sphere's UV texture that's a seam wrap (u 0.99 → 0.01), not a real stroke.
 */
const MAX_SEGMENT_PX = 150;

type YakPart = "body" | "head";

interface Point {
  x: number;
  y: number;
}

// ── Per-player round state ──────────────────────────────────────────────────

interface PlayerRound {
  /** Body fur shell (full YAK_W × YAK_H UV texture). */
  mask: YakMask;
  /** Head fur shell (half-resolution UV texture). */
  headMask: YakMask;
  /** Summed fur weight shaved on each shell (furWeights.ts). */
  shavedWeight: number;
  headShavedWeight: number;
  hits: number;
  misses: number;
  /** % shaved since the last miss (drives the combo level). */
  streakPercent: number;
  /** Current combo level (0 … COMBO_MAX_LEVEL). */
  combo: number;
  comboMax: number;
  /** Combo bonus points earned so far (added to % × 10). */
  bonusPoints: number;
  /** strokeId of the last swipe message (null = legacy message, no id). */
  lastStrokeId: number | null;
  /** Stable per-player colour slot for the TV (G19-3: not the sort order). */
  slot: number;
  /** Yak shove (viewport px), yaw (radians) and wobble (0–1) as of `poseAt`. */
  yakOffsetX: number;
  yakOffsetY: number;
  yakRotation: number;
  wobble: number;
  /** Date.now() the pose above was set; it decays from there. */
  poseAt: number;
  /** Date.now() of the last accepted steady jolt. */
  lastSteadyAt: number;
  /** How many times this player shook the yak back to calm. */
  steadies: number;
}

/** Shared rules, sent once per round so no client keeps its own copy. */
interface YakRules {
  ranks: readonly { rank: Rank; min: number }[];
  comboCap: number;
  comboStepPercent: number;
  bonusPerLevel: number;
  poseRecoverMs: number;
  /** Shake to steady: below this unsteadiness the yak is calm. */
  steadyEpsilon: number;
  /** Shake to steady: jolts closer than this count once. */
  steadyMinIntervalMs: number;
}

/** Snapshot of the current round's line-up, replayed on resync. */
interface YakRoundStart {
  round: number;
  participantIds: string[];
  bracket: { wave: number; totalWaves: number } | null;
  rules: YakRules;
}

/** One player's line in the end-of-round reveal. */
interface YakRoundResult {
  playerId: string;
  playerName: string;
  slot: number;
  shavedPercent: number;
  rank: Rank;
  /** This round's points (banked unless it was the practice round). */
  score: number;
  comboMax: number;
  hits: number;
  misses: number;
  /** 1-based, ties share a place. */
  place: number;
}

interface YakRoundOver {
  round: number;
  practice: boolean;
  players: YakRoundResult[];
}

const RULES: YakRules = {
  ranks: RANK_THRESHOLDS,
  comboCap: COMBO_MAX_LEVEL,
  comboStepPercent: COMBO_STEP_PERCENT,
  bonusPerLevel: COMBO_BONUS_PER_LEVEL,
  poseRecoverMs: POSE_RECOVER_MS,
  steadyEpsilon: STEADY_EPSILON,
  steadyMinIntervalMs: STEADY_MIN_INTERVAL_MS,
};

// ── Game class ──────────────────────────────────────────────────────────────

export default class ShaveYakGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = true;
  static override bracketCapable = true;
  /** Advertised 1–16 players; solo play is supported in normal mode, and the
   * 1v1 bracket path self-guards at ≥2 entrants (onLoad). */
  static override minPlayers = 1;
  static override maxPlayers = 16;
  static override defaultRoundCount = 1;
  static override minRounds = 1;
  static override maxRounds = 3;
  // M15: rounds are designed to be ~20s (DEFAULT_ROUND_TIME_SECS) but the
  // GameConfig default of 60s was used because this was never set.
  static override defaultTimeLimitSecs = 20;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  private playerRounds = new Map<string, PlayerRound>();
  private roundResolve: (() => void) | null = null;
  private roundTimer: ReturnType<typeof setTimeout> | null = null;
  /** Interval that broadcasts all-player progress to view_screen clients. */
  private progressInterval: ReturnType<typeof setInterval> | null = null;
  /** True when the next progress snapshot differs from the last broadcast. */
  private progressDirty = false;

  /** Seed for bracket randomization. */
  private bracketSeed = 0;

  /**
   * G19-2: in bracket mode, the current wave's heat players. Only they get a
   * yak (and bank points); bye/eliminated players sit the wave out.
   */
  private waveParticipants: Set<string> | null = null;
  private waveInfo: { wave: number; totalWaves: number } | null = null;
  /** Line-up of the round in progress (null between rounds). */
  private roundStart: YakRoundStart | null = null;
  /** True from runRound's start until the round timer fires. */
  private roundLive = false;
  /** P4: the reveal being shown (set when the timer fires, until the next round). */
  private roundOver: YakRoundOver | null = null;
  /** Photo finish: each player's shaved-yak photo this round (reveal only). */
  private photos = new Map<string, string>();
  /**
   * G19-3: each player's colour slot for this game, given in roster order the
   * first time they are seen and never reused, so a player who drops out
   * doesn't shift everyone after them, and one who comes back keeps theirs.
   */
  private colourSlots = new Map<string, number>();

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
    // Build the fur weight tables now (~0.1 s, once per process) rather than
    // on the first swipe of the first round.
    this._weights();

    // S53: deterministic per-session bracket seed (room code) instead of
    // Date.now(), so bracket draws are reproducible/auditable.
    this.bracketSeed = stringSeed(`${this.seedPrefix}:bracket`);

    // If bracket mode, build the fixed-tree bracket (§3.5)
    if (this.room.state.gameConfig.matchMode === "1v1_bracket") {
      const playerIds = [...this.room.state.players.values()]
        .filter((p) => this.isPlayerActive(p))
        .map((p) => p.id);
      if (playerIds.length >= 2) {
        const bracket = buildFixedBracket(playerIds, this.bracketSeed);
        this.room.state.bracket = bracket;
      }
    }
  }

  /**
   * Override runRounds for bracket mode: drive the fixed-tree wave runner.
   * All players in the current wave play simultaneously; after scoring, each
   * heat is resolved by shaved-percentage ranking via `resolveHeatFixed`.
   */
  protected override async runRounds(): Promise<void> {
    if (this.room.state.gameConfig.matchMode !== "1v1_bracket") {
      return super.runRounds();
    }

    const bracket = this.room.state.bracket;
    if (!bracket || bracket.totalWaves <= 0) return;

    if (this.hasPracticeRound()) {
      await this._runBracketPracticeRound();
    }

    this.broadcast("bracket_init", {
      totalPlayers: [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p)).length,
      totalWaves: bracket.totalWaves,
    });

    await this.runBracketWaves({
      runWave: async (waveIndex, heats) => {
        const waveRoundNum = waveIndex + 1;
        // G19-2: only this wave's heat players shave and bank points.
        const participants = new Set<string>();
        for (const h of heats) for (const id of h.playerIds) if (id) participants.add(id);
        this.waveParticipants = participants;
        this.waveInfo = { wave: waveIndex + 1, totalWaves: bracket.totalWaves };
        try {
          await this.runRound(waveRoundNum);
        } finally {
          this.waveParticipants = null;
          this.waveInfo = null;
        }
        this.scoreRound(waveRoundNum);

        const finishersByHeat = new Map<string, Finisher[]>();
        for (const h of heats) {
          const heatPlayerIds = [...h.playerIds].filter((id): id is string => !!id);
          const finishers: Finisher[] = heatPlayerIds.map((pid) => {
            const pr = this.playerRounds.get(pid);
            const pct = pr ? this._computeLiveShavedPercent(pr) : 0;
            return { playerId: pid, score: pct }; // higher shave % is better
          });
          finishersByHeat.set(h.id, finishers);
        }
        return finishersByHeat;
      },
      onChampion: (championId) => {
        // Award the champion a bonus via the existing score helper.
        const champ = this.room.state.players.get(championId);
        if (champ) champ.score += 200;
      },
    });

    this.room.state.isPracticeRound = false;
    this.setPhase("scoreboard");
    await this.delay(6000);
  }

  protected override async runRound(round: number): Promise<void> {
    this.playerRounds.clear();
    this.roundOver = null;
    this.photos.clear();
    this._clearProgressInterval();
    if (this.roundTimer) {
      clearTimeout(this.roundTimer);
      this.roundTimer = null;
    }
    this.progressDirty = true;

    // Initialise fresh fur masks for each player in this round. The colour
    // slot is fixed per player for the game (`colourSlots`), so it stays the
    // same across rounds and bracket waves and doesn't follow the TV's sort.
    for (const p of this.room.state.players.values()) {
      const slot = this._colourSlot(p.id);
      if (!this.isPlayerActive(p)) continue;
      if (this.waveParticipants && !this.waveParticipants.has(p.id)) continue;
      this.playerRounds.set(p.id, this._newPlayerRound(slot));
    }

    this.roundStart = {
      round,
      participantIds: [...this.playerRounds.keys()],
      bracket: this.waveInfo ? { ...this.waveInfo } : null,
      rules: RULES,
    };
    this.roundLive = true;
    this.broadcast("yak_round_start", this.roundStart);

    const timeSecs = this.room.state.gameConfig.timeLimitSecs ?? DEFAULT_ROUND_TIME_SECS;
    // Bracket mode drives waves via runRound() directly, bypassing
    // _runConfiguredRound (which normally mirrors timeLimitSecs into
    // roundDurationSecs). Mirror it here or the TV/phone countdown renders the
    // stale 60s RoomState default while the round actually ends at `timeSecs`.
    this.room.state.roundDurationSecs = timeSecs;

    // Broadcast all-player shave progress to view_screen clients every 500ms
    this.progressInterval = setInterval(() => {
      this._broadcastProgress();
    }, 500);

    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;
      this.roundTimer = setTimeout(() => this._endRound(), timeSecs * 1000);
    });

    // P4: time's up. Hold in_round so every phone can stamp its rank and
    // spin its shaved yak, and the TV can stamp the ranks, before round_end.
    this.roundOver = this._roundOverPayload(round);
    this.broadcast("yak_round_over", this.roundOver);
    await this.delay(REVEAL_HOLD_MS);
  }

  protected override scoreRound(_round: number): void {
    // Only players who had a yak this round (in bracket mode: this wave's heat
    // players) bank points. GX-11: the old `round_result` broadcast is gone —
    // no client listened to it (the round_end/scoreboard screens read scores
    // from state).
    for (const [playerId, pr] of this.playerRounds) {
      const player = this.room.state.players.get(playerId);
      if (player) player.score += this._roundScore(pr);
    }
  }

  private async _runBracketPracticeRound(): Promise<void> {
    this.room.state.currentRound = 0;
    this.room.state.isPracticeRound = true;

    this.setPhase("countdown");
    await this.delay(3000);

    this.setPhase("in_round");
    this.room.state.phaseStartedAt = Date.now();
    await this.delay(500);

    await this.runRound(1);

    this.setPhase("round_end");
    await this.delay(4000);

    this.room.state.isPracticeRound = false;
  }

  override handleInput(client: Client, data: unknown): void {
    if (this.room.state.phase !== "in_round") return;
    if (!data || typeof data !== "object") return;
    const input = data as Record<string, unknown>;

    // The photo finish arrives during the reveal, after the round stopped.
    if (input.action === "yak_photo") {
      this._handlePhoto(client, input.image);
      return;
    }
    if (!this.roundLive) return;

    const pr = this.playerRounds.get(client.sessionId);
    if (!pr) return;

    if (input.action === "steady") {
      this._handleSteady(client, pr);
      return;
    }
    if (input.action !== "swipe") return;

    const points = this._parsePoints(input);
    if (!points) return;
    const part: YakPart = input.part === "head" ? "head" : "body";
    const strokeId =
      typeof input.strokeId === "number" && Number.isFinite(input.strokeId) ? input.strokeId : null;
    const first = points[0];
    const last = points[points.length - 1];

    const inBounds = points.every((p) => p.x >= 0 && p.x <= YAK_W && p.y >= 0 && p.y <= YAK_H);
    if (input.onTarget !== true || !inBounds) {
      // Off-target (or claimed on-target but out of bounds) → miss.
      pr.lastStrokeId = strokeId;
      this._handleMiss(client, pr, first.x, first.y, last.x, last.y);
      return;
    }

    // G19-3: shave the shell the phone actually erased (head is half-res).
    // P3: each cell is worth the fur surface it covers; buried cells nothing.
    const scale = part === "head" ? HEAD_SCALE : 1;
    const mask = part === "head" ? pr.headMask : pr.mask;
    const weights = this._weights()[part].weights;
    const before = this._rawShavedPercent(pr);
    const shellTotal = this._weights()[part].total;
    const shavedSoFar = part === "head" ? pr.headShavedWeight : pr.shavedWeight;
    let newlyShaved = 0;
    // Perf: a fully shaved shell has nothing left to shave.
    for (let i = 1; i < points.length && shavedSoFar < shellTotal; i++) {
      const a = points[i - 1];
      const b = points[i];
      if (Math.hypot(b.x - a.x, b.y - a.y) > MAX_SEGMENT_PX) continue;
      newlyShaved += applySwipe(
        mask,
        { x: a.x * scale, y: a.y * scale },
        { x: b.x * scale, y: b.y * scale },
        SHAVE_RADIUS * scale,
        weights,
      );
    }
    if (part === "head") {
      pr.headShavedWeight = Math.min(this._weights().head.total, pr.headShavedWeight + newlyShaved);
    } else {
      pr.shavedWeight = Math.min(this._weights().body.total, pr.shavedWeight + newlyShaved);
    }

    // P2: the combo is a streak of fur shaved without slipping off — strokes
    // don't count, so a long scrub builds it as fast as many flicks.
    const gained = this._rawShavedPercent(pr) - before;
    if (gained > 0) {
      pr.bonusPoints += streakBonusPoints(pr.streakPercent, pr.streakPercent + gained);
      pr.streakPercent += gained;
      pr.combo = comboLevel(pr.streakPercent);
      pr.comboMax = Math.max(pr.comboMax, pr.combo);
    }

    // G19-1: one stroke = one hit, however many messages (or frames) it spans.
    if (strokeId === null || strokeId !== pr.lastStrokeId) {
      pr.lastStrokeId = strokeId;
      pr.hits++;
    }
    // Perf: the TV board shows % shaved, score and combo (hits are not on
    // it), and those only move when fur came off.
    if (newlyShaved > 0) this.progressDirty = true;

    // Send live shave percentage update to the individual player
    client.send("shave_update", this._shaveUpdatePayload(pr));
  }

  override teardown(): void {
    super.teardown();
    this._clearProgressInterval();
    if (this.roundTimer) {
      clearTimeout(this.roundTimer);
      this.roundTimer = null;
    }
    this.progressDirty = false;
    this.playerRounds.clear();
    this.waveParticipants = null;
    this.waveInfo = null;
    this.roundStart = null;
    this.roundLive = false;
    this.roundOver = null;
    this.photos.clear();
  }

  private _colourSlot(id: string): number {
    let slot = this.colourSlots.get(id);
    if (slot === undefined) {
      slot = this.colourSlots.size; // entries are only ever moved, never removed
      this.colourSlots.set(id, slot);
    }
    return slot;
  }

  private _moveColourSlot(oldId: string, newId: string): void {
    const slot = this.colourSlots.get(oldId);
    if (slot === undefined || this.colourSlots.has(newId)) return;
    this.colourSlots.delete(oldId);
    this.colourSlots.set(newId, slot);
  }

  /** RES-02: back after a drop, under a new id: same colour as before. */
  override onPlayerReturned(previousId: string, newId: string): void {
    this._moveColourSlot(previousId, newId);
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    this._moveColourSlot(oldId, newId);
    // Migrate per-player round state and bracket entries so a page refresh
    // mid-round keeps the player's swipes/progress and bracket placement (S52).
    // Without this, playerRounds was keyed by the old id → the player couldn't
    // swipe and scoreRound read a stale map, losing their points.
    if (this.playerRounds.has(oldId)) {
      const pr = this.playerRounds.get(oldId)!;
      this.playerRounds.delete(oldId);
      this.playerRounds.set(newId, pr);
    }
    // GX-08: the wave line-up and the cached round-start snapshot too.
    if (this.waveParticipants?.delete(oldId)) this.waveParticipants.add(newId);
    if (this.roundStart) {
      this.roundStart.participantIds = this.roundStart.participantIds.map((id) =>
        id === oldId ? newId : id,
      );
    }
    if (this.roundOver) {
      for (const r of this.roundOver.players) if (r.playerId === oldId) r.playerId = newId;
    }
    const photo = this.photos.get(oldId);
    if (photo !== undefined) {
      this.photos.delete(oldId);
      this.photos.set(newId, photo);
    }
    this._replaceBracketPlayerId(oldId, newId);
  }

  /**
   * Resync snapshot (idempotent). Phones get the round line-up (so a sitting-
   * out player sees the right screen), their HUD stats and yak pose, and P8
   * their shaved masks so the refreshed yak shows what they already shaved.
   * GX-02: displays get the line-up and the all-player progress board.
   * During the P4 reveal hold everyone gets the result instead (displays the
   * board first — the reveal stamps its columns — and the photos so far).
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || !this.roundStart) return;
    if (!this.roundLive && !this.roundOver) return;
    client.send("yak_round_start", this.roundStart);
    const isDisplay = this.isViewScreenClient(client);
    const pr = isDisplay ? undefined : this.playerRounds.get(client.sessionId);
    if (!this.roundLive && this.roundOver) {
      // During the reveal: the result (and the shaved yak to spin around).
      if (pr) this._sendMaskSync(client, pr);
      if (isDisplay) client.send("shave_progress_all", this._progressSnapshot());
      client.send("yak_round_over", this.roundOver);
      if (isDisplay) {
        for (const [playerId, image] of this.photos) client.send("yak_photo", { playerId, image });
      }
      return;
    }
    if (isDisplay) {
      client.send("shave_progress_all", this._progressSnapshot());
      return;
    }
    if (!pr) return;
    client.send("shave_update", this._shaveUpdatePayload(pr));
    this._sendMaskSync(client, pr);
  }

  /** P8: the shaved masks, so a refreshed phone's yak shows them again. */
  private _sendMaskSync(client: Client, pr: PlayerRound): void {
    if (pr.shavedWeight <= 0 && pr.headShavedWeight <= 0) return;
    client.send("yak_mask_sync", {
      bodyWidth: pr.mask.width,
      headWidth: pr.headMask.width,
      body: encodeMaskRuns(pr.mask),
      head: encodeMaskRuns(pr.headMask),
    });
  }

  /** Remap a player's sessionId across all bracket heats/advancers. */
  private _replaceBracketPlayerId(oldId: string, newId: string): void {
    const bracket = this.room.state.bracket;
    if (!bracket) return;
    for (const round of bracket.rounds) {
      for (const heat of round.heats) {
        for (let i = 0; i < heat.playerIds.length; i++) {
          if (heat.playerIds[i] === oldId) heat.playerIds[i] = newId;
        }
        for (let i = 0; i < heat.advancingIds.length; i++) {
          if (heat.advancingIds[i] === oldId) heat.advancingIds[i] = newId;
        }
      }
    }
  }

  // ── Helpers ────────────────────────────────────────────────────────────────

  private _newPlayerRound(slot: number): PlayerRound {
    return {
      mask: createFullMask(YAK_W, YAK_H),
      headMask: createFullMask(Math.round(YAK_W * HEAD_SCALE), Math.round(YAK_H * HEAD_SCALE)),
      shavedWeight: 0,
      headShavedWeight: 0,
      hits: 0,
      misses: 0,
      streakPercent: 0,
      combo: 0,
      comboMax: 0,
      bonusPoints: 0,
      lastStrokeId: null,
      slot,
      yakOffsetX: 0,
      yakOffsetY: 0,
      yakRotation: 0,
      wobble: 0,
      poseAt: Date.now(),
      lastSteadyAt: -Infinity,
      steadies: 0,
    };
  }

  /** The (cached) fur weight tables for this game's mask sizes. */
  private _weights() {
    return getFurWeights(
      YAK_W,
      YAK_H,
      Math.round(YAK_W * HEAD_SCALE),
      Math.round(YAK_H * HEAD_SCALE),
    );
  }

  /**
   * Untrusted input → polyline. Accepts `points` (flattened x,y pairs, 2 to
   * MAX_PATH_POINTS points) or the legacy x1/y1/x2/y2 segment.
   */
  private _parsePoints(input: Record<string, unknown>): Point[] | null {
    const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
    if (input.points !== undefined) {
      const raw = input.points;
      if (!Array.isArray(raw) || raw.length < 4 || raw.length % 2 !== 0) return null;
      if (raw.length > MAX_PATH_POINTS * 2) return null;
      const pts: Point[] = [];
      for (let i = 0; i < raw.length; i += 2) {
        const x: unknown = raw[i];
        const y: unknown = raw[i + 1];
        if (!isNum(x) || !isNum(y)) return null;
        pts.push({ x, y });
      }
      return pts;
    }
    const { x1, y1, x2, y2 } = input;
    if (!isNum(x1) || !isNum(y1) || !isNum(x2) || !isNum(y2)) return null;
    return [
      { x: x1, y: y1 },
      { x: x2, y: y2 },
    ];
  }

  private _shaveUpdatePayload(pr: PlayerRound) {
    const pct = this._computeLiveShavedPercent(pr);
    this._decayPose(pr, Date.now());
    return {
      shavedPercent: pct,
      rank: assignRank(pct),
      score: computeScore(pct, pr.bonusPoints),
      combo: pr.combo,
      comboMax: pr.comboMax,
      multiplier: comboMultiplier(pr.combo),
      ...this._posePayload(pr),
    };
  }

  /** The yak's pose as of now (absolute; clients decay it from here). */
  private _posePayload(pr: PlayerRound) {
    return {
      yakOffsetX: pr.yakOffsetX,
      yakOffsetY: pr.yakOffsetY,
      yakRotation: pr.yakRotation,
      wobble: pr.wobble,
      unsteady: unsteadiness(pr),
    };
  }

  /** This round's points for one player. */
  private _roundScore(pr: PlayerRound): number {
    return computeScore(this._computeLiveShavedPercent(pr), pr.bonusPoints);
  }

  /**
   * Pick exactly `advanceCount` advancers from a heat, breaking ties at the cut
   * deterministically with the bracket seed (S58: previously iteration order
   * silently decided who advanced among tied shave %).
   */
  private _pickHeatAdvancers(
    heatId: string,
    playerIds: string[],
    advanceCount: number,
  ): string[] {
    const pctByPlayer = new Map<string, number>();
    for (const pid of playerIds) {
      const pr = this.playerRounds.get(pid);
      pctByPlayer.set(pid, pr ? this._computeLiveShavedPercent(pr) : 0);
    }
    // Seed the tiebreak from the bracket seed + heat id so different heats
    // break ties independently but reproducibly.
    const seed = this.bracketSeed + stringSeed(heatId);
    return pickTopN(
      playerIds,
      (pid) => pctByPlayer.get(pid) ?? 0,
      advanceCount,
      seed,
    );
  }

  /**
   * P1: a miss shoves the yak. (x1,y1) is where the finger last was on the
   * fur and (x2,y2) where it left the yak, both in viewport space scaled to
   * YAK_W × YAK_H with the yak's centre in the middle.
   *  • It slides `NUDGE_PX` along the swipe (the phone maps screen-right to
   *    the camera's right and screen-down to "toward the camera" on the
   *    ground, so the yak skids across the grass).
   *  • It turns by the push's torque, (start − centre) × direction, read like
   *    a turntable seen from above: a clockwise push on screen turns the yak
   *    clockwise (negative yaw). A push straight out from the centre has no
   *    torque; it turns a little the way it was pushed sideways.
   *  • It starts to wobble (WOBBLE_PER_MISS, up to 1): the phone makes it
   *    teeter, so the next swipe slips more easily until it is steadied.
   *  • The pose drifts back slowly (POSE_RECOVER_MS) — shaking the phone
   *    steadies it fast (_handleSteady) — so a miss is a setback.
   */
  private _handleMiss(
    client: Client,
    pr: PlayerRound,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
  ): void {
    pr.misses++;
    pr.combo = 0; // reset combo on miss
    pr.streakPercent = 0;
    this.progressDirty = true;

    const sdx = x2 - x1;
    const sdy = y2 - y1;
    const len = Math.hypot(sdx, sdy);
    const rx = x1 - YAK_W / 2;
    const ry = y1 - YAK_H / 2;
    const rLen = Math.hypot(rx, ry);

    let ndx = 0;
    let ndy = 0;
    let rot = 0;
    if (len > 0) {
      ndx = (sdx / len) * NUDGE_PX;
      ndy = (sdy / len) * NUDGE_PX;
      const torque = rLen > 0 ? (rx * sdy - ry * sdx) / (rLen * len) : 0; // sin of the angle
      if (Math.abs(torque) >= 0.2) rot = torque > 0 ? -NUDGE_ROT : NUDGE_ROT;
      else if (sdx !== 0) rot = (sdx > 0 ? NUDGE_ROT : -NUDGE_ROT) / 2;
    }

    const now = Date.now();
    this._decayPose(pr, now);
    pr.yakOffsetX = clamp(pr.yakOffsetX + ndx, -MAX_OFFSET_PX, MAX_OFFSET_PX);
    pr.yakOffsetY = clamp(pr.yakOffsetY + ndy, -MAX_OFFSET_PX, MAX_OFFSET_PX);
    pr.yakRotation = clamp(pr.yakRotation + rot, -MAX_ROTATION, MAX_ROTATION);
    pr.wobble = Math.min(1, pr.wobble + WOBBLE_PER_MISS);
    pr.poseAt = now;

    // P5: the reset combo rides along, so the phone can show it at once.
    client.send("yak_nudge", {
      dx: ndx,
      dy: ndy,
      dRotation: rot,
      ...this._posePayload(pr),
      combo: pr.combo,
      comboMax: pr.comboMax,
      multiplier: comboMultiplier(pr.combo),
      misses: pr.misses,
    });
  }

  /**
   * Shake to steady: one jolt from the phone (a shake peak, or a tick of the
   * Steady button). It halves what's left of the shove and turn and takes
   * STEADY_WOBBLE_STEP off the wobble; once the yak is calm enough it snaps
   * back to the centre and counts as steadied. Nothing to steady → ignored.
   */
  private _handleSteady(client: Client, pr: PlayerRound): void {
    const now = Date.now();
    if (now - pr.lastSteadyAt < STEADY_MIN_INTERVAL_MS) return;
    this._decayPose(pr, now);
    if (unsteadiness(pr) < STEADY_EPSILON) return;
    pr.lastSteadyAt = now;

    pr.yakOffsetX *= STEADY_POSE_KEEP;
    pr.yakOffsetY *= STEADY_POSE_KEEP;
    pr.yakRotation *= STEADY_POSE_KEEP;
    pr.wobble = Math.max(0, pr.wobble - STEADY_WOBBLE_STEP);
    const steadied = unsteadiness(pr) < STEADY_EPSILON;
    if (steadied) {
      pr.yakOffsetX = 0;
      pr.yakOffsetY = 0;
      pr.yakRotation = 0;
      pr.wobble = 0;
      pr.steadies++;
    }
    this.progressDirty = true;
    client.send("yak_steady", { ...this._posePayload(pr), steadied, steadies: pr.steadies });
  }

  /**
   * Photo finish: a phone's picture of its own shaved yak (rendered from the
   * game's 3D view, never the camera), accepted once per player during the
   * reveal and passed to the displays. Anything that isn't a small base64
   * image data URL is dropped.
   */
  private _handlePhoto(client: Client, image: unknown): void {
    if (this.roundLive || !this.roundOver) return;
    if (!this.playerRounds.has(client.sessionId) || this.photos.has(client.sessionId)) return;
    if (typeof image !== "string" || image.length > PHOTO_MAX_CHARS || !PHOTO_DATA_URL.test(image)) return;
    this.photos.set(client.sessionId, image);
    this.sendToViewScreens("yak_photo", { playerId: client.sessionId, image });
  }

  /** Let the shove recover: decay the stored pose (and wobble) to `now`. */
  private _decayPose(pr: PlayerRound, now: number): void {
    const dt = now - pr.poseAt;
    if (dt <= 0) return;
    const k = Math.exp(-dt / POSE_RECOVER_MS);
    pr.yakOffsetX *= k;
    pr.yakOffsetY *= k;
    pr.yakRotation *= k;
    pr.wobble *= k;
    pr.poseAt = now;
  }

  /** Every in-round player's shaving progress (TV board payload). */
  private _progressSnapshot() {
    const players: {
      playerId: string;
      playerName: string;
      slot: number;
      shavedPercent: number;
      rank: Rank;
      score: number;
      combo: number;
      comboMax: number;
      multiplier: number;
      /** How rattled the yak is now (0–1, decays with rules.poseRecoverMs). */
      unsteady: number;
      /** Times the player shook it back to calm (the TV pops "Steady!"). */
      steadies: number;
    }[] = [];

    const now = Date.now();
    for (const [playerId, pr] of this.playerRounds) {
      const player = this.room.state.players.get(playerId);
      const pct = this._computeLiveShavedPercent(pr);
      this._decayPose(pr, now);
      players.push({
        playerId,
        playerName: player?.name ?? playerId,
        slot: pr.slot,
        shavedPercent: pct,
        rank: assignRank(pct),
        score: computeScore(pct, pr.bonusPoints),
        combo: pr.combo,
        comboMax: pr.comboMax,
        multiplier: comboMultiplier(pr.combo),
        unsteady: Math.round(unsteadiness(pr) * 100) / 100,
        steadies: pr.steadies,
      });
    }
    return { players };
  }

  /**
   * The reveal: every player's result, best first (score, then % shaved;
   * equal results share a place).
   */
  private _roundOverPayload(round: number): YakRoundOver {
    const rows: YakRoundResult[] = [];
    for (const [playerId, pr] of this.playerRounds) {
      const pct = this._computeLiveShavedPercent(pr);
      rows.push({
        playerId,
        playerName: this.room.state.players.get(playerId)?.name ?? playerId,
        slot: pr.slot,
        shavedPercent: pct,
        rank: assignRank(pct),
        score: this._roundScore(pr),
        comboMax: pr.comboMax,
        hits: pr.hits,
        misses: pr.misses,
        place: 0,
      });
    }
    rows.sort((a, b) => b.score - a.score || b.shavedPercent - a.shavedPercent || a.slot - b.slot);
    rows.forEach((r, i) => {
      const prev = rows[i - 1];
      r.place = prev && prev.score === r.score && prev.shavedPercent === r.shavedPercent ? prev.place : i + 1;
    });
    return { round, practice: this.isPracticeRoundNow(), players: rows };
  }

  /** P9: the all-player board is for displays only — phones never read it. */
  private _broadcastProgress(force = false): void {
    if (!force && !this.progressDirty) return;
    this.progressDirty = false;
    // Perf: with no display connected, don't build the snapshot at all.
    if (this.viewScreenSessionIds().size === 0) return;
    this.sendToViewScreens("shave_progress_all", this._progressSnapshot());
  }

  /** Body + head share of the visible fur shaved (P3: weighted, 0–100). */
  private _computeLiveShavedPercent(pr: PlayerRound): number {
    return computeShavedPercentFromCounts(this._totalWeight(), pr.shavedWeight + pr.headShavedWeight);
  }

  /** Unrounded % shaved (for the combo streak's increments). */
  private _rawShavedPercent(pr: PlayerRound): number {
    const total = this._totalWeight();
    if (total <= 0) return 0;
    return (Math.min(total, pr.shavedWeight + pr.headShavedWeight) / total) * 100;
  }

  private _totalWeight(): number {
    const w = this._weights();
    return w.body.total + w.head.total;
  }

  private _clearProgressInterval(): void {
    if (this.progressInterval) {
      clearInterval(this.progressInterval);
      this.progressInterval = null;
    }
  }

  private _endRound(): void {
    this.roundLive = false;
    this._clearProgressInterval();
    // Send one final progress snapshot before resolving
    this._broadcastProgress(true);

    if (this.roundResolve) {
      this.roundResolve();
      this.roundResolve = null;
    }
    this.roundTimer = null;
  }
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

/**
 * How rattled a yak is (0–1): the largest of its wobble, its shove as a share
 * of MAX_OFFSET_PX and its turn as a share of MAX_ROTATION. Every part decays
 * by the same factor, so clients can decay this number directly.
 */
function unsteadiness(pr: Pick<PlayerRound, "yakOffsetX" | "yakOffsetY" | "yakRotation" | "wobble">): number {
  return Math.min(
    1,
    Math.max(
      pr.wobble,
      Math.hypot(pr.yakOffsetX, pr.yakOffsetY) / MAX_OFFSET_PX,
      Math.abs(pr.yakRotation) / MAX_ROTATION,
    ),
  );
}

/**
 * P8: a mask as run lengths, alternating fur / shaved and starting with fur
 * (a leading 0 when the first cell is shaved). A refreshed phone replays the
 * shaved runs onto its fresh fur texture.
 */
export function encodeMaskRuns(mask: YakMask): number[] {
  const runs: number[] = [];
  let current = 1;
  let run = 0;
  for (let i = 0; i < mask.cells.length; i++) {
    if (mask.cells[i] === current) {
      run++;
    } else {
      runs.push(run);
      current = mask.cells[i];
      run = 1;
    }
  }
  runs.push(run);
  return runs;
}
