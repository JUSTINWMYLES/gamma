/**
 * Word Build (registry-27) — client helpers shared by the phone
 * (`games/player/WordBuild.svelte`) and the TV (`games/viewer/WordBuildTV.svelte`).
 *
 * Wire types mirror `server/src/games/registry-27-word-build/index.ts`.
 */
import { countdownElapsedMs } from "../../lib/countdown";

// ── Wire types ───────────────────────────────────────────────────────────────

export interface WbTeam {
  teamId: string;
  playerIds: string[];
  playerNames: string[];
  /** Session id of the phone with the big Done button (null if the team is empty). */
  doneHolderId: string | null;
}

/**
 * How this phone's team came about this round. Teams stay together all
 * game: "drawn" on the first round, then "kept"; a late joiner "joined" the
 * smaller team; "moved" evened the teams up after players left.
 */
export type WbTeamNote = "drawn" | "kept" | "joined" | "moved";

/** Phone-only: this phone's letters. Never says where the piece goes. */
export interface WbSetupMsg {
  serverTimestamp: number;
  practice?: boolean;
  teams: WbTeam[];
  myTeamId: string;
  myFragment: string;
  teamSize: number;
  hasDoneButton: boolean;
  roundDurationMs: number;
  remainingMs?: number;
  teamNote?: WbTeamNote;
  /** Team points banked before this round, by team id. */
  teamTotals?: Record<string, number>;
  /** Scored rounds banked before this round. */
  scoredRounds?: number;
}

/** The shared build view (TVs, and phones that sit a round out). */
export interface WbGoMsg {
  serverTimestamp: number;
  practice?: boolean;
  roundDurationMs: number;
  remainingMs?: number;
  teams: WbTeam[];
  teamTotals?: Record<string, number>;
  scoredRounds?: number;
}

export interface WbTeamsUpdateMsg {
  teams: WbTeam[];
  teamId: string;
  droppedName: string;
  lettersMoved: boolean;
}

export interface WbTeamDoneMsg {
  teamId: string;
  timestamp: number;
  elapsedMs: number;
  byName: string | null;
}

export interface WbRevealMsg {
  correctWord: string;
  /** Every real word some team's pieces can spell, the word itself first. */
  validWords: string[];
  /** Per team: the real words ITS pieces can spell (≤ 3; each counts). */
  validWordsByTeam?: Record<string, string[]>;
}

export type WbVerdictSource = "judge" | "self" | "unchallenged";

/** A team that pressed Done, and the verdict on it. */
export interface WbClaim {
  teamId: string;
  judgeTeamId: string;
  selfJudge: boolean;
  elapsedMs: number;
  doneByName: string | null;
  judgeHolderName: string | null;
  verdict: boolean | null;
  source: WbVerdictSource | null;
  byName: string | null;
  /** The real words the claiming team's pieces can spell (each counts). */
  validWords?: string[];
}

export interface WbJudgingMsg {
  claims: WbClaim[];
  remainingMs: number;
  totalMs: number;
}

export interface WbTeamResult {
  teamId: string;
  finished: boolean;
  completionTimeMs: number | null;
  elapsedMs: number | null;
  verdict: boolean | null;
  verdictSource: WbVerdictSource | null;
  judgeTeamId: string | null;
  judgedBy: string | null;
  points: number;
  /** The team's game total including this round (practice adds nothing). */
  total?: number;
  validWords?: string[];
  playerIds: string[];
  playerNames: string[];
}

export interface WbResultMsg {
  teamResults: WbTeamResult[];
  winnerTeamId: string | null;
  scores: Record<string, number>;
  correctWord: string;
  validWords: string[];
  validWordsByTeam?: Record<string, string[]>;
  /** Game totals by team, including this round. */
  teamTotals?: Record<string, number>;
  scoredRounds?: number;
  practice?: boolean;
}

// ── Labels ───────────────────────────────────────────────────────────────────

export function teamLabel(teamId: string | null | undefined): string {
  if (teamId === "team-a") return "Team A";
  if (teamId === "team-b") return "Team B";
  return "Team";
}

/** "One of 4 pieces": the scale of the puzzle without the position. */
export function piecesLabel(teamSize: number): string {
  if (teamSize <= 1) return "You hold the whole word";
  return `One of ${teamSize} pieces`;
}

/** Seconds with one decimal, e.g. "23.4 s". */
export function formatSecs(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
}

