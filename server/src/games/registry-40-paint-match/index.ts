/**
 * server/src/games/registry-40-paint-match/index.ts
 *
 * "Paint Match" — colour-mixing party game.
 *
 * Game Rules
 * ──────────
 * The server generates a random target RGB colour displayed on the TV.
 * Each player's phone shows a colour-mixing canvas with five virtual paint
 * buckets: red, yellow, blue, white, and black.  Players adjust the amount
 * of each paint to blend a custom colour in real time.  When satisfied, they
 * submit their mix.  Once everyone has submitted (or the timer expires),
 * the server computes the perceptual colour distance (CIE76 deltaE) between
 * each player's mix and the target, ranking players closest → farthest.
 *
 * Server Flow
 * ───────────
 *   onLoad()      — reset scores, clear previous targets
 *   runRound(n)   — generate target → broadcast target → wait for submissions
 *                    or timer → compute distances → broadcast results
 *   scoreRound(n) — apply round scores to player state
 *   handleInput() — handle "mix_update" (throttled preview) and "mix_submit"
 *
 * Message Protocol
 * ────────────────
 *   Server → All:
 *     "color_target"   { roundId, targetRGB: [r,g,b], endsInMs }
 *                       (endsInMs: time left to mix, so screens run the
 *                       countdown on their own clock — no server-clock skew)
 *     "round_results"  { roundId, targetRGB, rankings: RoundResult[] }
 *                       (each ranking carries `playerName`, so a player who
 *                       dropped out after locking in still has a name)
 *     "submit_count"   { submitted, total, submittedIds, playerIds }
 *                       (ids drive the TV's "who's still mixing" stickers)
 *
 *   Server → one phone (round-state resync only):
 *     "color_mix_sync" { mix, submitted, mixRGB }
 *
 *   Client → Server (via handleInput):
 *     { action: "mix_update",  mix: PaintMix }   (sent only when the mix changes)
 *     { action: "mix_submit",  mix: PaintMix }
 *
 * The phone shows the target too whenever no TV is connected, so a round can
 * still be played if the display drops mid-game.
 *
 * Drops (RES-02): a player who drops out after locking in their colour keeps
 * it for the rest of the round — it is ranked, shown and scored like everyone
 * else's, and `scoreRound` credits it with `awardPoints`. A mix they never
 * locked in goes with them. The submit count and the "everyone submitted"
 * wait only count players still here.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import {
  PaintMix,
  RGB,
  RoundResult,
  mixToRGB,
  deltaE,
  computeScore,
  isEmptyMix,
  rankResults,
  generateTarget,
} from "./colorUtils";
import { seededRng, stringSeed } from "../../utils/rng";

// ── Constants ─────────────────────────────────────────────────────────────────

/** Default mixing time (s); the host's timeLimitSecs (10–300) overrides it. */
const DEFAULT_TIME_LIMIT_SECS = 60;

/**
 * Time to display results between rounds (ms): the TV reveals the cards
 * last place first (capped at about 2.5 s for 16 players), then the winner
 * lands with a crown, and the room still needs a moment to read it.
 */
const RESULTS_DISPLAY_MS = 8_000;

/** Default paint mix (no paint = white canvas). */
const EMPTY_MIX: PaintMix = { red: 0, yellow: 0, blue: 0, white: 0, black: 0 };

// ── Per-round tracking ────────────────────────────────────────────────────────

interface PlayerSubmission {
  /** Kept with the colour: the player may drop out before the reveal. */
  playerName: string;
  mix: PaintMix;
  rgb: RGB;
  distance: number;
  score: number;
  noPaint: boolean;
}

interface RoundData {
  targetRGB: RGB;
  /** Last known mix for each player (updated on mix_update). */
  currentMixes: Map<string, PaintMix>;
  /** Locked submissions. */
  submissions: Map<string, PlayerSubmission>;
  /** Epoch ms when mixing ends (sent to clients as a relative `endsInMs`). */
  endsAt: number;
  /** `round_results` payload once revealed (replayed by the round-state sync). */
  resultsPayload: { roundId: number; targetRGB: RGB; rankings: RoundResult[] } | null;
}

// ── Game class ────────────────────────────────────────────────────────────────

export default class PaintMatchGame extends BaseGame {
  // ── Plugin metadata ─────────────────────────────────────────────────────

  static override requiresTV = true;
  // This game has no bracket path (no matchMode handling, no runBracketWaves) —
  // the previous `supportsBracket = true` advertised a 1v1 mode that would
  // silently run as FFA. Real bracket games also set `bracketCapable = true`.
  static override supportsBracket = false;
  static override defaultRoundCount = 5;
  static override minRounds = 1;
  static override maxRounds = 10;
  /** Mirror GameMeta bounds (2/16) so GammaRoom's S17 lobby gating enforces them. */
  static override minPlayers = 2;
  static override maxPlayers = 16;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;

