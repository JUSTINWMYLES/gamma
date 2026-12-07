/**
 * server/src/games/registry-19-shave-the-yak/index.ts
 *
 * "Shave The Yak" — 20-second swipe mini-game.
 *
 * Game Rules
 * ──────────
 * • Each player sees a cartoon yak on their phone.
 * • They swipe ON the yak to shave fur; every on-target swipe increments a
 *   pixel mask that tracks how much fur has been removed.
 * • Off-target swipes (outside the yak bounds) nudge the yak — translating
 *   and slightly rotating it — making the shave area harder to hit.
 * • Consecutive on-target STROKES (finger-down gestures) build a combo
 *   multiplier; a miss resets it.
 * • After 20 s the round ends; the server computes each player's shaved %
 *   and assigns a score + letter rank.
 * • The yak has two fur shells — body and head — each a full UV texture on
 *   the phone. The server keeps one mask per shell; the head mask is half
 *   resolution so its weight (~20 %) matches its share of the yak's surface.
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
 *
 * Messages (server → clients)
 * ───────────────────────────
 * "yak_round_start"    { round, participantIds, bracket } → everyone; phones
 *                      not in participantIds sit the round out (G19-2)
 * "shave_update"       HUD stats + yak pose → the swiping phone
 * "yak_nudge"          { dx, dy, dRotation, yakOffsetX, yakOffsetY, yakRotation }
 *                      → the swiping phone (yakRotation is ABSOLUTE)
 * "shave_progress_all" { players } every 500 ms while dirty → displays
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, type Finisher } from "../../utils/bracket";
import { pickTopN } from "../../utils/ranking";
import { stringSeed } from "../../utils/rng";
import {
  createFullMask,
  applySwipe,
  computeShavedPercentFromCounts,
  computeScore,
  SHAVE_RADIUS,
  YakMask,
} from "./shavedPercent";

// ── Constants ──────────────────────────────────────────────────────────────

/** Default round duration (seconds) — matches the spec. */
const DEFAULT_ROUND_TIME_SECS = 20;

/** Yak canvas size (virtual pixels) — clients render to this coordinate space. */
export const YAK_W = 300;
export const YAK_H = 280;

/** How far an off-target swipe nudges the yak (pixels). */
const NUDGE_PX = 18;
/** Max rotation delta per off-target swipe (radians). */
const NUDGE_ROT = 0.12;
/** How many on-target strokes to max out the combo. */
const COMBO_MAX_CAP = 10;
/**
 * G19-1: minimum gap between two combo steps. Two real finger-down gestures
 * can't happen this fast, so a client that invents a new strokeId per message
 * still can't farm the combo.
 */
const MIN_COMBO_STEP_MS = 120;
/** Head fur mask resolution relative to the body (area weighting, G19-3). */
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
  shavedCells: number;
  headShavedCells: number;
  hits: number;
  misses: number;
  combo: number;
  comboMax: number;
  /** strokeId of the last swipe message (null = legacy message, no id). */
  lastStrokeId: number | null;
  /** Date.now() of the last combo step (MIN_COMBO_STEP_MS guard). */
  lastComboAt: number;
  /** Stable per-player colour slot for the TV (G19-3: not the sort order). */
  slot: number;
  /** Current yak offset (pixels, broadcast to client). */
  yakOffsetX: number;
  yakOffsetY: number;
  /** Current yak rotation (radians, broadcast to client). */
  yakRotation: number;
}

