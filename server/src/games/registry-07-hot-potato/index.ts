/**
 * server/src/games/registry-07-hot-potato/index.ts
 *
 * "Hot Potato" — physical pass-the-phone party game.
 *
 * Redesigned Mechanic
 * ───────────────────
 * - One random phone is selected as "the potato" for the ENTIRE round.
 * - That phone's screen shows the name of the player to physically pass to.
 * - The physical receiver taps "Accept" on the potato phone.
 * - A new target name immediately appears on the same potato phone.
 * - A hidden countdown timer ticks down; when it expires the potato "explodes".
 * - All players then vote (from their OWN phones) on who should lose points:
 *   the person who was holding the potato, or the person it was being passed to.
 * - The most-voted player loses points; everyone else gains survival points.
 *
 * Key: only ONE physical phone (the potato) is active during the pass phase.
 * All other players' phones show a waiting/spectating screen until the vote.
 *
 * Sound Placeholder
 * ─────────────────
 * When the timer expires, the server sends a "potato_play_sound" message.
 * The potato phone client should play an explosion sound. The actual audio
 * file is a placeholder — search for SOUND_PLACEHOLDER in the client to
 * replace it with a real asset.
 *
 * Scoring
 * ───────
 * - Survived (not the voted loser):    +50
 * - Voted loser:                         0  (and −50 penalty)
 * - Most passes in the round (bonus):  +25
 *
 * Server messages → clients:
 *   "potato_round_start"  { potatoDeviceId, potatoDeviceName }
 *                         (the fuse length is never sent — it is hidden, G07-3)
 *   "potato_show_target"  { targetId, targetName, passNumber }
 *   "potato_accepted"     { acceptorId, acceptorName, passNumber, disputeMs }
 *   "potato_pass_disputed" { disputerName, holderName, passNumber }
 *   "potato_exploded"     { holderId, holderName, targetId, targetName, passCount }
 *   "potato_play_sound"   {}
 *   "potato_vote_start"   { holderId, holderName, targetId, targetName, durationMs, serverTimestamp }
 *   "potato_vote_confirmed" {}
 *   "potato_vote_update"  { votesIn, totalVoters }
 *   "potato_result"       { loserId, loserName, loserPenalty, scores, passCount }
 *   "round_skipped"       { reason }
 *
 * Client messages ← players:
 *   { action: "potato_accept", passNumber }   (passNumber = the pass shown)
 *   { action: "potato_not_me" }              (from the credited player's OWN phone)
 *   { action: "potato_vote", targetId }
 */

import { randomBytes } from "node:crypto";
import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { PlayerState } from "../../schema/PlayerState";
import { seededRng, stringSeed } from "../../utils/rng";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Base timer for round 1 (ms). */
const BASE_TIMER_MS = 20_000;

/** Timer reduction per round (ms). */
const TIMER_DECREMENT_MS = 2_000;

/** Minimum timer regardless of round (ms). */
const MIN_TIMER_MS = 8_000;

/**
 * G07-3: the fuse is the round's base length scaled by a seeded random factor
 * in [FUSE_JITTER_MIN, FUSE_JITTER_MAX), so players can't learn "round N
 * always lasts X s". Still clamped to MIN_TIMER_MS.
 */
const FUSE_JITTER_MIN = 0.7;
const FUSE_JITTER_MAX = 1.3;

/**
 * G07-1: a pass can't be accepted sooner than this after its target was
 * shown. A real hand-off takes longer; a double-tap (or a holder instantly
 * tapping Accept themselves) does not.
 */
const MIN_PASS_INTERVAL_MS = 1_200;

/**
 * G07-1: anyone holding the potato phone can tap "I'M <name>" for the person
 * they were meant to hand it to. The credited player's own phone offers
 * "Not me" for this long; it puts the potato back with the real holder.
 * (Requiring the receiver's own phone for every pass would stall the game
 * whenever a phone is pocketed or locked.)
 */
const DISPUTE_WINDOW_MS = 8_000;

