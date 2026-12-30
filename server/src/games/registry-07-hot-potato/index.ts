/**
 * server/src/games/registry-07-hot-potato/index.ts
 *
 * "Hot Potato" — physical pass-the-phone party game.
 *
 * Mechanic
 * ────────
 * - One random phone is "the potato" for the ENTIRE round.
 * - That phone's screen shows the name of the player to physically pass to;
 *   the TV shows it too ("→ SAM!").
 * - The physical receiver taps "I'm <name> — I have it!" on the potato phone,
 *   and a new target appears on the same phone.
 * - A hidden fuse burns down. Its length is never sent; the server only
 *   broadcasts three coarse heat levels (at jittered fractions of the fuse) so
 *   the room can feel it getting hotter.
 * - When the fuse runs out the potato explodes. The BOOM stays on screen for
 *   EXPLOSION_REVEAL_MS before the vote opens.
 *
 * Fair vote
 * ─────────
 * - The two accused — whoever held the potato and whoever it was heading to —
 *   don't vote. Everyone else votes from their OWN phone.
 * - The potato phone belongs to someone; at the boom it is usually in an
 *   accused player's hand. It only votes once its owner has taken it back
 *   (`potato_reclaim`, a hold-to-confirm "I'm <owner>" step on that phone).
 * - A tie, no votes, or nobody left to judge (2 players, or every bystander
 *   offline) means the holder takes the hit: they had the potato. So with 2
 *   players there is no vote at all, and with 3 the one bystander decides.
 *
 * Scoring (applied when the result is shown, so the TV standings match)
 * ───────
 * - Voted loser:                         −50
 * - Everyone else:                       +50
 * - Fastest hands (lowest average hand-off time, see below):  +25
 *   A hand-off is timed from the moment the potato phone shows a name until
 *   that person accepts; it is credited to the player who passed it. A
 *   disputed ("Not me") pass is removed.
 * - Practice round: shown, never banked.
 *
 * Server messages → clients:
 *   "potato_round_start"  { potatoDeviceId, potatoDeviceName }
 *   "potato_target"       { holderId, holderName, targetId, targetName, passNumber }  (everyone)
 *   "potato_show_target"  { targetId, targetName, passNumber }  (potato phone only)
 *   "potato_heat"         { level: 1 | 2 | 3 }
 *   "potato_accepted"     { acceptorId, acceptorName, giverId, passNumber, disputeMs, handoffMs }
 *   "potato_pass_disputed" { disputerId, disputerName, holderId, holderName, passNumber }
 *   "potato_play_sound"   {}  (potato phone only, at the boom)
 *   "potato_exploded"     { holderId, holderName, targetId, targetName, passCount, juryExpected }
 *   "potato_vote_start"   { holderId, holderName, targetId, targetName, potatoDeviceId,
 *                           potatoDeviceName, voterIds, durationMs, serverTimestamp }
 *   "potato_reclaimed"    {}  (potato phone only: its owner may vote now)
 *   "potato_vote_confirmed" {}
 *   "potato_vote_update"  { votesIn, totalVoters, votedIds }
 *   "potato_result"       PotatoResultPayload
 *   "round_skipped"       { reason }
 *
 * Client messages ← players:
 *   { action: "potato_accept", passNumber }   (passNumber = the pass shown)
 *   { action: "potato_not_me" }              (from the credited player's OWN phone)
 *   { action: "potato_reclaim" }             (potato phone, during the vote)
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
 * Heat levels 1–3: the fraction of the fuse at which each starts, and how far
 * (±) that fraction is jittered per round. The ranges never overlap, and only
 * the level is sent, so the room feels the fuse shortening without learning
 * when it ends.
 */
const HEAT_STEPS: ReadonlyArray<readonly [at: number, jitter: number]> = [
  [0.55, 0.05],
  [0.78, 0.04],
  [0.91, 0.03],
];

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

/** How often to check hidden timer / heat / disconnects (ms). */
const TIMER_TICK_MS = 500;