/**
 * Letter size for a fragment tile. Short fragments fill the phone; longer
 * ones (a teammate left and their letters moved here) shrink to fit.
 */
export function fragmentFontSize(letterCount: number): string {
  if (letterCount <= 1) return "clamp(8rem, min(58vw, 44vh), 17rem)";
  if (letterCount === 2) return "clamp(7rem, min(44vw, 40vh), 13rem)";
  if (letterCount === 3) return "clamp(5.5rem, min(31vw, 34vh), 10rem)";
  if (letterCount === 4) return "clamp(4.5rem, min(24vw, 28vh), 8rem)";
  return "clamp(3rem, min(16vw, 22vh), 6rem)";
}

/** The one-off line a phone shows about its team at the start of a round. */
export function teamNoteText(note: WbTeamNote | undefined, teamId: string): string {
  if (note === "drawn") return "Your team for the whole game";
  if (note === "joined") return `You've joined ${teamLabel(teamId)}`;
  if (note === "moved") return `You've moved to ${teamLabel(teamId)} to even up the teams`;
  return "";
}

/** "Team A 150 · Team B 50", or "" before any points are banked. */
export function totalsLine(totals: Record<string, number> | undefined): string {
  if (!totals) return "";
  const ids = Object.keys(totals).sort();
  if (ids.length === 0) return "";
  return ids.map((id) => `${teamLabel(id)} ${totals[id] ?? 0}`).join(" · ");
}

// ── Valid arrangements ──────────────────────────────────────────────────────

/** The words besides `word` that also count. */
export function otherWords(words: readonly string[] | undefined, word: string): string[] {
  return (words ?? []).filter((w) => w !== word);
}

/**
 * The reveal's small print: the other real words the pieces could spell,
 * which count too. Team-specific when the teams' pieces differ
 * ("Team A could also spell CANOE"); "" when there are none.
 */
export function alsoCountsLine(
  correctWord: string,
  validWordsByTeam: Record<string, string[]> | undefined,
  validWords?: readonly string[],
): string {
  const byTeam = validWordsByTeam ?? {};
  const ids = Object.keys(byTeam).sort();
  if (ids.length === 0) {
    const others = otherWords(validWords, correctWord);
    return others.length ? `Also counts: ${others.join(" · ")}` : "";
  }
  const lists = ids.map((id) => otherWords(byTeam[id], correctWord));
  if (lists.every((l) => l.length === 0)) return "";
  const same = lists.every((l) => l.join() === lists[0].join());
  if (same) return `Also counts: ${lists[0].join(" · ")}`;
  return ids
    .map((id, i) => (lists[i].length ? `${teamLabel(id)} could also spell ${lists[i].join(" or ")}` : ""))
    .filter(Boolean)
    .join(" · ");
}

/** On a judge card: "OCEAN or CANOE both count", or "" for a single word. */
export function judgeWordsLine(words: readonly string[] | undefined): string {
  if (!words || words.length < 2) return "";
  const list = words.length === 2 ? words.join(" or ") : `${words.slice(0, -1).join(", ")} or ${words[words.length - 1]}`;
  return `${list} — ${words.length === 2 ? "both count" : "any of them counts"}.`;
}

// ── Timers (clock-skew safe) ────────────────────────────────────────────────

/** How far the server clock may disagree with the message's own "time left". */
const SKEW_TOLERANCE_MS = 750;

/**
 * Time left in a server-timed stage when its message arrives.
 *
 * The message's `remainingMs` (measured on the server as it was sent) is
 * the anchor; the server timestamp is only trusted while it agrees with this
 * device's clock (`countdownElapsedMs`) AND with that anchor, so a phone or
 * TV whose clock is off still counts down the right amount.
 */
export function remainingMsAtArrival(
  nowMs: number,
  msg: { serverTimestamp?: number; roundDurationMs: number; remainingMs?: number },
): number {
  const total = Math.max(0, msg.roundDurationMs);
  const hinted =
    typeof msg.remainingMs === "number" && Number.isFinite(msg.remainingMs)
      ? Math.min(total, Math.max(0, msg.remainingMs))
      : null;
  const hintedElapsed = hinted === null ? 0 : total - hinted;
  const serverStart = typeof msg.serverTimestamp === "number" ? msg.serverTimestamp : Number.NaN;
  const elapsed = countdownElapsedMs(nowMs, serverStart, nowMs - hintedElapsed, total);
  if (hinted !== null && Math.abs(elapsed - hintedElapsed) > SKEW_TOLERANCE_MS) return hinted;
  return Math.max(0, total - elapsed);
}