/**
 * G07-2: a brief potato-phone disconnect (screen lock, network blip) no longer
 * blows the potato instantly — it explodes once the device has been gone
 * this long (a reconnect migrates the device id and resyncs the phone).
 */
const POTATO_DEVICE_DISCONNECT_GRACE_MS = 5_000;

/** How often to check hidden timer / disconnects (ms). */
const TIMER_TICK_MS = 500;

/** Duration of the voting phase (ms). */
const VOTING_DURATION_MS = 15_000;

/** Time to display results before moving on (ms). */
const RESULTS_DISPLAY_MS = 5_000;

/** Points for surviving (not the voted loser). */
const SURVIVAL_POINTS = 50;

/** Points deducted from the voted loser. */
const LOSER_PENALTY = 50;

/** Bonus points for the player who passed the most. */
const PASS_LEADER_BONUS = 25;

// ── Per-round tracking ────────────────────────────────────────────────────────

interface RoundData {
  /** Session ID of the player whose phone IS the potato for this round. */
  potatoDeviceId: string;

  /** Session ID of the player currently physically holding the potato phone. */
  holderId: string;

  /** Session ID of the player the potato is being passed to. */
  targetId: string;

  /** Epoch ms when the round timer ends (hidden from players). */
  timerEndsAt: number;

  /** Whether the potato has exploded. */
  exploded: boolean;

  /** Number of completed passes this round. */
  passCount: number;

  /** Epoch ms when the current target was shown (G07-1 min pass interval). */
  targetShownAt: number;

  /** Name of the player who accepted the last pass ("" before the first). */
  lastAcceptorName: string;

  /** Holder before the last pass — who the potato goes back to on "Not me". */
  previousHolderId: string;

  /** When the last pass was accepted; 0 once it can no longer be disputed. */
  lastPassAt: number;

  /** Per-player pass-received counts (for "most passes" bonus). */
  passCounts: Map<string, number>;

  /** Votes: voterId → who they blame (holderId or targetId). */
  votes: Map<string, string>;

  /** Whether voting phase is active. */
  votingOpen: boolean;

  /** Round number (used to seed per-round RNG picks). */
  roundNum: number;

  /** Seed namespace for this round's picks (game nonce + round + practice). */
  seedKey: string;
}

interface PotatoResultPayload {
  loserId: string;
  loserName: string;
  loserPenalty: number;
  scores: Record<string, number>;
  passCount: number;
  passLeaderId: string | null;
  passLeaderName: string | null;
  passLeaderCount: number;
  holderVotes: number;
  targetVotes: number;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class HotPotatoGame extends BaseGame {
  static override requiresTV = false;
  static override supportsBracket = false;
  static override defaultRoundCount = 5;
  static override minRounds = 3;
  static override maxRounds = 10;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  static override activityLevel: "none" | "some" | "full" = "some";
  static override requiresSameRoom = true;
  /** GX-07: matches the catalog (2–12). A 1-player room used to skip every round. */
  static override minPlayers = 2;
  static override maxPlayers = 12;

  private round: RoundData | null = null;
  private timerInterval: ReturnType<typeof setInterval> | null = null;
  private roundResolve: (() => void) | null = null;

  /** Accumulated scores for the current round, applied in scoreRound(). */
  private pendingScores: Map<string, number> = new Map();

  /** Extra timers tracked for cleanup. */
  private _extraTimers: ReturnType<typeof setTimeout>[] = [];
  /** Extra intervals tracked for cleanup (S43: voting poll interval must not
   * outlive teardown, since `_allVotesIn()` checks nulled `this.round`). */
  private _extraIntervals: ReturnType<typeof setInterval>[] = [];

  /** Absolute server timestamp (ms) when the voting window closes (M21 re-sync). */
  private votingEndsAt = 0;

  /** Cached `potato_result` payload so a reconnecting phone can re-render it. */
  private lastResultPayload: PotatoResultPayload | null = null;

  /** Reason the current round was skipped (re-sent to refreshed clients). */
  private skipReason: string | null = null;

  /**
   * Per-game random nonce mixed into every seed (G07-3) so the potato device,
   * targets and fuse differ between games in the same room — and between the
   * practice round and round 1, which share `roundNum = 1` (GX-05).
   */
  private gameNonce = 0;

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
    this.gameNonce = randomBytes(4).readUInt32LE(0);
  }