/** Snapshot of the current round's line-up, replayed on resync. */
interface YakRoundStart {
  round: number;
  participantIds: string[];
  bracket: { wave: number; totalWaves: number } | null;
}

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

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }

    // S53: deterministic per-session bracket seed (room code) instead of
    // Date.now(), so bracket draws are reproducible/auditable.
    this.bracketSeed = stringSeed(`${this.room.state.roomCode}:bracket`);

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
    this._clearProgressInterval();
    if (this.roundTimer) {
      clearTimeout(this.roundTimer);
      this.roundTimer = null;
    }
    this.progressDirty = true;

    // Initialise fresh fur masks for each player in this round. The colour
    // slot is the player's position in the room roster, so it stays the same
    // across bracket waves and doesn't follow the TV's sort order.
    let rosterIndex = 0;
    for (const p of this.room.state.players.values()) {
      const slot = rosterIndex++;
      if (!this.isPlayerActive(p)) continue;
      if (this.waveParticipants && !this.waveParticipants.has(p.id)) continue;
      this.playerRounds.set(p.id, this._newPlayerRound(slot));
    }

    this.roundStart = {
      round,
      participantIds: [...this.playerRounds.keys()],
      bracket: this.waveInfo ? { ...this.waveInfo } : null,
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
  }

  protected override scoreRound(_round: number): void {
    // Only players who had a yak this round (in bracket mode: this wave's heat
    // players) bank points. GX-11: the old `round_result` broadcast is gone —
    // no client listened to it (the round_end/scoreboard screens read scores
    // from state).
    for (const [playerId, pr] of this.playerRounds) {
      const pct = this._computeLiveShavedPercent(pr);
      const player = this.room.state.players.get(playerId);
      if (player) player.score += computeScore(pct, pr.comboMax);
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
    if (this.room.state.phase !== "in_round" || !this.roundLive) return;

    const pr = this.playerRounds.get(client.sessionId);
    if (!pr) return;

    if (!data || typeof data !== "object") return;
    const input = data as Record<string, unknown>;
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
    const scale = part === "head" ? HEAD_SCALE : 1;
    const mask = part === "head" ? pr.headMask : pr.mask;
    let newlyShaved = 0;
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1];
      const b = points[i];
      if (Math.hypot(b.x - a.x, b.y - a.y) > MAX_SEGMENT_PX) continue;
      newlyShaved += applySwipe(
        mask,
        { x: a.x * scale, y: a.y * scale },
        { x: b.x * scale, y: b.y * scale },
        SHAVE_RADIUS * scale,
      );
    }
    if (part === "head") {
      pr.headShavedCells = Math.min(pr.headMask.totalFurCells, pr.headShavedCells + newlyShaved);
    } else {
      pr.shavedCells = Math.min(pr.mask.totalFurCells, pr.shavedCells + newlyShaved);
    }

    // G19-1: one stroke = one hit / combo step, however many messages (or
    // frames) it spans. Legacy messages without a strokeId count as their own
    // stroke, still rate-limited by MIN_COMBO_STEP_MS.
    if (strokeId === null || strokeId !== pr.lastStrokeId) {
      pr.lastStrokeId = strokeId;
      pr.hits++;
      const now = Date.now();
      if (now - pr.lastComboAt >= MIN_COMBO_STEP_MS) {
        pr.lastComboAt = now;
        pr.combo++;
        pr.comboMax = Math.min(COMBO_MAX_CAP, Math.max(pr.comboMax, pr.combo));
      }
    }
    this.progressDirty = true;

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
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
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
    this._replaceBracketPlayerId(oldId, newId);
  }

  /**
   * Resync snapshot (idempotent). Phones get the round line-up (so a sitting-
   * out player sees the right screen) plus their HUD stats and yak pose.
   * GX-02: displays get the line-up and the all-player progress board.
   * NOTE: the fur texture itself is NOT re-synced — a refreshed phone
   * re-renders its yak with full fur while the server keeps the progress.
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || !this.roundLive || !this.roundStart) return;
    client.send("yak_round_start", this.roundStart);
    if (this.isViewScreenClient(client)) {
      client.send("shave_progress_all", this._progressSnapshot());
      return;
    }
    const pr = this.playerRounds.get(client.sessionId);
    if (!pr) return;
    client.send("shave_update", this._shaveUpdatePayload(pr));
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
      shavedCells: 0,
      headShavedCells: 0,
      hits: 0,
      misses: 0,
      combo: 0,
      comboMax: 0,
      lastStrokeId: null,
      lastComboAt: 0,
      slot,
      yakOffsetX: 0,
      yakOffsetY: 0,
      yakRotation: 0,
    };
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
    return {
      shavedPercent: pct,
      score: computeScore(pct, pr.comboMax),
      combo: pr.combo,
      comboMax: pr.comboMax,
      yakOffsetX: pr.yakOffsetX,
      yakOffsetY: pr.yakOffsetY,
      yakRotation: pr.yakRotation,
    };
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
    this.progressDirty = true;

    // Compute nudge direction from swipe vector
    const sdx = x2 - x1;
    const sdy = y2 - y1;
    const len = Math.sqrt(sdx * sdx + sdy * sdy);

    let ndx = 0;
    let ndy = 0;
    let rot = 0;

    if (len > 0) {
      ndx = (sdx / len) * NUDGE_PX;
      ndy = (sdy / len) * NUDGE_PX;
      // Rotation: cross-product sign determines CW/CCW
      rot = (sdx * ndy - sdy * ndx) > 0 ? NUDGE_ROT : -NUDGE_ROT;
    } else {
      // Tap outside → small random-ish nudge based on position
      ndx = x1 > YAK_W / 2 ? NUDGE_PX / 2 : -NUDGE_PX / 2;
      ndy = y1 > YAK_H / 2 ? NUDGE_PX / 2 : -NUDGE_PX / 2;
      rot = NUDGE_ROT / 2;
    }

    // Update yak position (clamp so it doesn't wander too far off screen)
    pr.yakOffsetX = Math.max(-80, Math.min(80, pr.yakOffsetX + ndx));
    pr.yakOffsetY = Math.max(-80, Math.min(80, pr.yakOffsetY + ndy));
    pr.yakRotation = Math.max(-0.5, Math.min(0.5, pr.yakRotation + rot));

    // Notify the player's client of the yak nudge
    client.send("yak_nudge", {
      dx: ndx,
      dy: ndy,
      dRotation: rot,
      yakOffsetX: pr.yakOffsetX,
      yakOffsetY: pr.yakOffsetY,
      yakRotation: pr.yakRotation,
    });
  }

  /** Every in-round player's shaving progress (TV board payload). */
  private _progressSnapshot() {
    const players: {
      playerId: string;
      playerName: string;
      slot: number;
      shavedPercent: number;
      score: number;
      combo: number;
      comboMax: number;
    }[] = [];

    for (const [playerId, pr] of this.playerRounds) {
      const player = this.room.state.players.get(playerId);
      const pct = this._computeLiveShavedPercent(pr);
      players.push({
        playerId,
        playerName: player?.name ?? playerId,
        slot: pr.slot,
        shavedPercent: pct,
        score: computeScore(pct, pr.comboMax),
        combo: pr.combo,
        comboMax: pr.comboMax,
      });
    }
    return { players };
  }

  /** Broadcast a snapshot of every player's shaving progress to all clients. */
  private _broadcastProgress(force = false): void {
    if (!force && !this.progressDirty) return;
    this.broadcast("shave_progress_all", this._progressSnapshot());
    this.progressDirty = false;
  }

  /** Body + head shaved share (head mask is half-res → ~20 % weight). */
  private _computeLiveShavedPercent(pr: PlayerRound): number {
    return computeShavedPercentFromCounts(
      pr.mask.totalFurCells + pr.headMask.totalFurCells,
      pr.shavedCells + pr.headShavedCells,
    );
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
