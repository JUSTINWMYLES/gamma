/**
 * server/src/games/registry-35-bird-flight/index.ts
 *
 * Bird Flight — pairs of players are the two wings of one bird.
 *
 * Flow (see docs/registry/registry-35-bird-flight.md):
 *   instructions → naming (in_round, round 0: each team picks a two- or
 *   three-word name, live) → named (3 s) → per round: countdown →
 *   preflight (3 s, wings already respond on the TV) → flight (the lobby
 *   time limit, 30–90 s) → results (7 s, 9 s after the last round) →
 *   round_end.
 *
 * Phones send flap summaries (`flap`: amplitude 0–1, rate Hz) at ~10 Hz;
 * the server runs the physics at 25 Hz on one seeded course shared by every
 * team and streams compact `bird_tick`s to the TVs at 12.5 Hz. Phones show
 * nothing during the flight and only get the events they buzz for.
 *
 * All game state is in this class (no Schema fields); reconnecting phones
 * and TVs get snapshots through sendRoundStateSync. A player who drops out
 * and comes back flies their bird again from the next round.
 */

import { Client } from "@colyseus/core";
import { BaseGame } from "../BaseGame";
import { stringSeed } from "../../utils/rng";
import {
  DEFAULT_FLIGHT_SECS,
  TEAM_COLORS,
  clamp01,
  clampFlightSecs,
  combineWings,
  dedupeNames,
  flapPower,
  generateCourse,
  joinName,
  makeTeams,
  metres,
  newBird,
  normalizeWord,
  rankFlights,
  slotFor,
  stepBird,
  suggestionsFor,
  R_MAX,
  type Bird,
  type Course,
  type NameWords,
  type RankedOutcome,
  type Role,
  type Wings,
} from "./birdFlightLogic";

// ── Timing ───────────────────────────────────────────────────────────────────

/** Physics tick (25 Hz). */
export const TICK_MS = 40;
/** Every Nth physics tick goes to the TVs (12.5 Hz). */
const BROADCAST_EVERY = 2;
/** Clients mount the game component before the naming broadcast. */
const MOUNT_GRACE_MS = 800;
/** Naming time limit, and how long the final names stay up. */
export const NAMING_MS = 60_000;
export const NAMED_MS = 3_000;
/** Pre-flight beat (wings out, wings already respond). */
export const PREFLIGHT_MS = 3_000;
/** The results podium per round, and after the last round. */
export const RESULTS_MS = 7_000;
export const FINAL_RESULTS_MS = 9_000;
/** Once every bird is in the nest, the flight ends after this beat. */
const ALL_NESTED_HOLD_MS = 1_500;
/** Flap messages closer together than this are dropped (per player). */
export const FLAP_MIN_INTERVAL_MS = 60;
/** A flap summary older than this counts as not flapping. */
export const FLAP_STALE_MS = 500;
/** Power smoothing time constant (s). */
const POWER_TAU_S = 0.18;
/** A wing whose player has been disconnected this long is empty. */
export const EMPTY_WING_MS = 3_000;
/** Polling step for the naming / flight waits. */
const POLL_MS = 100;

type SubPhase = "naming" | "named" | "preflight" | "flight" | "results";

interface Member {
  id: string;
  role: Role;
}

interface Team {
  id: number;
  color: number;
  members: Member[];
  words: NameWords;
  /** Players who locked the name in (cleared when any word changes). */
  locks: Set<string>;
  /** Suggestions per member id. */
  suggestions: Map<string, string[]>;
}

/** RES-02: where a dropped player sat, so they can come back to it. */
interface BirdSeat {
  teamId: number;
  role: Role;
}

interface FlapInput {
  a: number;
  r: number;
  m: "motion" | "tap";
  at: number;
}