  protected override async runRound(roundNum: number): Promise<void> {
    // GX-03 / GX-05: reset every per-round field synchronously, before the
    // first await, so a resync never replays the previous (or practice)
    // round and practice scores can't leak into a skipped round 1.
    this._clearTimerInterval();
    this.round = null;
    this.roundResolve = null;
    this.pendingScores.clear();
    this.votingEndsAt = 0;
    this.lastResultPayload = null;
    this.skipReason = null;

    // G07-2: only CONNECTED players can be the potato device or a target — an
    // in-grace (disconnected) device used to explode on the next tick.
    const players = this._connectedPlayers();

    if (players.length < 2) {
      this.skipReason = "Not enough connected players (need 2+)";
      this.broadcast("round_skipped", { reason: this.skipReason });
      return;
    }

    const seedKey = `${this.seedPrefix}:${this.gameNonce}:${roundNum}:${
      this.isPracticeRoundNow() ? "practice" : "scored"
    }`;

    // ── 1. Calculate the hidden fuse for this round (G07-3) ────────────────
    const timerMs = this._fuseMs(roundNum, seededRng(stringSeed(`${seedKey}:fuse`)));

    // ── 2. Pick the potato device (random player's phone) ──────────────────
    const holderRng = seededRng(stringSeed(`${seedKey}:holder`));
    const potatoPlayer = this._randomPlayer(players, holderRng);
    const firstTarget = this._randomPlayerExcluding(players, [potatoPlayer.id], holderRng);

    const now = Date.now();
    this.round = {
      potatoDeviceId: potatoPlayer.id,
      holderId: potatoPlayer.id,
      targetId: firstTarget.id,
      timerEndsAt: now + timerMs,
      exploded: false,
      passCount: 0,
      targetShownAt: now,
      lastAcceptorName: "",
      previousHolderId: "",
      lastPassAt: 0,
      passCounts: new Map(),
      votes: new Map(),
      votingOpen: false,
      roundNum,
      seedKey,
    };

    // ── 3. Notify all clients about the round starting ─────────────────────
    // Tell everyone which phone is the potato (never the fuse length).
    this.broadcast("potato_round_start", {
      potatoDeviceId: potatoPlayer.id,
      potatoDeviceName: potatoPlayer.name,
    });

    // Tell the potato device who to pass to
    this.send(potatoPlayer.id, "potato_show_target", {
      targetId: firstTarget.id,
      targetName: firstTarget.name,
      passNumber: 0,
    });

    // ── 4. Start the hidden countdown monitor ──────────────────────────────
    this.timerInterval = setInterval(() => this._timerTick(), TIMER_TICK_MS);

    // ── 5. Wait for explosion ──────────────────────────────────────────────
    await new Promise<void>((resolve) => {
      this.roundResolve = resolve;
    });

    // ── 6. Voting phase ────────────────────────────────────────────────────
    if (this.round) {
      await this._runVotingPhase();
    }

    // ── 7. Results ─────────────────────────────────────────────────────────
    if (this.round) {
      this._computeAndBroadcastResults();
    }

    await this.delay(RESULTS_DISPLAY_MS);
  }

  protected override scoreRound(_round: number): void {
    for (const [playerId, points] of this.pendingScores.entries()) {
      const player = this.room.state.players.get(playerId);
      if (player) {
        player.score += points;
      }
    }
    this.pendingScores.clear();
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    const input = data as Record<string, unknown>;

    switch (input.action) {
      case "potato_accept":
        this._handleAccept(client, input.passNumber);
        break;
      case "potato_not_me":
        this._handleDispute(client);
        break;
      case "potato_vote":
        if (typeof input.targetId === "string") this._handleVote(client, input.targetId);
        break;
    }
  }