// ── Judging ─────────────────────────────────────────────────────────────────

/** Replace (by team) or add a claim. */
export function mergeClaim(claims: WbClaim[], claim: WbClaim): WbClaim[] {
  const i = claims.findIndex((c) => c.teamId === claim.teamId);
  if (i === -1) return [...claims, claim];
  const next = claims.slice();
  next[i] = claim;
  return next;
}

export type ClaimTone = "pending" | "correct" | "wrong";

/** One line describing a claim's state, e.g. "Team B says CORRECT". */
export function claimLine(claim: WbClaim): { text: string; tone: ClaimTone } {
  if (claim.verdict === null) {
    return {
      text: claim.selfJudge
        ? `${teamLabel(claim.teamId)} is checking their word…`
        : `${teamLabel(claim.judgeTeamId)} is judging…`,
      tone: "pending",
    };
  }
  const tone: ClaimTone = claim.verdict ? "correct" : "wrong";
  const word = claim.verdict ? "CORRECT" : "WRONG";
  if (claim.source === "unchallenged") return { text: "No objection — it counts", tone };
  const speaker = claim.selfJudge ? claim.teamId : claim.judgeTeamId;
  return { text: `${teamLabel(speaker)} says ${word}`, tone };
}

// ── Results ─────────────────────────────────────────────────────────────────

export function resultHeadline(result: Pick<WbResultMsg, "teamResults" | "winnerTeamId">): string {
  if (result.winnerTeamId) return `${teamLabel(result.winnerTeamId)} wins the round!`;
  if (result.teamResults.some((t) => t.finished)) return "No correct words this round";
  return "Time's up — nobody locked in";
}

export type WbIconName = "check" | "close" | "timer";

/** Icon + short text for a team's result row. */
export function verdictSummary(r: WbTeamResult): { icon: WbIconName; text: string } {
  if (!r.finished) return { icon: "timer", text: "Didn't lock in" };
  const time = typeof r.elapsedMs === "number" ? ` · ${formatSecs(r.elapsedMs)}` : "";
  if (r.verdict === true) {
    return { icon: "check", text: `${r.verdictSource === "unchallenged" ? "Unchallenged" : "Correct"}${time}` };
  }
  if (r.verdict === false) return { icon: "close", text: `Wrong${time}` };
  return { icon: "timer", text: `Not judged${time}` };
}

/** Who ruled on a team's word, for the small print under a result. */
export function judgedByLine(r: WbTeamResult): string {
  if (!r.finished || r.verdict === null) return "";
  if (r.verdictSource === "unchallenged") return "Nobody objected in time";
  const who = r.judgedBy ? ` (${r.judgedBy})` : "";
  if (r.verdictSource === "self") return `Checked by ${teamLabel(r.teamId)}${who}`;
  return `Judged by ${teamLabel(r.judgeTeamId)}${who}`;
}

export type PhoneOutcomeTone = "win" | "second" | "lose" | "spectator";

export interface PhoneOutcome {
  tone: PhoneOutcomeTone;
  headline: string;
  detail: string;
  points: number;
}

/** What one phone says at the end of the round. */
export function phoneOutcome(result: WbResultMsg, myTeamId: string): PhoneOutcome {
  const mine = result.teamResults.find((t) => t.teamId === myTeamId);
  if (!mine) {
    return { tone: "spectator", headline: resultHeadline(result), detail: "You'll be on a team next round.", points: 0 };
  }
  const points = mine.points;
  if (points > 0 && result.winnerTeamId === myTeamId) {
    return { tone: "win", headline: "Your team wins!", detail: `${teamLabel(myTeamId)} spelled it first.`, points };
  }
  if (points > 0) {
    return { tone: "second", headline: "Second — still scores!", detail: "Right word, just slower.", points };
  }
  if (!mine.finished) {
    return { tone: "lose", headline: "Didn't lock in", detail: resultHeadline(result), points: 0 };
  }
  if (mine.verdict === false) {
    return { tone: "lose", headline: "Judged wrong", detail: judgedByLine(mine), points: 0 };
  }
  return { tone: "lose", headline: resultHeadline(result), detail: "", points: 0 };
}