/** How long the explosion stays on screen before the vote opens (ms). */
const EXPLOSION_REVEAL_MS = 3_000;

/** Duration of the voting phase (ms). */
const VOTING_DURATION_MS = 20_000;

/** Time to display results before moving on (ms). */
const RESULTS_DISPLAY_MS = 5_000;

/** Points for surviving (not the voted loser). */
const SURVIVAL_POINTS = 50;

/** Points deducted from the voted loser. */
const LOSER_PENALTY = 50;

/** Bonus for the player with the fastest average hand-off this round. */
const FASTEST_HANDS_BONUS = 25;

// ── Per-round tracking ────────────────────────────────────────────────────────

/** One standing pass: who passed it and how long the hand-off took. */
interface HandoffSample {
  giverId: string;
  ms: number;
}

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

  /** Per-player count of passes received (round stats). */
  passCounts: Map<string, number>;

  /** Hand-off time of every standing pass, in order (fastest-hands bonus). */
  handoffs: HandoffSample[];

  /** Epoch ms at which heat levels 1, 2, 3 start. */
  heatAt: number[];

  /** Current heat level (0 = cool, 3 = about to blow). */
  heat: number;

  /** Votes: voterId → who they blame (holderId or targetId). */
  votes: Map<string, string>;

  /** Whether voting phase is active. */
  votingOpen: boolean;

  /** Eligible voters when the vote opened (0: no vote was held). */
  juryCount: number;

  /** The potato phone's owner took it back and may vote from it. */
  deviceReclaimed: boolean;

  /** Round number (used to seed per-round RNG picks). */
  roundNum: number;

  /** Seed namespace for this round's picks (game nonce + round + practice). */
  seedKey: string;
}

/**
 * How the loser was decided: a majority, a tie, no votes cast, or nobody
 * neutral left to judge. Every case but "vote" puts the hit on the holder.
 */
type PotatoVerdict = "vote" | "tie" | "no_votes" | "no_jury";

interface PotatoResultPayload {
  loserId: string;
  loserName: string;
  loserPenalty: number;
  survivalPoints: number;
  scores: Record<string, number>;
  passCount: number;
  holderId: string;
  targetId: string;
  holderVotes: number;
  targetVotes: number;
  verdict: PotatoVerdict;
  fastestId: string | null;
  fastestName: string | null;
  fastestAvgMs: number;
  fastestPasses: number;
  fastestBonus: number;
  /** Practice round: shown, never banked. */
  practice: boolean;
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

  /**
   * The round's score changes. Applied as the result is broadcast (scored
   * rounds only), so `state.players[*].score` already matches the verdict on
   * screen; `scoreRound` applies anything left over.
   */
  private pendingScores: Map<string, number> = new Map();
  /** Names of players who dropped out during this game (their slot is gone). */
  private _droppedNames = new Map<string, string>();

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