  override teardown(): void {
    super.teardown();
    this._clearTimerInterval();
    for (const t of this._extraTimers) clearTimeout(t);
    this._extraTimers = [];
    for (const i of this._extraIntervals) clearInterval(i);
    this._extraIntervals = [];
    this.round = null;
    this.roundResolve = null;
    this.pendingScores.clear();
    this.votingEndsAt = 0;
    this.lastResultPayload = null;
    this.skipReason = null;
  }

  override onPlayerReconnected(oldId: string, newId: string, _client: Client): void {
    if (this.pendingScores.has(oldId)) {
      const points = this.pendingScores.get(oldId) ?? 0;
      this.pendingScores.delete(oldId);
      this.pendingScores.set(newId, (this.pendingScores.get(newId) ?? 0) + points);
    }

    // GX-08: the cached result replayed to refreshed phones is keyed by id too
    // (a refreshed loser would otherwise read "You survived! +0").
    const result = this.lastResultPayload;
    if (result) {
      if (result.loserId === oldId) result.loserId = newId;
      if (result.passLeaderId === oldId) result.passLeaderId = newId;
      if (oldId in result.scores) {
        result.scores[newId] = result.scores[oldId];
        delete result.scores[oldId];
      }
    }

    const rd = this.round;
    if (!rd) return;

    if (rd.potatoDeviceId === oldId) rd.potatoDeviceId = newId;
    if (rd.holderId === oldId) rd.holderId = newId;
    if (rd.targetId === oldId) rd.targetId = newId;
    if (rd.previousHolderId === oldId) rd.previousHolderId = newId;

    if (rd.passCounts.has(oldId)) {
      const count = rd.passCounts.get(oldId) ?? 0;
      rd.passCounts.delete(oldId);
      rd.passCounts.set(newId, (rd.passCounts.get(newId) ?? 0) + count);
    }

    if (rd.votes.has(oldId)) {
      const targetId = rd.votes.get(oldId) ?? "";
      rd.votes.delete(oldId);
      rd.votes.set(newId, targetId === oldId ? newId : targetId);
    }
    for (const [voterId, targetId] of [...rd.votes.entries()]) {
      if (targetId === oldId) {
        rd.votes.set(voterId, newId);
      }
    }
  }

  override onPlayerDropped(sessionId: string): void {
    this.pendingScores.delete(sessionId);

    const rd = this.round;
    if (!rd) return;

    rd.passCounts.delete(sessionId);
    rd.votes.delete(sessionId);
    if (rd.previousHolderId === sessionId) rd.previousHolderId = "";

    // G07-2: the player the potato was heading to left for good — point the
    // potato phone at someone who is still here.
    if (!rd.exploded && rd.targetId === sessionId) {
      this._retarget([sessionId]);
    }

    if (rd.votingOpen && this._allVotesIn()) {
      this.roundResolve?.();
      this.roundResolve = null;
    }
  }