  /** P9: 60 s of slider fiddling dragged; the room's 60 s default no longer applies. */
  static override defaultTimeLimitSecs = DEFAULT_TIME_LIMIT_SECS;

  static override activityLevel: "none" | "some" | "full" = "none";
  static override requiresSameRoom = false;

  // ── Instance state ────────────────────────────────────────────────────────

  private roundData: RoundData | null = null;
  private previousTargets: RGB[] = [];
  private roundResults: RoundResult[] = [];

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  protected override async onLoad(): Promise<void> {
    this.previousTargets = [];
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
  }

  protected override async runRound(round: number): Promise<void> {
    const players = this._activePlayers();
    // Clear prior-round results up-front: if this round early-returns (no active
    // players) scoreRound would otherwise re-award the previous round's points.
    // GX-03: also drop the previous round's data so a sync can't replay it.
    this.roundResults = [];
    this.roundData = null;
    if (players.length === 0) return;

    // 1. Generate target colour (distinct from previous rounds)
    const targetRng = seededRng(stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:target`));
    const targetRGB = generateTarget(this.previousTargets, targetRng).rgb;
    this.previousTargets.push(targetRGB);

    // 2. Initialise round data
    const roundDurationMs = this.scaleTimerMs(
      (this.room.state.gameConfig.timeLimitSecs || DEFAULT_TIME_LIMIT_SECS) * 1000,
    );
    this.roundData = {
      targetRGB,
      currentMixes: new Map(),
      submissions: new Map(),
      endsAt: Date.now() + roundDurationMs,
      resultsPayload: null,
    };

    // Set each player's starting mix to empty
    for (const p of players) {
      this.roundData.currentMixes.set(p.id, { ...EMPTY_MIX });
    }

    // 3. Broadcast target to all players (TV + phones)
    this.broadcast("color_target", {
      roundId: round,
      targetRGB,
      endsInMs: roundDurationMs,
    });

    // 4. Broadcast initial submit count
    this._broadcastSubmitCount();

    // 5. Wait for all submissions or timer expiry
    await this._waitForSubmissionsOrTimeout(roundDurationMs);

    // 6. Auto-submit for any player who didn't submit
    this._autoSubmitRemaining();

    // 7. Compute results
    this.roundResults = this._computeResults();

    // 8. Broadcast results
    if (this.roundData) {
      this.roundData.resultsPayload = { roundId: round, targetRGB, rankings: this.roundResults };
    }
    this.broadcast("round_results", {
      roundId: round,
      targetRGB,
      rankings: this.roundResults,
    });

    await this.delay(RESULTS_DISPLAY_MS);
  }

  /** RES-02: by the id the round knew, so a locked-in colour scores after a drop. */
  protected override scoreRound(_round: number): void {
    for (const result of this.roundResults) {
      if (result.score > 0) this.awardPoints(result.playerId, result.score);
    }
  }

  override handleInput(client: Client, data: unknown): void {
    const input = data as {
      action?: unknown;
      mix?: PaintMix;
    };
    if (!input || typeof input.action !== "string") return;

    switch (input.action) {
      case "mix_update":
        this._handleMixUpdate(client, input.mix);
        break;
      case "mix_submit":
        this._handleMixSubmit(client, input.mix);
        break;
    }
  }

  override teardown(): void {
    super.teardown();
    this.roundData = null;
    this.roundResults = [];
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    this._migratePlayerId(oldId, newId);
  }

  /**
   * RES-02: a player who dropped out came back under a new session id. Their
   * locked-in colour (kept by `onPlayerDropped`) and result move to the new
   * id, so a round-state sync shows them under it; they sit out until the
   * next round.
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    this._migratePlayerId(previousId, newId);
  }

  private _migratePlayerId(oldId: string, newId: string): void {
    // GX-08: computed results (scored after the reveal) and the cached
    // results payload carry the session id too — a refresh during the
    // results screen used to forfeit the round's points.
    for (const result of this.roundResults) {
      if (result.playerId === oldId) result.playerId = newId;
    }
    // Migrate in-flight mix + locked submission so a refresh mid-round keeps the
    // player's work (S52). Without this, scoreRound's players.get(result.playerId)
    // missed the submission and the player scored 0.
    if (!this.roundData) return;
    for (const result of this.roundData.resultsPayload?.rankings ?? []) {
      if (result.playerId === oldId) result.playerId = newId;
    }
    if (this.roundData.currentMixes.has(oldId)) {
      const mix = this.roundData.currentMixes.get(oldId)!;
      this.roundData.currentMixes.delete(oldId);
      this.roundData.currentMixes.set(newId, mix);
    }
    if (this.roundData.submissions.has(oldId)) {
      const sub = this.roundData.submissions.get(oldId)!;
      this.roundData.submissions.delete(oldId);
      this.roundData.submissions.set(newId, sub);
    }
    // The TV's sticker strip is keyed by session id: re-send the ids so it
    // doesn't keep showing the old one. (The reconnecting phone itself gets
    // its snapshot through the round-state sync.)
    if (!this.roundData.resultsPayload) this._broadcastSubmitCount();
  }

  /**
   * The reconnect grace expired (or the player left). A colour they locked
   * in stays: it is ranked, shown and scored with the rest (RES-02). A mix
   * they never locked in goes. G40-2: the submit count and the "everyone
   * submitted" check only count players still here, so neither waits on
   * them (nor reads 4/3).
   */
  override onPlayerDropped(sessionId: string): void {
    if (!this.roundData) return;
    this.roundData.currentMixes.delete(sessionId);
    // GammaRoom calls this BEFORE deleting the slot, and after a voluntary
    // leave or a kick the player is still marked connected: leave them out
    // explicitly or the count reads "1/3" instead of "1/2".
    if (!this.roundData.resultsPayload) this._broadcastSubmitCount(sessionId);
  }

  /**
   * M21 / GX-02 / G40-1: idempotent snapshot of the round for a (re)joining
   * client. The target colour lives ONLY on the TV, so a refreshed display
   * must get it back (the room pushes this to displays on join). Phones also
   * get their own mix + submitted state; everyone gets the submit count and,
   * once revealed, the results.
   */
  override sendRoundStateSync(client: Client): void {
    const rd = this.roundData;
    if (this.room.state.phase !== "in_round" || !rd) return;

    client.send("color_target", {
      roundId: this.room.state.currentRound,
      targetRGB: rd.targetRGB,
      endsInMs: rd.resultsPayload ? 0 : Math.max(0, rd.endsAt - Date.now()),
    });

    if (!this.isViewScreenClient(client)) {
      const submission = rd.submissions.get(client.sessionId);
      const mix = submission?.mix ?? rd.currentMixes.get(client.sessionId);
      if (mix) {
        client.send("color_mix_sync", {
          mix,
          submitted: !!submission,
          mixRGB: submission?.rgb ?? null,
        });
      }
    }

    client.send("submit_count", this._submitCount());

    if (rd.resultsPayload) {
      client.send("round_results", rd.resultsPayload);
    }
  }

  // ── Input handlers ────────────────────────────────────────────────────────

  private _handleMixUpdate(client: Client, mix: PaintMix | undefined): void {
    if (!this.roundData || !mix || this.roundData.resultsPayload) return;
    if (!this.room.state.players.has(client.sessionId)) return;
    if (!this._isValidMix(mix)) return;

    // Only accept updates from active, non-submitted players
    if (this.roundData.submissions.has(client.sessionId)) return;

    this.roundData.currentMixes.set(client.sessionId, {
      red: mix.red,
      yellow: mix.yellow,
      blue: mix.blue,
      white: mix.white,
      black: mix.black,
    });
  }

  private _handleMixSubmit(client: Client, mix: PaintMix | undefined): void {
    if (!this.roundData || this.roundData.resultsPayload) return;
    if (!this.room.state.players.has(client.sessionId)) return;

    // Can't submit twice
    if (this.roundData.submissions.has(client.sessionId)) return;

    // Use provided mix or fall back to last known mix
    const finalMix = this._isValidMix(mix)
      ? { red: mix!.red, yellow: mix!.yellow, blue: mix!.blue, white: mix!.white, black: mix!.black }
      : this.roundData.currentMixes.get(client.sessionId) ?? { ...EMPTY_MIX };

    const { rgb, distance, score, noPaint } = this._scoreMix(finalMix);

    this.roundData.submissions.set(client.sessionId, {
      playerName: this.room.state.players.get(client.sessionId)?.name ?? "Player",
      mix: finalMix,
      rgb,
      distance,
      score,
      noPaint,
    });

    // Confirm to the submitting player
    this.send(client.sessionId, "submit_confirmed", {
      mixRGB: rgb,
      distance,
      score,
      ...(noPaint ? { noPaint: true } : {}),
    });

    // Broadcast updated submit count
    this._broadcastSubmitCount();
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  /** Return connected, non-eliminated players. */
  private _activePlayers() {
    return [...this.room.state.players.values()].filter(
      (p) => this.isPlayerActive(p),
    );
  }

  /** Validate that a mix has the required fields and reasonable values. */
  private _isValidMix(mix: PaintMix | undefined | null): mix is PaintMix {
    if (!mix || typeof mix !== "object") return false;
    // M1/S55: `typeof NaN === "number"`, so a NaN component used to pass and
    // permanently corrupt the score (`player.score += NaN`). Require finite
    // numbers, and clamp to the 0..1 mixing range.
    const isFiniteInRange = (v: unknown): v is number =>
      typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
    return (
      isFiniteInRange(mix.red) &&
      isFiniteInRange(mix.yellow) &&
      isFiniteInRange(mix.blue) &&
      isFiniteInRange(mix.white) &&
      isFiniteInRange(mix.black)
    );
  }

  /** Wait until all active players have submitted or timeout elapses. */
  private _waitForSubmissionsOrTimeout(durationMs: number): Promise<void> {
    return new Promise<void>((resolve) => {
      // Perf: both ways out stop both timers and drop them from the teardown
      // list (it grew by two dead handles every round).
      const finish = (): void => {
        clearInterval(check);
        clearTimeout(timeout);
        this.untrackTimer(check);
        this.untrackTimer(timeout);
        resolve();
      };
      const check = setInterval(() => {
        if (this._allSubmitted()) finish();
      }, 200);
      const timeout = setTimeout(finish, durationMs);

      // Register both for cleanup in teardown.
      this.trackTimer(check);
      this.trackTimer(timeout);
    });
  }

  /**
   * Check if every player we are still waiting on has submitted. G40-2: a
   * disconnected player stops blocking after the wait tolerance (not the
   * full 30 s reconnect grace); they are auto-submitted at the deadline.
   */
  private _allSubmitted(): boolean {
    const rd = this.roundData;
    if (!rd) return true;
    const blocking = this.getWaitBlockingPlayers();
    return blocking.length > 0 && blocking.every((p) => rd.submissions.has(p.id));
  }

  /** Auto-submit for players who didn't submit (uses their last known mix). */
  private _autoSubmitRemaining(): void {
    if (!this.roundData) return;
    for (const p of this._activePlayers()) {
      if (this.roundData.submissions.has(p.id)) continue;

      const mix = this.roundData.currentMixes.get(p.id) ?? { ...EMPTY_MIX };
      const { rgb, distance, score, noPaint } = this._scoreMix(mix);

      this.roundData.submissions.set(p.id, {
        playerName: p.name,
        mix,
        rgb,
        distance,
        score,
        noPaint,
      });
    }
  }

  /**
   * A mix with no paint in it renders as white and used to be scored like any
   * other colour, so a player who never touched a slider (or tapped Submit
   * straight away) got over half marks against a mid-tone target — 561 of
   * 1000 in play, next to 574-590 for players who were mixing. No paint now
   * scores nothing and ranks last; white has to come from the white tube.
   */
  private _scoreMix(mix: PaintMix): { rgb: RGB; distance: number; score: number; noPaint: boolean } {
    const rgb = mixToRGB(mix);
    const distance = deltaE(rgb, this.roundData!.targetRGB);
    const noPaint = isEmptyMix(mix);
    return { rgb, distance, score: noPaint ? 0 : computeScore(distance), noPaint };
  }

  /** Compute and rank results for all submitted players. */
  private _computeResults(): RoundResult[] {
    if (!this.roundData) return [];

    const results: RoundResult[] = [];
    for (const [playerId, sub] of this.roundData.submissions) {
      results.push({
        playerId,
        playerName: sub.playerName,
        mixRGB: sub.rgb,
        distance: Math.round(sub.distance * 100) / 100,
        score: sub.score,
        rank: 0, // filled by rankResults
        ...(sub.noPaint ? { noPaint: true } : {}),
      });
    }

    return rankResults(results);
  }

  /**
   * G40-2: count only submissions from players still in the round, so the
   * numerator can never exceed the denominator (4/3). P4: the ids let the TV
   * show who is still mixing (stickers that get a check when they lock in);
   * the mix itself is never sent, so nobody can copy a locked-in colour.
   */
  private _submitCount(excludeId?: string): {
    submitted: number;
    total: number;
    submittedIds: string[];
    playerIds: string[];
  } {
    const rd = this.roundData;
    const active = this._activePlayers().filter((p) => p.id !== excludeId);
    const submittedIds = rd ? active.filter((p) => rd.submissions.has(p.id)).map((p) => p.id) : [];
    return {
      submitted: submittedIds.length,
      total: active.length,
      submittedIds,
      playerIds: active.map((p) => p.id),
    };
  }

  /** Broadcast the current submit count to all clients. */
  private _broadcastSubmitCount(excludeId?: string): void {
    if (!this.roundData) return;
    this.broadcast("submit_count", this._submitCount(excludeId));
  }

}
