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
 * • Consecutive on-target swipes build a combo multiplier.
 * • After 20 s the round ends; the server computes each player's shaved %
 *   and assigns a score + letter rank.
 *
 * Swipe protocol (client → server)
 * ─────────────────────────────────
 * {
 *   action : "swipe",
 *   x1, y1 : swipe start in yak-canvas coordinates (0–YAK_W, 0–YAK_H)
 *   x2, y2 : swipe end   in yak-canvas coordinates
 *   onTarget: boolean   — true if both endpoints are inside the yak bounds
 *                         (client performs hit-test, server validates loosely)
 * }
 *
 * Broadcast messages (server → all clients)
 * ──────────────────────────────────────────
 * "yak_nudge"    { playerId, dx, dy, dRotation }
 * "round_result" { results: RoundResult[], rankings: {playerId, rank, score}[] }
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { buildFixedBracket, type Finisher } from "../../utils/bracket";
import { rankWithTies, pickTopN } from "../../utils/ranking";
import { stringSeed } from "../../utils/rng";
import { Heat } from "../../schema/BracketState";
import {
  createYakMask,
  applySwipe,
  computeShavedPercentFromCounts,
  computeScore,
  buildRoundResult,
  rankLeaderboard,
  assignRank,
  YakMask,
  RoundResult,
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
/** How many on-target swipes to max out the combo. */
const COMBO_MAX_CAP = 10;

// ── Input type ──────────────────────────────────────────────────────────────

interface SwipeInput {
  action: "swipe";
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  onTarget: boolean;
}

// ── Per-player round state ──────────────────────────────────────────────────

interface PlayerRound {
  mask: YakMask;
  shavedCells: number;
  hits: number;
  misses: number;
  combo: number;
  comboMax: number;
  /** Current yak offset (pixels, broadcast to client). */
  yakOffsetX: number;
  yakOffsetY: number;
  /** Current yak rotation (radians, broadcast to client). */
  yakRotation: number;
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
        await this.runRound(waveRoundNum);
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

  protected override async runRound(_round: number): Promise<void> {
    this.playerRounds.clear();
    this._clearProgressInterval();
    this.progressDirty = true;

    // Initialise a fresh fur mask for each player
    for (const p of this.room.state.players.values()) {
      if (!this.isPlayerActive(p)) continue;
      const mask = createYakMask(YAK_W, YAK_H);
      this.playerRounds.set(p.id, {
        mask,
        shavedCells: 0,
        hits: 0,
        misses: 0,
        combo: 0,
        comboMax: 0,
        yakOffsetX: 0,
        yakOffsetY: 0,
        yakRotation: 0,
      });
    }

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
    const results: RoundResult[] = [];

    for (const [playerId, pr] of this.playerRounds) {
      const result = buildRoundResult(playerId, pr.mask, pr.hits, pr.misses, pr.comboMax);
      results.push(result);

      // Apply score to the persistent player state
      const player = this.room.state.players.get(playerId);
      if (player) {
        player.score += result.score;
      }
    }

    const ranked = rankLeaderboard(results);
    // Tie-aware placement: equal scores share a place (S10), instead of the
    // previous strict `i + 1` that gave tied players fake distinct places.
    const placeSlots = rankWithTies(ranked, (r) => r.score);
    const placeByPlayer = new Map<string, number>();
    for (const slot of placeSlots) placeByPlayer.set(slot.item.playerId, slot.rank);

    const rankings = ranked.map((r) => ({
      place: placeByPlayer.get(r.playerId) ?? 1,
      playerId: r.playerId,
      playerName: this.room.state.players.get(r.playerId)?.name ?? r.playerId,
      rank: assignRank(r.shavedPercent),
      shavedPercent: r.shavedPercent,
      score: r.score,
      hits: r.hits,
      misses: r.misses,
      comboMax: r.comboMax,
    }));

    this.broadcast("round_result", { results, rankings });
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

    const pr = this.playerRounds.get(client.sessionId);
    if (!pr) return;

    const input = data as SwipeInput;
    if (input.action !== "swipe") return;

    const { x1, y1, x2, y2, onTarget } = input;

    if (
      typeof x1 !== "number" || typeof y1 !== "number" ||
      typeof x2 !== "number" || typeof y2 !== "number" ||
      !Number.isFinite(x1) || !Number.isFinite(y1) ||
      !Number.isFinite(x2) || !Number.isFinite(y2)
    ) return;

    if (onTarget) {
      // Validate the swipe coordinates are at least partially in bounds (loose check)
      const inBounds =
        x1 >= 0 && x1 <= YAK_W && y1 >= 0 && y1 <= YAK_H &&
        x2 >= 0 && x2 <= YAK_W && y2 >= 0 && y2 <= YAK_H;

      if (inBounds) {
        const newlyShaved = applySwipe(pr.mask, { x: x1, y: y1 }, { x: x2, y: y2 });
        pr.shavedCells = Math.min(pr.mask.totalFurCells, pr.shavedCells + newlyShaved);
        pr.hits++;
        pr.combo++;
        pr.comboMax = Math.min(COMBO_MAX_CAP, Math.max(pr.comboMax, pr.combo));
        this.progressDirty = true;

        // Send live shave percentage update to the individual player
        const pct = this._computeLiveShavedPercent(pr);
        const score = computeScore(pct, pr.comboMax);
        client.send("shave_update", {
          shavedPercent: pct,
          score,
          combo: pr.combo,
          comboMax: pr.comboMax,
          yakOffsetX: pr.yakOffsetX,
          yakOffsetY: pr.yakOffsetY,
          yakRotation: pr.yakRotation,
        });
      } else {
        // Treat out-of-bounds claimed on-target as a miss
        this._handleMiss(client, pr, x1, y1, x2, y2);
      }
    } else {
      this._handleMiss(client, pr, x1, y1, x2, y2);
    }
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
    this._replaceBracketPlayerId(oldId, newId);
  }

  /**
   * M21 (theme #1): re-send the player's current shave progress so a refresh
   * mid-round resumes their HUD stats (shaved %, score, combo). NOTE: the fur
   * texture itself is NOT re-synced — onShaveUpdate only sets HUD fields, so a
   * reconnecting player's yak re-renders with full fur even though the server's
   * mask retains progress. Restoring the texture would need a mask transfer in
   * this payload (see Part B diff doc).
   */
  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round") return;
    const pr = this.playerRounds.get(client.sessionId);
    if (!pr) return;
    const pct = this._computeLiveShavedPercent(pr);
    client.send("shave_update", {
      shavedPercent: pct,
      score: computeScore(pct, pr.comboMax),
      combo: pr.combo,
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

  /** Broadcast a snapshot of every player's shaving progress to all clients. */
  private _broadcastProgress(force = false): void {
    if (!force && !this.progressDirty) return;

    const playerProgress: {
      playerId: string;
      playerName: string;
      shavedPercent: number;
      score: number;
      combo: number;
      comboMax: number;
    }[] = [];

    for (const [playerId, pr] of this.playerRounds) {
      const player = this.room.state.players.get(playerId);
      const pct = this._computeLiveShavedPercent(pr);
      const score = computeScore(pct, pr.comboMax);
      playerProgress.push({
        playerId,
        playerName: player?.name ?? playerId,
        shavedPercent: pct,
        score,
        combo: pr.combo,
        comboMax: pr.comboMax,
      });
    }

    this.broadcast("shave_progress_all", { players: playerProgress });
    this.progressDirty = false;
  }

  private _computeLiveShavedPercent(pr: PlayerRound): number {
    return computeShavedPercentFromCounts(pr.mask.totalFurCells, pr.shavedCells);
  }

  private _clearProgressInterval(): void {
    if (this.progressInterval) {
      clearInterval(this.progressInterval);
      this.progressInterval = null;
    }
  }

  private _endRound(): void {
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