  /**
   * M21 (theme #1): a phone refreshed mid-round missed the one-shot
   * broadcasts. Re-send the current sub-phase state with the true remaining
   * window (the potato phone also gets its current target again).
   */
  override sendRoundStateSync(client: Client): void {
    // Works for phones AND displays (GX-02): every payload below is the same
    // shared broadcast the TV listens for; the only private extras (the
    // potato phone's target, a voter's confirmation) are keyed by sessionId
    // and so never reach a display.
    if (this.skipReason) {
      client.send("round_skipped", { reason: this.skipReason });
      return;
    }

    const rd = this.round;
    if (!rd) return;

    if (!rd.exploded) {
      const potatoPlayer = this.room.state.players.get(rd.potatoDeviceId);
      client.send("potato_round_start", {
        potatoDeviceId: rd.potatoDeviceId,
        potatoDeviceName: potatoPlayer?.name ?? "Unknown",
      });
      if (rd.passCount > 0) {
        client.send("potato_accepted", this._acceptedPayload(rd));
      }
      if (client.sessionId === rd.potatoDeviceId) {
        const target = this.room.state.players.get(rd.targetId);
        client.send("potato_show_target", {
          targetId: rd.targetId,
          targetName: target?.name ?? "Unknown",
          passNumber: rd.passCount,
        });
      }
      return;
    }

    if (rd.votingOpen) {
      client.send("potato_vote_start", this._voteStartPayload(Math.max(0, this.votingEndsAt - Date.now())));
      client.send("potato_vote_update", {
        votesIn: this._votesInCount(),
        totalVoters: this._waitBlockingVoterIds().length,
      });
      if (rd.votes.has(client.sessionId)) client.send("potato_vote_confirmed", {});
      return;
    }

    // Results phase — replay the cached round result.
    if (this.lastResultPayload) {
      client.send("potato_result", this.lastResultPayload);
      return;
    }

    // Exploded, voting not open yet.
    client.send("potato_exploded", this._explodedPayload());
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  /**
   * The physical receiver taps "Accept" on the potato phone.
   *
   * IMPORTANT: The "Accept" button is on the potato device, but the person
   * tapping it is the TARGET (who just received the phone physically).
   * The session is always the potato device owner's, so the server can't
   * tell WHO tapped; it can only reject accepts that can't be a real
   * hand-off (G07-1):
   *   • `passNumber` (when sent) must be the pass currently shown — a
   *     double-tap's second tap names the pass that was just completed;
   *   • at least MIN_PASS_INTERVAL_MS since the target was shown — a holder
   *     can no longer instantly "accept" for the next person themselves.
   */
  private _handleAccept(client: Client, passNumber: unknown): void {
    const rd = this.round;
    if (!rd || rd.exploded || rd.votingOpen) return;

    // Only the potato device can send this action
    if (client.sessionId !== rd.potatoDeviceId) return;

    if (passNumber !== undefined && passNumber !== rd.passCount) return;
    if (Date.now() - rd.targetShownAt < MIN_PASS_INTERVAL_MS) return;

    // Don't record a pass when fewer than 2 connected players remain —
    // previously the pass was recorded and the holder advanced *before* this
    // check, so a 1-player round kept running with a stale target and the
    // eventual explosion named an invalid receiver.
    const players = this._connectedPlayers();
    if (players.length < 2) return;

    // The target must still be in the game (G07-2: a dropped target is
    // replaced on the next tick; never credit a pass to them).
    const acceptor = this.room.state.players.get(rd.targetId);
    if (!acceptor || !this.isPlayerActive(acceptor)) return;

    // Record the pass
    rd.passCount++;

    // Track pass count for the acceptor (target)
    const count = (rd.passCounts.get(rd.targetId) ?? 0) + 1;
    rd.passCounts.set(rd.targetId, count);

    // The previous target is now the holder
    const previousTarget = rd.targetId;
    rd.previousHolderId = rd.holderId;
    rd.lastPassAt = Date.now();
    rd.holderId = previousTarget;
    rd.lastAcceptorName = acceptor.name;

    // Broadcast that the pass was accepted
    this.broadcast("potato_accepted", this._acceptedPayload(rd));

    // Pick a new target (excluding the current holder). Seed per pass, not per
    // round, so each new target is a fresh pick.
    this._retarget([rd.holderId]);
  }

  private _acceptedPayload(rd: RoundData) {
    return {
      acceptorId: rd.holderId,
      acceptorName: rd.lastAcceptorName,
      passNumber: rd.passCount,
      disputeMs: rd.lastPassAt ? Math.max(0, rd.lastPassAt + DISPUTE_WINDOW_MS - Date.now()) : 0,
    };
  }

  /**
   * G07-1: the player just credited with a pass says it wasn't them. Undo the
   * pass — the potato goes back to the previous holder, and the potato phone
   * points at the disputer again. Only from the disputer's own phone (not the
   * potato phone, which the holder has in hand), and only once, shortly after
   * the pass. A false "Not me" is visible to the room and settled by the vote.
   */
  private _handleDispute(client: Client): void {
    const rd = this.round;
    if (!rd || rd.exploded || rd.votingOpen || rd.passCount === 0) return;
    if (client.sessionId !== rd.holderId || client.sessionId === rd.potatoDeviceId) return;
    if (!rd.lastPassAt || Date.now() - rd.lastPassAt > DISPUTE_WINDOW_MS) return;
    const previous = this.room.state.players.get(rd.previousHolderId);
    const disputer = this.room.state.players.get(client.sessionId);
    if (!previous || !disputer) return;

    rd.passCount--;
    const count = (rd.passCounts.get(disputer.id) ?? 0) - 1;
    if (count > 0) rd.passCounts.set(disputer.id, count);
    else rd.passCounts.delete(disputer.id);
    rd.holderId = previous.id;
    rd.previousHolderId = "";
    rd.lastPassAt = 0;
    rd.lastAcceptorName = rd.passCount > 0 ? previous.name : "";
    rd.targetId = disputer.id;
    rd.targetShownAt = Date.now();

    this.broadcast("potato_pass_disputed", {
      disputerName: disputer.name,
      holderName: previous.name,
      passNumber: rd.passCount,
    });
    this.send(rd.potatoDeviceId, "potato_show_target", {
      targetId: disputer.id,
      targetName: disputer.name,
      passNumber: rd.passCount,
    });
  }

  /**
   * Point the potato phone at a new connected target (excluding `excludeIds`)
   * and show it. Used after every pass and when the target leaves (G07-2).
   */
  private _retarget(excludeIds: string[]): void {
    const rd = this.round;
    if (!rd) return;
    const candidates = this._connectedPlayers().filter((p) => !excludeIds.includes(p.id));
    const pool = candidates.filter((p) => p.id !== rd.holderId);
    if (pool.length === 0) return;

    const targetRng = seededRng(stringSeed(`${rd.seedKey}:pass:${rd.passCount}:${excludeIds.join(",")}`));
    const newTarget = pool[Math.floor(targetRng() * pool.length)];
    rd.targetId = newTarget.id;
    rd.targetShownAt = Date.now();

    // Show the new target on the potato device
    this.send(rd.potatoDeviceId, "potato_show_target", {
      targetId: newTarget.id,
      targetName: newTarget.name,
      passNumber: rd.passCount,
    });
  }

  /**
   * During voting, a player votes from their OWN phone for who should
   * lose points: the holder or the intended receiver.
   */
  private _handleVote(client: Client, targetId: string): void {
    const rd = this.round;
    if (!rd || !rd.votingOpen || !targetId) return;

    const voterId = client.sessionId;

    // Can't vote twice
    if (rd.votes.has(voterId)) return;

    // Target must be either the holder or the target at time of explosion
    if (targetId !== rd.holderId && targetId !== rd.targetId) return;

    rd.votes.set(voterId, targetId);

    this.send(voterId, "potato_vote_confirmed", {});

    const totalVoters = this._waitBlockingVoterIds().length;
    this.broadcast("potato_vote_update", {
      votesIn: this._votesInCount(),
      totalVoters,
    });
  }

  // ── Timer ─────────────────────────────────────────────────────────────────

  private _timerTick(): void {
    const rd = this.round;
    if (!rd || rd.exploded) return;

    const timeRemaining = Math.max(0, rd.timerEndsAt - Date.now());

    // Check for a disconnected potato device
    this._checkHolderDisconnect();
    if (rd.exploded) return;

    // G07-2: the target left the game (grace expired) — pick someone present.
    const target = this.room.state.players.get(rd.targetId);
    if (!target || !this.isPlayerActive(target)) this._retarget([rd.targetId]);

    if (timeRemaining <= 0) {
      this._explode();
    }
  }

  /**
   * If the potato device stays disconnected, nobody can accept passes any
   * more — explode. This shouldn't normally happen since the potato phone is
   * physical, but handles a phone sleeping / losing connection. A short blip
   * (< POTATO_DEVICE_DISCONNECT_GRACE_MS) is tolerated (G07-2); an unknown
   * disconnect time is treated as expired.
   */
  private _checkHolderDisconnect(): void {
    const rd = this.round;
    if (!rd || rd.exploded) return;

    const potatoDevice = this.room.state.players.get(rd.potatoDeviceId);
    if (potatoDevice && potatoDevice.isConnected) return;
    if (
      potatoDevice &&
      potatoDevice.disconnectedAt > 0 &&
      Date.now() - potatoDevice.disconnectedAt < POTATO_DEVICE_DISCONNECT_GRACE_MS
    ) {
      return;
    }

    this._explode();
  }

  /**
   * Timer expired — the potato explodes.
   */
  private _explode(): void {
    const rd = this.round;
    if (!rd || rd.exploded) return;

    rd.exploded = true;
    this._clearTimerInterval();

    // Tell the potato phone to play the explosion sound
    this.send(rd.potatoDeviceId, "potato_play_sound", {});

    this.broadcast("potato_exploded", this._explodedPayload());

    // Resolve to move to voting
    if (this.roundResolve) {
      this.roundResolve();
      this.roundResolve = null;
    }
  }

  // ── Voting phase ──────────────────────────────────────────────────────────

  private async _runVotingPhase(): Promise<void> {
    const rd = this.round;
    if (!rd) return;

    rd.votingOpen = true;
    this.votingEndsAt = Date.now() + VOTING_DURATION_MS;

    this.broadcast("potato_vote_start", this._voteStartPayload(VOTING_DURATION_MS));
    // Seed the "0 / N voted" progress so the TV shows it before the first vote.
    this.broadcast("potato_vote_update", {
      votesIn: this._votesInCount(),
      totalVoters: this._waitBlockingVoterIds().length,
    });

    await new Promise<void>((resolve) => {
      let timeout: ReturnType<typeof setTimeout> | null = null;
      const checkInterval = setInterval(() => {
        if (this._allVotesIn()) finish();
      }, 200);
      const finish = () => {
        clearInterval(checkInterval);
        if (timeout) clearTimeout(timeout);
        this._extraIntervals = this._extraIntervals.filter((i) => i !== checkInterval);
        this._extraTimers = this._extraTimers.filter((t) => t !== timeout);
        resolve();
      };
      this._extraIntervals.push(checkInterval);
      timeout = setTimeout(finish, VOTING_DURATION_MS);
      this._registerTimer(timeout);
    });

    rd.votingOpen = false;
  }

  // ── Results ───────────────────────────────────────────────────────────────

  private _computeAndBroadcastResults(): void {
    const rd = this.round;
    if (!rd) return;

    const scores: Record<string, number> = {};
    const players = this._activePlayers();

    // Tally votes to determine the loser
    const voteTally = new Map<string, number>();
    for (const blameId of rd.votes.values()) {
      voteTally.set(blameId, (voteTally.get(blameId) ?? 0) + 1);
    }

    // Determine who got more blame votes
    let loserId = rd.holderId; // default to holder if no votes
    let maxVotes = 0;

    for (const [playerId, count] of voteTally.entries()) {
      if (count > maxVotes) {
        maxVotes = count;
        loserId = playerId;
      }
    }

    // If it's a tie, the holder loses (they had the potato)
    const holderVotes = voteTally.get(rd.holderId) ?? 0;
    const targetVotes = voteTally.get(rd.targetId) ?? 0;
    if (holderVotes === targetVotes) {
      loserId = rd.holderId;
    }

    // Find the pass leader
    let passLeaderId = "";
    let maxPasses = 0;
    for (const [playerId, count] of rd.passCounts.entries()) {
      if (count > maxPasses) {
        maxPasses = count;
        passLeaderId = playerId;
      }
    }

    // Score each player
    for (const player of players) {
      let points = 0;

      if (player.id === loserId) {
        // Loser gets penalized
        points = -LOSER_PENALTY;
      } else {
        // Survivors get points
        points = SURVIVAL_POINTS;
      }

      // Pass leader bonus
      if (passLeaderId && player.id === passLeaderId && maxPasses > 0) {
        points += PASS_LEADER_BONUS;
      }

      scores[player.id] = points;
    }

    // Store for scoreRound()
    this.pendingScores.clear();
    for (const [id, pts] of Object.entries(scores)) {
      this.pendingScores.set(id, pts);
    }

    const loser = this.room.state.players.get(loserId);

    const resultPayload: PotatoResultPayload = {
      loserId,
      loserName: loser?.name ?? "Unknown",
      loserPenalty: LOSER_PENALTY,
      scores,
      passCount: rd.passCount,
      passLeaderId: passLeaderId || null,
      passLeaderName: passLeaderId
        ? (this.room.state.players.get(passLeaderId)?.name ?? "Unknown")
        : null,
      passLeaderCount: maxPasses,
      holderVotes,
      targetVotes,
    };
    // Cache so sendRoundStateSync can replay it to a mid-results reconnect.
    this.lastResultPayload = resultPayload;
    this.broadcast("potato_result", resultPayload);
  }

  // ── Payloads ──────────────────────────────────────────────────────────────

  private _explodedPayload() {
    const rd = this.round!;
    return {
      holderId: rd.holderId,
      holderName: this.room.state.players.get(rd.holderId)?.name ?? "Unknown",
      targetId: rd.targetId,
      targetName: this.room.state.players.get(rd.targetId)?.name ?? "Unknown",
      passCount: rd.passCount,
    };
  }

  private _voteStartPayload(durationMs: number) {
    const rd = this.round!;
    return {
      holderId: rd.holderId,
      holderName: this.room.state.players.get(rd.holderId)?.name ?? "Unknown",
      targetId: rd.targetId,
      targetName: this.room.state.players.get(rd.targetId)?.name ?? "Unknown",
      durationMs,
      serverTimestamp: Date.now(),
    };
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  /** G07-3: base fuse for the round, scaled by a seeded jitter factor. */
  private _fuseMs(roundNum: number, rng: () => number): number {
    const base = Math.max(MIN_TIMER_MS, BASE_TIMER_MS - (roundNum - 1) * TIMER_DECREMENT_MS);
    const factor = FUSE_JITTER_MIN + rng() * (FUSE_JITTER_MAX - FUSE_JITTER_MIN);
    return Math.max(MIN_TIMER_MS, Math.round(base * factor));
  }

  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /** Active AND currently connected — the only valid potato devices/targets (G07-2). */
  private _connectedPlayers(): PlayerState[] {
    return this._activePlayers().filter((p) => p.isConnected);
  }

  private _randomPlayer<T>(players: T[], rng: () => number): T {
    return players[Math.floor(rng() * players.length)];
  }

  private _randomPlayerExcluding(
    players: { id: string; name: string }[],
    excludeIds: string[],
    rng: () => number,
  ) {
    const eligible = players.filter((p) => !excludeIds.includes(p.id));
    if (eligible.length === 0) return players[0];
    return eligible[Math.floor(rng() * eligible.length)];
  }

  private _clearTimerInterval(): void {
    if (this.timerInterval) {
      clearInterval(this.timerInterval);
      this.timerInterval = null;
    }
  }

  private _registerTimer(timer: ReturnType<typeof setTimeout>): void {
    this._extraTimers.push(timer);
  }

  private _waitBlockingVoterIds(): string[] {
    // M36: only CONNECTED players are eligible voters. `getWaitBlockingPlayers`
    // includes disconnected-but-not-dropped players (within the reconnect
    // grace window), which made the "X/Y voted" tally stall — a disconnected
    // player can never vote, so Y never reached X.
    return [...this.room.state.players.values()]
      .filter((player) => this.isPlayerActive(player) && player.isConnected)
      .map((player) => player.id);
  }

  private _votesInCount(): number {
    const eligibleVoterIds = new Set(this._waitBlockingVoterIds());
    let votesIn = 0;
    for (const voterId of this.round?.votes.keys() ?? []) {
      if (eligibleVoterIds.has(voterId)) votesIn += 1;
    }
    return votesIn;
  }

  private _allVotesIn(): boolean {
    const eligibleVoterIds = this._waitBlockingVoterIds();
    return eligibleVoterIds.every((playerId) => this.round?.votes.has(playerId));
  }
}
