/**
 * Odd One Out (registry-20) — client helpers shared by the phone
 * (`games/player/OddOneOut.svelte`) and the TV (`games/viewer/OddOneOutTV.svelte`).
 *
 * Wire types mirror `server/src/games/registry-20-odd-one-out/index.ts`.
 */
import { countdownElapsedMs } from "../../lib/countdown";

export type OooRole = "odd" | "normal";

export interface VoteTarget {
  id: string;
  name: string;
}

export interface PlayerOutcome {
  role: OooRole;
  votedFor: string | null;
  correct: boolean;
  windowsDone: number;
  actionPoints: number;
  votePoints: number;
  speedPoints: number;
  speedRank: number;
  spottedBy: number;
  survivePoints: number;
  total: number;
}

export interface OooRoundResults {
  oddPlayerIds: string[];
  votes: Record<string, string>;
  scores: Record<string, number>;
  promptPair: { normal: string; odd: string };
  players: VoteTarget[];
  outcomes: Record<string, PlayerOutcome>;
  windowsPlayed: number;
  normalVoterCount: number;
  accuracy: Record<string, { correct: number; rounds: number }>;
}

/**
 * Milliseconds left in a server-timed phase, measured when the message
 * arrives. The server's timestamp is trusted only while it agrees with this
 * device's clock (`countdownElapsedMs`); a phone or TV whose clock is off
 * falls back to "the full duration from now", accurate to network latency.
 */
export function phaseRemainingMs(nowMs: number, serverTimestamp: number, durationMs: number): number {
  const elapsed = countdownElapsedMs(nowMs, serverTimestamp, nowMs, durationMs);
  return Math.max(0, durationMs - elapsed);
}

/** How many players accused each player (every vote, decoys included). */
export function accusationCounts(results: Pick<OooRoundResults, "votes">): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const target of Object.values(results.votes)) {
    counts[target] = (counts[target] ?? 0) + 1;
  }
  return counts;
}

export type OutcomeKind = "caught" | "fooled" | "novote" | "survived" | "partial" | "busted" | "spectator";

export interface PhoneOutcome {
  kind: OutcomeKind;
  headline: string;
  detail: string;
  /** Celebrate with confetti + a success haptic. */
  celebrate: boolean;
  /** Shake + an error haptic. */
  sting: boolean;
}

function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? "";
  return `${names.slice(0, -1).join(", ")} & ${names[names.length - 1]}`;
}

/** The personal headline for one phone's results card. */
export function phoneOutcome(results: OooRoundResults, myId: string): PhoneOutcome {
  const nameOf = (id: string) => results.players.find((p) => p.id === id)?.name ?? "someone";
  const oddNames = joinNames(results.oddPlayerIds.map(nameOf));
  const itWas = `It was ${oddNames}.`;
  const mine = results.outcomes[myId];
  if (!mine) {
    return { kind: "spectator", headline: "Round over", detail: itWas, celebrate: false, sting: false };
  }

  if (mine.role === "odd") {
    const voters = results.normalVoterCount;
    const windows = Math.max(1, results.windowsPlayed);
    const didAll = mine.windowsDone >= windows;
    const windowsNote = didAll
      ? `You did your action every window.`
      : `You confirmed ${mine.windowsDone} of ${windows} windows.`;
    if (voters > 0 && mine.spottedBy >= voters) {
      return { kind: "busted", headline: "Busted!", detail: `Everyone spotted you. ${windowsNote}`, celebrate: false, sting: true };
    }
    if (mine.spottedBy === 0) {
      return {
        kind: "survived",
        headline: "Nobody spotted you!",
        detail: windowsNote,
        celebrate: mine.windowsDone > 0,
        sting: false,
      };
    }
    const fooled = voters - mine.spottedBy;
    return {
      kind: "partial",
      headline: `You fooled ${fooled} of ${voters}`,
      detail: windowsNote,
      celebrate: false,
      sting: false,
    };
  }

  if (!mine.votedFor) {
    return { kind: "novote", headline: "No vote", detail: itWas, celebrate: false, sting: false };
  }
  if (mine.correct) {
    const rank = mine.speedRank === 1 ? " First to spot it!" : "";
    return {
      kind: "caught",
      headline: "Caught them!",
      detail: `You accused ${nameOf(mine.votedFor)}.${rank}`,
      celebrate: true,
      sting: false,
    };
  }
  return {
    kind: "fooled",
    headline: "Fooled!",
    detail: `You accused ${nameOf(mine.votedFor)}. ${itWas}`,
    celebrate: false,
    sting: true,
  };
}

/** "1st" / "2nd" / "3rd" / "4th". */
export function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] ?? s[v] ?? s[0]}`;
}

/**
 * An accusation arc for the TV reveal: from the voter's column centre to the
 * suspect's, bulging upward from `baseY`. Arcs heading left peak lower than
 * arcs heading right, so A→B and B→A never draw on top of each other.
 */
export function accusationArc(x1: number, x2: number, baseY: number, maxRise: number): string {
  const dx = x2 - x1;
  const rightward = dx > 0;
  const rise = Math.min(maxRise, 18 + Math.abs(dx) * (rightward ? 0.42 : 0.28)) * (rightward ? 1 : 0.86);
  // A quadratic Bézier peaks at half its control point's height.
  const cx = (x1 + x2) / 2;
  const cy = baseY - rise * 2;
  const inset = Math.sign(dx) * 6;
  return `M ${(x1 + inset).toFixed(1)} ${baseY.toFixed(1)} Q ${cx.toFixed(1)} ${cy.toFixed(1)} ${(x2 - inset).toFixed(1)} ${baseY.toFixed(1)}`;
}