interface ResultsPayload {
  round: number;
  practice: boolean;
  final: boolean;
  nest: number;
  ranking: RankedOutcome[];
  totals: { teamId: number; total: number }[];
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export default class BirdFlightGame extends BaseGame {
  static override requiresTV = true;
  static override supportsBracket = false;
  static override minPlayers = 2;
  static override maxPlayers = 16;
  static override defaultRoundCount = 3;
  static override minRounds = 1;
  static override maxRounds = 5;
  static override defaultTimeLimitSecs = DEFAULT_FLIGHT_SECS;
  static override hasInstructionsPhase = true;
  static override instructionsDelivery = "broadcast" as const;
  static override activityLevel: "none" | "some" | "full" = "full";
  static override requiresSameRoom = true;

  private teams: Team[] = [];
  private sub: SubPhase = "naming";
  private subEndsAt = 0;
  private subTotalMs = 0;
  private namingDone = false;

  private flightSecs = DEFAULT_FLIGHT_SECS;
  private course: Course | null = null;
  private birds = new Map<number, Bird>();
  /** Latest wings per team (for the TV ticks). */
  private wings = new Map<number, Wings>();
  private flightStartAt = 0;
  private nestOrder = new Map<number, number>();
  private allNestedAt = 0;

  private inputs = new Map<string, FlapInput>();
  private power = new Map<string, number>();

  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private tickCount = 0;
  private lastTickAt = 0;
  private roundToken = 0;

  private results: ResultsPayload | null = null;
  private roundPoints = new Map<number, number>();
  private teamTotals = new Map<number, number>();

  /** RES-02: dropped player id → the bird and seat they had, for a later return. */
  private droppedSeats = new Map<string, BirdSeat>();
  /** RES-02: came back after a drop (new id → their bird and seat); back in at the next round. */
  private returningSeats = new Map<string, BirdSeat>();

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  /**
   * RES-02: the birds are fixed in onLoad, so BaseGame must not readmit
   * every returner. `clearSittingOut` readmits only the ones who had a seat.
   */
  protected override readmitsReturningPlayers(): boolean {
    return false;
  }

  /**
   * RES-02: at the start of each round, a player who dropped out and came
   * back flies their bird again: in their own seat if it is free, else an
   * empty wing, else as the tail (a trio's tail took their wing when they
   * left). A returner who never had a seat in this game (one who joined
   * between games) keeps watching until the game ends.
   */
  protected override clearSittingOut(): void {
    for (const [id, seat] of this.returningSeats) {
      const player = this.room.state.players.get(id);
      const team = this.teams.find((t) => t.id === seat.teamId);
      if (!player || !team) continue;
      player.sittingOut = false;
      if (team.members.some((m) => m.id === id)) continue;
      const role = this._freeRole(team, seat.role);
      team.members.push({ id, role });
      team.suggestions.set(id, suggestionsFor(role, stringSeed(`${this.seedPrefix}:names:${team.id}:${role}`)));
      if (this.namingDone) player.teamName = this._teamName(team);
    }
    this.returningSeats.clear();
  }

  protected override async onLoad(): Promise<void> {
    for (const p of this.room.state.players.values()) {
      p.isReady = false;
      p.isEliminated = false;
    }
    this.flightSecs = clampFlightSecs(this.room.state.gameConfig.timeLimitSecs);
    const ids = [...this.room.state.players.values()].filter((p) => this.isPlayerActive(p)).map((p) => p.id);
    const seats = makeTeams(ids, stringSeed(`${this.seedPrefix}:pairs`));
    this.teams = seats.map((members, i) => {
      const suggestions = new Map<string, string[]>();
      for (const m of members) {
        suggestions.set(m.id, suggestionsFor(m.role, stringSeed(`${this.seedPrefix}:names:${i}:${m.role}`)));
      }
      return {
        id: i,
        color: i % TEAM_COLORS.length,
        members: members.map((m) => ({ ...m })),
        words: { first: "", middle: "", last: "" },
        locks: new Set<string>(),
        suggestions,
      };
    });
    this.teamTotals = new Map(this.teams.map((t) => [t.id, 0]));
    this.namingDone = false;
  }

  /** Naming happens once, before the (practice and) scored rounds. */
  protected override async runRounds(): Promise<void> {
    await this._runNaming();
    if (this.isCancelled()) return;
    await super.runRounds();
  }

  protected override async runRound(round: number): Promise<void> {
    const token = ++this.roundToken;
    this.flightSecs = clampFlightSecs(this.room.state.gameConfig.timeLimitSecs);
    this.room.state.roundDurationSecs = this.flightSecs;
    this.course = generateCourse(stringSeed(`${this.seedPrefix}:${this.roundSeedKey(round)}:course`), this.flightSecs);
    this.birds = new Map(this.teams.map((t) => [t.id, newBird()]));
    this.wings = new Map();
    this.nestOrder = new Map();
    this.allNestedAt = 0;
    this.inputs.clear();
    this.power.clear();
    this.results = null;
    this.roundPoints = new Map();
    this.flightStartAt = 0;

    // Preflight: the course is on the TV and the wings already respond.
    this._setSub("preflight", PREFLIGHT_MS);
    // The TV remounts after every countdown and can't ask for state, so the
    // teams go out again with the course.
    this.broadcast("bird_teams", this._teamsPayload());
    this.sendToViewScreens("bird_course", this._coursePayload());
    this.broadcast("bird_phase", this._phasePayload());
    this._startTicking();

    await this.delay(PREFLIGHT_MS);
    if (this._stale(token)) return;

    // Flight.
    this.flightStartAt = Date.now();
    this._setSub("flight", this.flightSecs * 1000);
    this.broadcast("bird_phase", this._phasePayload());
    while (!this._stale(token)) {
      const now = Date.now();
      if (now >= this.subEndsAt) break;
      if (this.allNestedAt > 0 && now - this.allNestedAt >= ALL_NESTED_HOLD_MS) break;
      await this.delay(Math.min(POLL_MS, Math.max(1, this.subEndsAt - now)));
    }
    if (this._stale(token)) return;
    this._stopTicking();
    this._broadcastTick();

    // Results.
    const practice = this.isPracticeRoundNow();
    const final = !practice && round >= this.room.state.gameConfig.roundCount;
    this.results = this._buildResults(round, practice, final);
    this._setSub("results", final ? FINAL_RESULTS_MS : RESULTS_MS);
    this.broadcast("bird_results", this.results);
    this.broadcast("bird_phase", this._phasePayload());
    await this.delay(final ? FINAL_RESULTS_MS : RESULTS_MS);
  }

  protected override scoreRound(_round: number): void {
    if (this.namingDone) this._shareTeamNames(); // covers anyone who joined a bird mid-game
    for (const team of this.teams) {
      const points = this.roundPoints.get(team.id) ?? 0;
      if (points <= 0) continue;
      for (const m of team.members) {
        const player = this.room.state.players.get(m.id);
        if (player) player.score += points;
      }
    }
  }

  override handleInput(client: Client, data: unknown): void {
    if (!data || typeof data !== "object") return;
    if (this.room.state.phase !== "in_round") return;
    const input = data as Record<string, unknown>;
    const id = client.sessionId;
    const team = this._teamOf(id);
    if (!team) return;

    switch (input.action) {
      case "flap":
        this._onFlap(id, input);
        return;
      case "name_word":
        this._onNameWord(team, id, input.word);
        return;
      case "name_lock":
        this._onNameLock(team, id, input.locked !== false);
        return;
      default:
        return;
    }
  }

  override teardown(): void {
    super.teardown();
    this.roundToken++;
    this._stopTicking();
    this.inputs.clear();
    this.power.clear();
    this.results = null;
  }

  override sendRoundStateSync(client: Client): void {
    if (this.room.state.phase !== "in_round" || this.teams.length === 0) return;
    client.send("bird_teams", this._teamsPayload());
    client.send("bird_phase", this._phasePayload());
    if (this.isViewScreenClient(client)) {
      if (this.course && this.sub !== "naming" && this.sub !== "named") {
        client.send("bird_course", this._coursePayload());
        client.send("bird_tick", this._tickPayload());
        for (const [teamId, order] of this.nestOrder) {
          const bird = this.birds.get(teamId);
          client.send("bird_nest", { teamId, order, timeMs: bird?.nestMs ?? 0 });
        }
      }
    } else {
      const you = this._youPayload(client.sessionId);
      if (you) client.send("bird_you", you);
    }
    if (this.sub === "results" && this.results) client.send("bird_results", this.results);
  }

  override onPlayerReconnected(oldId: string, newId: string): void {
    for (const team of this.teams) {
      for (const m of team.members) if (m.id === oldId) m.id = newId;
      if (team.locks.delete(oldId)) team.locks.add(newId);
      const s = team.suggestions.get(oldId);
      if (s) {
        team.suggestions.delete(oldId);
        team.suggestions.set(newId, s);
      }
    }
    const moveKey = <V>(map: Map<string, V>) => {
      if (!map.has(oldId)) return;
      const v = map.get(oldId)!;
      map.delete(oldId);
      map.set(newId, v);
    };
    moveKey(this.inputs);
    moveKey(this.power);
    // RES-02: a returner still waiting for the next round keeps their seat.
    moveKey(this.returningSeats);
  }

  /**
   * RES-02: a player who dropped out came back under a new session id. They
   * fly their bird again from the next round (`clearSittingOut`); until then
   * they watch.
   */
  override onPlayerReturned(previousId: string, newId: string): void {
    const seat = this.droppedSeats.get(previousId);
    if (!seat) return;
    this.droppedSeats.delete(previousId);
    this.returningSeats.set(newId, seat);
  }

  override onPlayerDropped(sessionId: string): void {
    // RES-02: back from an earlier drop but gone again before the next round.
    const returning = this.returningSeats.get(sessionId);
    if (returning) {
      this.returningSeats.delete(sessionId);
      this.droppedSeats.set(sessionId, returning);
    }
    for (const team of this.teams) {
      const idx = team.members.findIndex((m) => m.id === sessionId);
      if (idx === -1) continue;
      const [gone] = team.members.splice(idx, 1);
      // RES-02: remember the seat, in case they come back.
      this.droppedSeats.set(sessionId, { teamId: team.id, role: gone.role });
      team.locks.delete(sessionId);
      team.suggestions.delete(sessionId);
      // A trio's tail takes over an empty wing for good.
      if (gone.role !== "tail") {
        const tail = team.members.find((m) => m.role === "tail");
        if (tail) {
          tail.role = gone.role;
          const slot = slotFor(gone.role);
          if (!team.words[slot] && team.words.middle) {
            team.words[slot] = team.words.middle;
            team.words.middle = "";
          }
          team.suggestions.set(tail.id, suggestionsFor(gone.role, stringSeed(`${this.seedPrefix}:names:${team.id}:${gone.role}`)));
          const you = this._youPayload(tail.id);
          if (you) this.send(tail.id, "bird_you", you);
        }
      }
    }
    this.inputs.delete(sessionId);
    this.power.delete(sessionId);
    if (this.room.state.phase === "in_round" && this.teams.length > 0) {
      this.broadcast("bird_teams", this._teamsPayload());
    }
  }

  // ── Naming ─────────────────────────────────────────────────────────────────

  private async _runNaming(): Promise<void> {
    const namingMs = this.scaleTimerMs(NAMING_MS);
    this.room.state.currentRound = 0;
    this.room.state.isPracticeRound = false;
    this.room.state.roundDurationSecs = Math.round(namingMs / 1000);
    this.setPhase("in_round");
    this._setSub("naming", namingMs + MOUNT_GRACE_MS);
    await this.delay(MOUNT_GRACE_MS);
    if (this.isCancelled()) return;

    this._setSub("naming", namingMs);
    this.broadcast("bird_teams", this._teamsPayload());
    this.broadcast("bird_phase", this._phasePayload());
    for (const team of this.teams) {
      for (const m of team.members) {
        const you = this._youPayload(m.id);
        if (you) this.send(m.id, "bird_you", you);
      }
    }

    while (!this.isCancelled() && Date.now() < this.subEndsAt && !this._everyoneLocked()) {
      await this.delay(Math.min(POLL_MS * 2, Math.max(1, this.subEndsAt - Date.now())));
    }
    if (this.isCancelled()) return;

    this._finaliseNames();
    this.namingDone = true;
    this._setSub("named", NAMED_MS);
    this.broadcast("bird_teams", this._teamsPayload());
    this.broadcast("bird_phase", this._phasePayload());
    await this.delay(NAMED_MS);
  }

  /** Every team's present members have locked in (and someone is present). */
  private _everyoneLocked(): boolean {
    let anyone = false;
    for (const team of this.teams) {
      for (const m of team.members) {
        const player = this.room.state.players.get(m.id);
        if (!this.isPlayerBlockingWait(player)) continue;
        anyone = true;
        if (!team.locks.has(m.id)) return false;
      }
    }
    return anyone;
  }

  /** Fill missing words from suggestions and make every name unique. */
  private _finaliseNames(): void {
    for (const team of this.teams) {
      for (const m of team.members) {
        const slot = slotFor(m.role);
        if (slot === "middle" || team.words[slot]) continue;
        team.words[slot] = team.suggestions.get(m.id)?.[0] ?? "";
      }
    }
    // Two teams can't share a name: later ones get " II", " III"…
    const unique = dedupeNames(this.teams.map((t) => this._teamName(t)));
    this.teams.forEach((team, i) => {
      const name = this._teamName(team);
      if (unique[i] === name || !joinName(team.words)) return;
      const suffix = unique[i].slice(name.length).trim();
      if (team.words.last) team.words.last = `${team.words.last} ${suffix}`;
      else team.words.first = `${team.words.first} ${suffix}`;
    });
    this._shareTeamNames();
  }

  /** Put each bird's name on its players, so game over reads as a team win. */
  private _shareTeamNames(): void {
    for (const team of this.teams) {
      const name = this._teamName(team);
      for (const m of team.members) {
        const player = this.room.state.players.get(m.id);
        if (player) player.teamName = name;
      }
    }
  }

  private _onNameWord(team: Team, id: string, raw: unknown): void {
    if (this.sub !== "naming" || this.namingDone) return;
    const member = team.members.find((m) => m.id === id);
    if (!member) return;
    const slot = slotFor(member.role);
    let word: string | null;
    if (slot === "middle" && raw === "") word = "";
    else word = normalizeWord(raw);
    if (word === null) return;
    if (team.words[slot] === word) return;
    team.words[slot] = word;
    team.locks.clear();
    this.broadcast("bird_teams", this._teamsPayload());
  }

  private _onNameLock(team: Team, id: string, locked: boolean): void {
    if (this.sub !== "naming" || this.namingDone) return;
    const member = team.members.find((m) => m.id === id);
    if (!member) return;
    if (locked) {
      const slot = slotFor(member.role);
      if (slot !== "middle" && !team.words[slot]) team.words[slot] = team.suggestions.get(id)?.[0] ?? "";
      team.locks.add(id);
    } else {
      team.locks.delete(id);
    }
    this.broadcast("bird_teams", this._teamsPayload());
  }

  // ── Flight ─────────────────────────────────────────────────────────────────

  private _onFlap(id: string, input: Record<string, unknown>): void {
    if (this.sub !== "preflight" && this.sub !== "flight") return;
    if (!isFiniteNumber(input.a) || !isFiniteNumber(input.r)) return;
    const now = Date.now();
    const prev = this.inputs.get(id);
    if (prev && now - prev.at < FLAP_MIN_INTERVAL_MS) return;
    this.inputs.set(id, {
      a: clamp01(input.a),
      r: Math.min(R_MAX, Math.max(0, input.r)),
      m: input.m === "tap" ? "tap" : "motion",
      at: now,
    });
  }

  private _startTicking(): void {
    this._stopTicking();
    this.tickCount = 0;
    this.lastTickAt = Date.now();
    this.tickTimer = setInterval(() => this._tick(), TICK_MS);
  }

  private _stopTicking(): void {
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  /** One physics tick: smooth the inputs, combine the wings, move the birds. */
  private _tick(): void {
    if (this.isCancelled()) {
      this._stopTicking();
      return;
    }
    const now = Date.now();
    const dt = Math.min(0.1, Math.max(0, (now - this.lastTickAt) / 1000));
    this.lastTickAt = now;
    const k = dt > 0 ? 1 - Math.exp(-dt / POWER_TAU_S) : 0;

    for (const team of this.teams) {
      for (const m of team.members) {
        const inp = this.inputs.get(m.id);
        const fresh = inp && now - inp.at <= FLAP_STALE_MS;
        const target = fresh ? flapPower(inp.a, inp.r) : 0;
        const p = this.power.get(m.id) ?? 0;
        this.power.set(m.id, p + (target - p) * k);
      }
      const seat = (role: Role) => {
        const m = team.members.find((x) => x.role === role);
        if (!m) return null;
        const inp = this.inputs.get(m.id);
        const fresh = !!inp && now - inp.at <= FLAP_STALE_MS;
        return {
          p: this.power.get(m.id) ?? 0,
          a: fresh ? inp!.a : 0,
          r: fresh ? inp!.r : 0,
          present: this._present(m.id, now),
        };
      };
      const wings = combineWings(seat("left"), seat("right"), seat("tail"));
      this.wings.set(team.id, wings);

      if (this.sub !== "flight" || !this.course) continue;
      const bird = this.birds.get(team.id);
      if (!bird) continue;
      const flightMs = now - this.flightStartAt;
      for (const ev of stepBird(bird, wings.L, wings.R, dt, flightMs, this.course)) {
        if (ev.type === "hit") {
          this.broadcast("bird_bonk", {
            teamId: team.id,
            x: ev.obstacle.x,
            d: ev.obstacle.d,
            kind: ev.obstacle.kind,
            collisions: bird.collisions,
          });
        } else {
          const order = this.nestOrder.size + 1;
          this.nestOrder.set(team.id, order);
          this.broadcast("bird_nest", { teamId: team.id, order, timeMs: bird.nestMs });
        }
      }
    }

    if (this.sub === "flight" && this.allNestedAt === 0 && this._allNested(now)) this.allNestedAt = now;

    this.tickCount++;
    if (this.tickCount % BROADCAST_EVERY === 0) this._broadcastTick();
  }

  /** Every team with someone present has reached the nest. */
  private _allNested(now: number): boolean {
    let any = false;
    for (const team of this.teams) {
      if (!team.members.some((m) => this._present(m.id, now))) continue;
      any = true;
      if (!this.birds.get(team.id)?.nested) return false;
    }
    return any;
  }

  /** Connected, or disconnected for less than EMPTY_WING_MS. */
  private _present(id: string, now: number): boolean {
    const p = this.room.state.players.get(id);
    if (!p) return false;
    if (p.isConnected) return true;
    return p.disconnectedAt > 0 && now - p.disconnectedAt < EMPTY_WING_MS;
  }

  private _broadcastTick(): void {
    this.sendToViewScreens("bird_tick", this._tickPayload());
  }

  private _buildResults(round: number, practice: boolean, final: boolean): ResultsPayload {
    const nest = this.course?.nest ?? 0;
    const ranking = rankFlights(
      this.teams.map((t) => {
        const b = this.birds.get(t.id) ?? newBird();
        return { teamId: t.id, distance: b.d, collisions: b.collisions, nested: b.nested, nestMs: b.nestMs };
      }),
      nest,
    ).map((r) => ({ ...r, distance: metres(r.distance), points: practice ? 0 : r.points }));
    if (!practice) {
      for (const r of ranking) {
        this.roundPoints.set(r.teamId, r.points);
        this.teamTotals.set(r.teamId, (this.teamTotals.get(r.teamId) ?? 0) + r.points);
      }
    }
    return {
      round,
      practice,
      final,
      nest,
      ranking,
      totals: this.teams
        .map((t) => ({ teamId: t.id, total: this.teamTotals.get(t.id) ?? 0 }))
        .sort((a, b) => b.total - a.total || a.teamId - b.teamId),
    };
  }

  // ── Payloads ───────────────────────────────────────────────────────────────

  private _setSub(sub: SubPhase, totalMs: number): void {
    this.sub = sub;
    this.subTotalMs = totalMs;
    this.subEndsAt = Date.now() + totalMs;
  }

  private _stale(token: number): boolean {
    return this.isCancelled() || token !== this.roundToken;
  }

  private _teamOf(id: string): Team | undefined {
    return this.teams.find((t) => t.members.some((m) => m.id === id));
  }

  /** RES-02: the seat a returner takes: their own if free, else an empty wing, else the tail. */
  private _freeRole(team: Team, own: Role): Role {
    const taken = new Set(team.members.map((m) => m.role));
    if (!taken.has(own)) return own;
    const free = (["left", "right", "tail"] as const).find((role) => !taken.has(role));
    return free ?? "tail";
  }

  private _teamName(team: Team): string {
    return joinName(team.words) || `Team ${TEAM_COLORS[team.color].name}`;
  }

  private _teamsPayload() {
    return {
      teams: this.teams.map((t) => ({
        id: t.id,
        color: t.color,
        colorName: TEAM_COLORS[t.color].name,
        name: this._teamName(t),
        words: { ...t.words },
        members: t.members.map((m) => ({ id: m.id, role: m.role })),
        locks: [...t.locks],
      })),
    };
  }

  private _youPayload(id: string) {
    const team = this._teamOf(id);
    const member = team?.members.find((m) => m.id === id);
    if (!team || !member) return null;
    return {
      teamId: team.id,
      role: member.role,
      suggestions: team.suggestions.get(id) ?? [],
      partnerIds: team.members.filter((m) => m.id !== id).map((m) => m.id),
    };
  }

  private _phasePayload() {
    return {
      phase: this.sub,
      round: this.room.state.currentRound,
      practice: this.isPracticeRoundNow(),
      remainingMs: Math.max(0, this.subEndsAt - Date.now()),
      totalMs: this.subTotalMs,
      nest: this.course?.nest ?? 0,
      roundCount: this.room.state.gameConfig.roundCount,
      flightSecs: this.flightSecs,
    };
  }

  private _coursePayload() {
    const c = this.course;
    if (!c) return { halfWidth: 0, nest: 0, obstacles: [] as number[][] };
    return {
      halfWidth: c.halfWidth,
      nest: c.nest,
      obstacles: c.obstacles.map((o) => [Math.round(o.x * 100), Math.round(o.d * 10), Math.round(o.r * 100), o.kind]),
    };
  }

  private _tickPayload() {
    const now = Date.now();
    const t = this.flightStartAt > 0 ? now - this.flightStartAt : 0;
    const pct = (n: number) => Math.round(clamp01(n) * 100);
    return {
      t,
      b: this.teams.map((team) => {
        const bird = this.birds.get(team.id) ?? newBird();
        const w = this.wings.get(team.id);
        const flags =
          (t < bird.stunUntil ? 1 : 0) |
          (bird.nested ? 2 : 0) |
          (w?.leftEmpty ? 4 : 0) |
          (w?.rightEmpty ? 8 : 0);
        return [
          team.id,
          Math.round(bird.x * 100),
          Math.round(bird.d * 10),
          Math.round(bird.v * 10),
          Math.round(bird.vx * 10),
          pct(w?.L ?? 0),
          pct(w?.la ?? 0),
          Math.round((w?.lr ?? 0) * 10),
          pct(w?.R ?? 0),
          pct(w?.ra ?? 0),
          Math.round((w?.rr ?? 0) * 10),
          pct(w?.tp ?? 0),
          pct(w?.ta ?? 0),
          Math.round((w?.tr ?? 0) * 10),
          flags,
          bird.collisions,
        ];
      }),
    };
  }
}
