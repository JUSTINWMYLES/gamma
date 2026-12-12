/**
 * e2e/playthrough/types.ts
 *
 * The contract between the play-through harness (harness.ts) and a game
 * driver (drivers/*.ts). A driver says how many phones and bots to bring and
 * how each of them plays; the harness creates the room, joins a TV, picks the
 * game, and runs the driver's callbacks until the room reaches game_over.
 */
import type { Page } from "@playwright/test";

/** The most recent broadcast of one message type, as the observer saw it. */
export interface Msg {
  // Payloads are whatever the game's server broadcasts; drivers read them loosely.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  payload: any;
  /** Milliseconds since the run started. */
  at: number;
}

/** Shared run state handed to every driver callback. */
export interface Ctx {
  /** Room state as JSON (RoomState.toJSON()), refreshed on every patch. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  state: any;
  /** Last broadcast of each message type the TV observer received. */
  msgs: Record<string, Msg>;
  /** Scratch memory a driver keeps between ticks (counters, "already did it" flags). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  mem: Record<string, any>;
  /** Player names in join order: phones first, then bots. */
  names: string[];
  /** Room code. */
  code: string;
  /** Milliseconds since the run started. */
  t: () => number;
  /** Write a line to the run's timeline.log. */
  log: (...parts: unknown[]) => void;
  /** Session id of the player with this name, from room state. */
  sessionOf: (name: string) => string | null;
}

/** A bot: a plain colyseus.js player client that plays over the socket. */
export interface Bot {
  sessionId: string;
  send: (type: string, payload?: unknown) => void;
  /** Last payload of each message type this bot received (including private ones). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  last: Record<string, any>;
}

export interface Driver {
  /** Game id, as on the lobby card (data-testid="game-card-<game>"). */
  game: string;
  /** Browser phones; the first one hosts. Default 3. */
  phones?: number;
  /** Socket bots joined after the phones. Default 0. */
  bots?: number;
  /** How often bots act. Default 300 ms. */
  botEveryMs?: number;
  /** Fail if game_over hasn't arrived this long after the start button. Default 420 s. */
  timeoutSec?: number;
  /** Host setup wizard activity choice. Default "full". */
  activity?: "full" | "some" | "none";
  /** What the fake microphone plays, looped. Default: Chromium's beep. */
  mic?: "clap" | "noise";
  /** Phone device scale factor. Default 2. */
  phoneScale?: number;

  // ── Screenshots (only with PLAYTHROUGH_SHOTS=1) ──────────────────────────
  /** Key that changes whenever a screenshot is worth taking. Default phase + round. */
  phaseKey?: (c: Ctx) => string;
  /** Wait this long after a phase key change before the screenshot. Default 900 ms. */
  settleMs?: number;
  /** Phones included in each screenshot set (after the TV). Default 3. */
  shootPhones?: number;
  /** Extra screenshots every N ms while filmWhen() is true. */
  filmEvery?: number;
  filmWhen?: (c: Ctx) => boolean;
  /** Film the phones too, not just the TV. */
  filmPhones?: boolean;

  // ── Play ─────────────────────────────────────────────────────────────────
  /** Runs on each phone once everyone has joined, before the game is picked. */
  lobbyPhone?: (p: Page, i: number, c: Ctx) => Promise<void>;
  /** Runs on the host after the game card is picked (lobby settings). */
  afterSelect?: (host: Page, c: Ctx) => Promise<void>;
  /** One step for phone i; called every tick while the game runs. */
  phone?: (p: Page, i: number, c: Ctx) => Promise<void>;
  /** One step for bot i; called every botEveryMs. */
  bot?: (r: Bot, i: number, c: Ctx) => void | Promise<void>;
  /** Delay between phone ticks. Default 250 ms. */
  tickMs?: number;
}