    // ── 1. Calculate the hidden fuse and its heat steps (G07-3) ────────────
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
      handoffs: [],
      heatAt: this._heatTimes(now, timerMs, seededRng(stringSeed(`${seedKey}:heat`))),
      heat: 0,
      votes: new Map(),
      votingOpen: false,
      juryCount: 0,
      deviceReclaimed: false,
      roundNum,
      seedKey,
    };

    // ── 3. Notify all clients about the round starting ─────────────────────
    // Tell everyone which phone is the potato and who it's heading to (never
    // the fuse length).
    this.broadcast("potato_round_start", {
      potatoDeviceId: potatoPlayer.id,
      potatoDeviceName: potatoPlayer.name,
    });
    this.broadcast("potato_target", this._targetPayload(this.round));

    // Tell the potato device who to pass to (with the pass token it accepts)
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
    if (!this.round || this.isCancelled()) return;

    // ── 6. Hold the BOOM on screen before anyone has to vote ───────────────
    await this.delay(EXPLOSION_REVEAL_MS);
    if (!this.round || this.isCancelled()) return;

    // ── 7. Voting phase (skipped when nobody neutral can vote) ─────────────
    await this._runVotingPhase();
    if (!this.round || this.isCancelled()) return;

    // ── 8. Results ─────────────────────────────────────────────────────────
    this._computeAndBroadcastResults();

    await this.delay(RESULTS_DISPLAY_MS);
  }

  protected override scoreRound(_round: number): void {
    // Normally already applied with the result (see `_computeAndBroadcastResults`).
    this._applyPendingScores();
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
      case "potato_reclaim":
        this._handleReclaim(client);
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
      if (result.fastestId === oldId) result.fastestId = newId;
      if (result.holderId === oldId) result.holderId = newId;
      if (result.targetId === oldId) result.targetId = newId;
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
    for (const sample of rd.handoffs ?? []) {
      if (sample.giverId === oldId) sample.giverId = newId;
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
    // Their slot is about to go: keep the name for this game's verdicts.
    const leaving = this.room.state.players.get(sessionId);
    if (leaving) this._droppedNames.set(sessionId, leaving.name);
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
    // potato phone's pass token, a voter's confirmation) are keyed by
    // sessionId and so never reach a display.
    if (this.skipReason) {
      client.send("round_skipped", { reason: this.skipReason });
      return;
    }

    const rd = this.round;
    if (!rd) return;

    if (!rd.exploded) {
      client.send("potato_round_start", {
        potatoDeviceId: rd.potatoDeviceId,
        potatoDeviceName: this._nameOf(rd.potatoDeviceId),
      });
      if (rd.passCount > 0) {
        client.send("potato_accepted", this._acceptedPayload(rd));
      }
      client.send("potato_target", this._targetPayload(rd));
      if (rd.heat > 0) client.send("potato_heat", { level: rd.heat });
      if (client.sessionId === rd.potatoDeviceId) {
        client.send("potato_show_target", {
          targetId: rd.targetId,
          targetName: this._nameOf(rd.targetId),
          passNumber: rd.passCount,
        });
      }
      return;
    }

    if (rd.votingOpen) {
      client.send("potato_vote_start", this._voteStartPayload(Math.max(0, this.votingEndsAt - Date.now())));
      client.send("potato_vote_update", this._voteUpdatePayload());
      if (client.sessionId === rd.potatoDeviceId && rd.deviceReclaimed) client.send("potato_reclaimed", {});
      if (rd.votes.has(client.sessionId)) client.send("potato_vote_confirmed", {});
      return;
    }

    // Results phase — replay the cached round result.
    if (this.lastResultPayload) {
      client.send("potato_result", this.lastResultPayload);
      return;
    }

    // Exploded, voting not open yet (the BOOM hold).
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
    const now = Date.now();
    if (now - rd.targetShownAt < MIN_PASS_INTERVAL_MS) return;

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

    // Record the pass, timed from when this name was shown, for the passer.
    rd.passCount++;
    rd.handoffs.push({ giverId: rd.holderId, ms: now - rd.targetShownAt });

    const count = (rd.passCounts.get(rd.targetId) ?? 0) + 1;
    rd.passCounts.set(rd.targetId, count);

    // The previous target is now the holder
    const previousTarget = rd.targetId;
    rd.previousHolderId = rd.holderId;
    rd.lastPassAt = now;
    rd.holderId = previousTarget;
    rd.lastAcceptorName = acceptor.name;

    // Broadcast that the pass was accepted
    this.broadcast("potato_accepted", this._acceptedPayload(rd));

    // Pick a new target (excluding the current holder). Seed per pass, not per
    // round, so each new target is a fresh pick.
    this._retarget([rd.holderId]);
  }

  private _acceptedPayload(rd: RoundData) {
    const last = rd.handoffs[rd.handoffs.length - 1];
    return {
      acceptorId: rd.holderId,
      acceptorName: rd.lastAcceptorName,
      giverId: last?.giverId ?? "",
      passNumber: rd.passCount,
      disputeMs: rd.lastPassAt ? Math.max(0, rd.lastPassAt + DISPUTE_WINDOW_MS - Date.now()) : 0,
      handoffMs: last?.ms ?? 0,
    };
  }

  private _targetPayload(rd: RoundData) {
    return {
      holderId: rd.holderId,
      holderName: this._nameOf(rd.holderId),
      targetId: rd.targetId,
      targetName: this._nameOf(rd.targetId),
      passNumber: rd.passCount,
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
    rd.handoffs.pop(); // the undone pass doesn't count toward fastest hands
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
      disputerId: disputer.id,
      disputerName: disputer.name,
      holderId: previous.id,
      holderName: previous.name,
      passNumber: rd.passCount,
    });
    this.broadcast("potato_target", this._targetPayload(rd));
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

    // Show the new target on the TV and every phone…
    this.broadcast("potato_target", this._targetPayload(rd));
    // …and on the potato device, with the pass token its Accept sends back.
    this.send(rd.potatoDeviceId, "potato_show_target", {
      targetId: newTarget.id,
      targetName: newTarget.name,
      passNumber: rd.passCount,
    });
  }

  /**
   * The potato phone's owner has it back (a hold-to-confirm "I'm <owner>" on
   * that phone). Until then the potato phone can't vote: at the boom it is in
   * an accused player's hand.
   */
  private _handleReclaim(client: Client): void {
    const rd = this.round;
    if (!rd || !rd.votingOpen || rd.deviceReclaimed) return;
    if (client.sessionId !== rd.potatoDeviceId) return;
    if (client.sessionId === rd.holderId || client.sessionId === rd.targetId) return;
    rd.deviceReclaimed = true;
    this.send(client.sessionId, "potato_reclaimed", {});
  }

  /**
   * During voting, a bystander votes from their OWN phone for who should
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

    // Fair vote: the accused don't judge themselves, the potato phone only
    // votes once its owner has it back, and only players (not displays) vote.
    if (voterId === rd.holderId || voterId === rd.targetId) return;
    if (voterId === rd.potatoDeviceId && !rd.deviceReclaimed) return;
    const voter = this.room.state.players.get(voterId);
    if (!voter || !this.isPlayerActive(voter)) return;

    rd.votes.set(voterId, targetId);

    this.send(voterId, "potato_vote_confirmed", {});
    this.broadcast("potato_vote_update", this._voteUpdatePayload());
  }

  // ── Timer ─────────────────────────────────────────────────────────────────

  private _timerTick(): void {
    const rd = this.round;
    if (!rd || rd.exploded) return;

    const now = Date.now();

    // Check for a disconnected potato device
    this._checkHolderDisconnect();
    if (rd.exploded) return;

    // G07-2: the target left the game (grace expired) — pick someone present.
    const target = this.room.state.players.get(rd.targetId);
    if (!target || !this.isPlayerActive(target)) this._retarget([rd.targetId]);

    // Heat up a level at a time (never the fuse itself).
    while (rd.heat < rd.heatAt.length && now >= rd.heatAt[rd.heat]) {
      rd.heat++;
      this.broadcast("potato_heat", { level: rd.heat });
    }

    if (rd.timerEndsAt - now <= 0) {
      this._explode();
    }
  }

  /**
   * If the potato device stays disconnected, nobody can accept passes any
   * more — explode. This shouldn't normally happen since the potato phone is
   * physical, but handles a phone sleeping / losing connection. A short blip
   * (< POTATO_DEVICE_DISCONNECT_GRACE_MS) is tolerated (G07-2); an unknown
   * disconnect time is treated as expired. A device whose owner is no longer
   * active (eliminated, or sitting out: the room drops its input) can't take
   * passes either, connected or not.
   */
  private _checkHolderDisconnect(): void {
    const rd = this.round;
    if (!rd || rd.exploded) return;

    const potatoDevice = this.room.state.players.get(rd.potatoDeviceId);
    if (potatoDevice && this.isPlayerActive(potatoDevice)) {
      if (potatoDevice.isConnected) return;
      if (
        potatoDevice.disconnectedAt > 0 &&
        Date.now() - potatoDevice.disconnectedAt < POTATO_DEVICE_DISCONNECT_GRACE_MS
      ) {
        return;
      }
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

    // Tell the potato phone to play the explosion (sound + heavy haptics)
    this.send(rd.potatoDeviceId, "potato_play_sound", {});

    this.broadcast("potato_exploded", this._explodedPayload());

    // Resolve to move on to the BOOM hold and the vote
    if (this.roundResolve) {
      this.roundResolve();
      this.roundResolve = null;
    }
  }

  // ── Voting phase ──────────────────────────────────────────────────────────

  private async _runVotingPhase(): Promise<void> {
    const rd = this.round;
    if (!rd) return;

    // Nobody neutral to judge (2 players, or every bystander offline): no
    // vote — the holder takes the hit (verdict "no_jury").
    rd.juryCount = this._waitBlockingVoterIds().length;
    if (rd.juryCount === 0) return;

    rd.votingOpen = true;
    const votingDurationMs = this.scaleTimerMs(VOTING_DURATION_MS);
    this.votingEndsAt = Date.now() + votingDurationMs;

    this.broadcast("potato_vote_start", this._voteStartPayload(votingDurationMs));
    // Seed the "0 / N voted" progress so the TV shows it before the first vote.
    this.broadcast("potato_vote_update", this._voteUpdatePayload());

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
      timeout = setTimeout(finish, votingDurationMs);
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

    // Tally votes. Only the holder and the target can be blamed.
    let holderVotes = 0;
    let targetVotes = 0;
    for (const blameId of rd.votes.values()) {
      if (blameId === rd.holderId) holderVotes++;
      else if (blameId === rd.targetId) targetVotes++;
    }

    // A majority decides; a tie, no votes or no jury put it on the holder
    // (they had the potato).
    const loserId = targetVotes > holderVotes ? rd.targetId : rd.holderId;
    const verdict: PotatoVerdict =
      rd.juryCount === 0
        ? "no_jury"
        : holderVotes + targetVotes === 0
          ? "no_votes"
          : holderVotes === targetVotes
            ? "tie"
            : "vote";

    const fastest = this._fastestHands(rd, players);

    // Score each player
    for (const player of players) {
      let points = player.id === loserId ? -LOSER_PENALTY : SURVIVAL_POINTS;
      if (fastest && player.id === fastest.id) points += FASTEST_HANDS_BONUS;
      scores[player.id] = points;
    }
    // The loser's own phone dropped out (before or after the boom): they
    // were still the one holding, or blamed for, the potato phone, and
    // leaving doesn't dodge the hit (awardPoints lands it on their parked
    // score, or their new slot).
    if (loserId && !(loserId in scores)) scores[loserId] = -LOSER_PENALTY;

    this.pendingScores.clear();
    for (const [id, pts] of Object.entries(scores)) {
      this.pendingScores.set(id, pts);
    }
    // Bank the round now (scored rounds only), so the standings everyone sees
    // next to this verdict already include it.
    const practice = this.isPracticeRoundNow();
    if (!practice) this._applyPendingScores();

    const resultPayload: PotatoResultPayload = {
      loserId,
      loserName: this._nameOf(loserId),
      loserPenalty: LOSER_PENALTY,
      survivalPoints: SURVIVAL_POINTS,
      scores,
      passCount: rd.passCount,
      holderId: rd.holderId,
      targetId: rd.targetId,
      holderVotes,
      targetVotes,
      verdict,
      fastestId: fastest?.id ?? null,
      fastestName: fastest ? this._nameOf(fastest.id) : null,
      fastestAvgMs: fastest ? Math.round(fastest.avgMs) : 0,
      fastestPasses: fastest?.passes ?? 0,
      fastestBonus: FASTEST_HANDS_BONUS,
      practice,
    };
    // Cache so sendRoundStateSync can replay it to a mid-results reconnect.
    this.lastResultPayload = resultPayload;
    this.broadcast("potato_result", resultPayload);
  }

  /**
   * The player whose passes this round had the lowest average hand-off time
   * (ties: more passes, then whoever passed first). Null with no passes.
   */
  private _fastestHands(
    rd: RoundData,
    players: PlayerState[],
  ): { id: string; avgMs: number; passes: number } | null {
    const activeIds = new Set(players.map((p) => p.id));
    const totals = new Map<string, { sum: number; n: number }>();
    for (const { giverId, ms } of rd.handoffs) {
      if (!activeIds.has(giverId)) continue;
      const t = totals.get(giverId) ?? { sum: 0, n: 0 };
      t.sum += ms;
      t.n += 1;
      totals.set(giverId, t);
    }
    let best: { id: string; avgMs: number; passes: number } | null = null;
    for (const [id, { sum, n }] of totals) {
      const avgMs = sum / n;
      if (!best || avgMs < best.avgMs || (avgMs === best.avgMs && n > best.passes)) {
        best = { id, avgMs, passes: n };
      }
    }
    return best;
  }

  private _applyPendingScores(): void {
    // RES-02: by the id the round knew them by (reaches a dropped player's
    // parked record, or a returner's new slot).
    for (const [playerId, points] of this.pendingScores.entries()) {
      this.awardPoints(playerId, points);
    }
    this.pendingScores.clear();
  }

  // ── Payloads ──────────────────────────────────────────────────────────────

  /** A player's name, also for one who dropped out during this game. */
  private _nameOf(id: string): string {
    return this.room.state.players.get(id)?.name ?? this._droppedNames.get(id) ?? "Unknown";
  }

  private _explodedPayload() {
    const rd = this.round!;
    return {
      holderId: rd.holderId,
      holderName: this._nameOf(rd.holderId),
      targetId: rd.targetId,
      targetName: this._nameOf(rd.targetId),
      passCount: rd.passCount,
      // Whether a vote will follow the BOOM hold (false with nobody neutral left to judge).
      juryExpected: this._waitBlockingVoterIds().length > 0,
    };
  }

  private _voteStartPayload(durationMs: number) {
    const rd = this.round!;
    return {
      holderId: rd.holderId,
      holderName: this._nameOf(rd.holderId),
      targetId: rd.targetId,
      targetName: this._nameOf(rd.targetId),
      potatoDeviceId: rd.potatoDeviceId,
      potatoDeviceName: this._nameOf(rd.potatoDeviceId),
      voterIds: this._waitBlockingVoterIds(),
      durationMs,
      serverTimestamp: Date.now(),
    };
  }

  private _voteUpdatePayload() {
    const eligible = this._waitBlockingVoterIds();
    const votedIds = eligible.filter((id) => this.round?.votes.has(id));
    return { votesIn: votedIds.length, totalVoters: eligible.length, votedIds };
  }

  // ── Utilities ─────────────────────────────────────────────────────────────

  /** G07-3: base fuse for the round, scaled by a seeded jitter factor. */
  private _fuseMs(roundNum: number, rng: () => number): number {
    const base = Math.max(MIN_TIMER_MS, BASE_TIMER_MS - (roundNum - 1) * TIMER_DECREMENT_MS);
    const factor = FUSE_JITTER_MIN + rng() * (FUSE_JITTER_MAX - FUSE_JITTER_MIN);
    return Math.max(MIN_TIMER_MS, Math.round(base * factor));
  }

  /** Epoch ms at which heat levels 1–3 start for a fuse lit at `start`. */
  private _heatTimes(start: number, fuseMs: number, rng: () => number): number[] {
    return HEAT_STEPS.map(([at, jitter]) => start + Math.round(fuseMs * (at + (rng() * 2 - 1) * jitter)));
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

  /**
   * The jury: connected bystanders. The holder and the target are on trial
   * and don't vote. M36: only CONNECTED players count — a disconnected
   * player can never vote, so the "X/Y voted" tally used to stall.
   */
  private _waitBlockingVoterIds(): string[] {
    const rd = this.round;
    return [...this.room.state.players.values()]
      .filter(
        (player) =>
          this.isPlayerActive(player) &&
          player.isConnected &&
          player.id !== rd?.holderId &&
          player.id !== rd?.targetId,
      )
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
