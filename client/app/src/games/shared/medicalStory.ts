/**
 * medicalStory.ts — Medical Story's client helpers, shared by the phone
 * (`games/player/MedicalStory.svelte`) and the TV (`games/viewer/MedicalStoryTV.svelte`).
 *
 *   - wire types for the `ms_*` messages (server: registry-43-medical-story)
 *   - the story: each phase's winning entry ("canon") becomes one line of the
 *     patient's chart, and the next prompt builds on it (`storyLine`,
 *     `phasePrompt`)
 *   - role and phase metadata with their icons (`Glyph`: an icon from
 *     lib/icons.ts, or an emoji until the drafted icon lands there)
 *   - skew-safe countdowns (`secondsLeft`, via lib/countdown.ts)
 */
import { countdownElapsedMs } from "../../lib/countdown";
import { isIconName, type IconName } from "../../lib/icons";

// ── Wire types ──────────────────────────────────────────────────────────────

export type GamePhase = "complaint" | "diagnosis" | "procedure" | "catchphrase";
export type Role = "patient" | "doctor" | "nurse" | "bystander";
export type ProgressStage = "role" | "submit" | "vote";

export const ALL_PHASES: readonly GamePhase[] = ["complaint", "diagnosis", "procedure", "catchphrase"];

/** One entry as voted on (no author name is shown while voting). */
export interface StoryEntry {
  playerId: string;
  text: string;
  bodyPart?: string;
  action?: string;
  tests?: string[];
}

export interface PhaseResult extends StoryEntry {
  voteCount: number;
}

/** A revealed phase: `canon` is the line the story uses (the winner, or a seeded pick when nobody voted). */
export interface HistoryEntry {
  phase: GamePhase;
  winner: PhaseResult | null;
  canon?: PhaseResult | null;
}

/** The story context every phase message carries. */
export interface StoryPayload {
  roles?: Record<string, string>;
  history?: HistoryEntry[];
  phases?: GamePhase[];
}

export interface Progress {
  stage: ProgressStage;
  doneIds: string[];
  expectedIds: string[];
}

export interface RecapTimelineEntry {
  phase: GamePhase;
  revealAtMs: number;
  winner: PhaseResult | null;
  canon?: PhaseResult | null;
}

// ── Icons ───────────────────────────────────────────────────────────────────

/** An icon from lib/icons.ts, or (until a drafted icon is added there) an emoji. */
export interface Glyph {
  icon: IconName | null;
  emoji: string;
}

/**
 * Prefer `preferred` (an icon requested for lib/icons.ts), else `fallback`,
 * else the emoji. Once the integrator adds the icon, it is picked up here
 * with no further change.
 */
export function glyph(preferred: string, fallback: IconName | null, emoji: string): Glyph {
  if (isIconName(preferred)) return { icon: preferred, emoji };
  return { icon: fallback, emoji };
}

export interface PhaseMeta {
  /** Heading ("Patient's Complaint"). */
  label: string;
  /** Short name ("Complaint"). */
  short: string;
  glyph: Glyph;
  /** The role whose vote counts double this phase. */
  boostRole: Role | null;
}

export const PHASE_META: Record<GamePhase, PhaseMeta> = {
  complaint: { label: "Patient's Complaint", short: "Complaint", glyph: glyph("bandage", "chat", "🤕"), boostRole: "patient" },
  diagnosis: { label: "Diagnosis", short: "Diagnosis", glyph: glyph("search", null, "🔬"), boostRole: "nurse" },
  procedure: { label: "Emergency Procedure", short: "Procedure", glyph: glyph("scalpel", "bolt", "🩺"), boostRole: null },
  catchphrase: { label: "Doctor's Catchphrase", short: "Catchphrase", glyph: glyph("mic", null, "🎤"), boostRole: "doctor" },
};

export interface RoleMeta {
  label: string;
  glyph: Glyph;
  /** The phase in which this role's vote counts double. */
  bonusPhase: GamePhase | null;
}

export const ROLE_META: Record<Role, RoleMeta> = {
  patient: { label: "Patient", glyph: glyph("thermometer", null, "🤒"), bonusPhase: "complaint" },
  doctor: { label: "Doctor", glyph: glyph("stethoscope", null, "👨‍⚕️"), bonusPhase: "catchphrase" },
  nurse: { label: "Nurse", glyph: glyph("nurse-cap", null, "👩‍⚕️"), bonusPhase: "diagnosis" },
  bystander: { label: "Bystander", glyph: glyph("eye", null, "👀"), bonusPhase: null },
};

/** Icons for an entry's extras. */
export const META_GLYPH = {
  bodyPart: glyph("target", null, "📍"),
  action: glyph("bolt", null, "⚡"),
  tests: glyph("flask", "search", "🧪"),
  votes: glyph("vote", null, "🗳️"),
};

export const MAIN_ROLES: readonly Role[] = ["patient", "doctor", "nurse"];

export function asRole(value: string | undefined): Role {
  return value === "patient" || value === "doctor" || value === "nurse" ? value : "bystander";
}

/** Mirrors the server's `getPhaseVoteWeight`. */
export function voteWeight(role: Role, phase: GamePhase): number {
  return ROLE_META[role].bonusPhase === phase ? 2 : 1;
}

/** "Patient votes count double this phase." */
export function phaseBoostCopy(phase: GamePhase): string {
  const role = PHASE_META[phase].boostRole;
  return role ? `${ROLE_META[role].label} votes count double this phase.` : "";
}

/** The player holding `role`, if any. */
export function roleHolder(roles: Record<string, string>, role: Role): string | null {
  for (const [id, value] of Object.entries(roles)) {
    if (value === role) return id;
  }
  return null;
}

// ── Story ───────────────────────────────────────────────────────────────────

/** A run of story text: plain, a role holder's name, or words the players wrote. */
export interface Segment {
  text: string;
  kind?: "name" | "fill";
}

export interface StoryLine {
  phase: GamePhase;
  segments: Segment[];
  /** The author of the canon entry (none when the phase had no entries). */
  authorId: string | null;
  /** True when nobody voted and the line is a random pick. */
  byChance: boolean;
}

export interface StoryCast {
  patient: string | null;
  doctor: string | null;
  nurse: string | null;
}

/** The names the story uses, from the roles and a name lookup. */
export function storyCast(roles: Record<string, string>, nameOf: (id: string) => string | undefined): StoryCast {
  const name = (role: Role) => {
    const id = roleHolder(roles, role);
    return id ? nameOf(id) ?? null : null;
  };
  return { patient: name("patient"), doctor: name("doctor"), nurse: name("nurse") };
}

/** "a", "a and b", "a, b and c". */
export function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function lowerFirst(text: string): string {
  return text ? text.charAt(0).toLowerCase() + text.slice(1) : text;
}

const ACTION_PHRASES: Record<string, string> = {
  Compressions: "with chest compressions",
  Shock: "with one big shock",
  Punch: "with a punch",
  Slap: "with a slap",
  Roll: "with a roll",
  Shake: "with a good shake",
};

/** "with a slap" for a procedure's action. */
export function actionPhrase(action: string): string {
  return ACTION_PHRASES[action] ?? `with a ${action.toLowerCase()}`;
}

/** Players often type the brag's opening themselves; keep just their ending. */
export function bragEnding(text: string): string {
  return text.trim().replace(/^["“]?\s*(well,?\s*)?(that'?s|that’s|thats)\s+why\s+they\s+call\s+me\s+/i, "").replace(/["”]$/, "");
}

function endsSentence(text: string): boolean {
  return /[.!?…]$/.test(text.trim());
}

function quoted(text: string): string {
  return `“${text}”`;
}

/** The entry the story uses for a revealed phase. */
export function canonOf(entry: HistoryEntry | undefined): PhaseResult | null {
  if (!entry) return null;
  return entry.canon ?? entry.winner ?? null;
}

/**
 * One line of the patient's chart for a revealed phase. `entry` null means
 * the phase had no entries at all.
 */
export function storyLine(phase: GamePhase, entry: PhaseResult | StoryEntry | null, cast: StoryCast, byChance = false): StoryLine {
  const patient = cast.patient ?? "The patient";
  const nurse = cast.nurse ? `Nurse ${cast.nurse}` : "The nurse";
  const doctor = cast.doctor ? `Dr ${cast.doctor}` : "The doctor";
  const segments: Segment[] = [];
  const say = (text: string) => segments.push({ text });
  const name = (text: string) => segments.push({ text, kind: "name" });
  const fill = (text: string) => segments.push({ text, kind: "fill" });

  if (phase === "complaint") {
    name(patient);
    if (entry) {
      say(" came in by ambulance: ");
      fill(quoted(entry.text));
      if (entry.bodyPart) {
        say(", right in the ");
        fill(entry.bodyPart);
      }
      say(".");
    } else {
      say(" came in by ambulance, but nobody could say what was wrong.");
    }
  } else if (phase === "diagnosis") {
    name(nurse);
    if (entry) {
      const tests = (entry.tests ?? []).map(lowerFirst);
      if (tests.length > 0) {
        say(" ");
        fill(joinList(tests));
        say(", then diagnosed ");
      } else {
        say(" diagnosed ");
      }
      fill(quoted(entry.text));
      say(".");
    } else {
      say(" shrugged: no diagnosis.");
    }
  } else if (phase === "procedure") {
    name(doctor);
    if (entry) {
      say(" performed ");
      fill(quoted(entry.text));
      if (entry.action) {
        say(" ");
        fill(actionPhrase(entry.action));
      }
      say(".");
    } else {
      say(" just winged it.");
    }
  } else {
    if (entry) {
      const ending = bragEnding(entry.text);
      name(patient);
      say(" lived! ");
      name(doctor);
      say(" took a bow: “That's why they call me ");
      fill(ending);
      say(endsSentence(ending) ? "”" : ".”");
    } else {
      name(doctor);
      say(" had nothing to say.");
    }
  }

  return { phase, segments, authorId: entry?.playerId ?? null, byChance: Boolean(entry) && byChance };
}

/** The story so far: one line per revealed phase, in phase order. */
export function storyLines(history: readonly HistoryEntry[], cast: StoryCast, phases: readonly GamePhase[] = ALL_PHASES): StoryLine[] {
  const lines: StoryLine[] = [];
  for (const phase of phases) {
    const entry = history.find((item) => item.phase === phase);
    if (!entry) continue;
    const canon = canonOf(entry);
    lines.push(storyLine(phase, canon, cast, !entry.winner && Boolean(canon)));
  }
  return lines;
}

/** The line as plain text (tests, aria labels). */
export function lineText(line: StoryLine): string {
  return line.segments.map((segment) => segment.text).join("");
}

export interface Prompt {
  /** The question, built on the story so far. */
  headline: string;
  /** What to type and pick. */
  detail: string;
}

/** The prompt for `phase`, built on the earlier winners. */
export function phasePrompt(phase: GamePhase, history: readonly HistoryEntry[], cast: StoryCast): Prompt {
  const patient = cast.patient ?? "the patient";
  const find = (p: GamePhase) => canonOf(history.find((entry) => entry.phase === p));

  if (phase === "complaint") {
    return {
      headline: `${cast.patient ?? "A patient"} just came in by ambulance. What's wrong?`,
      detail: "Write the complaint and pick where it hurts.",
    };
  }
  if (phase === "diagnosis") {
    const complaint = find("complaint");
    const who = cast.nurse ? `Nurse ${cast.nurse}` : "Nurse";
    return {
      headline: complaint?.bodyPart
        ? `${who}: what's wrong with ${patient}'s ${complaint.bodyPart}?`
        : `${who}: what's wrong with ${patient}?`,
      detail: "Invent a fake medical term. Add up to 3 tests if you like.",
    };
  }
  if (phase === "procedure") {
    const diagnosis = find("diagnosis");
    const who = cast.doctor ? `Dr ${cast.doctor}` : "the doctor";
    return {
      headline: diagnosis ? `How does ${who} treat ${quoted(diagnosis.text)}?` : `How does ${who} fix ${patient}?`,
      detail: "Name the emergency procedure and pick the move.",
    };
  }
  const who = cast.doctor ? `Dr ${cast.doctor}` : "The doctor";
  return {
    headline: `${who} saved ${patient}! Finish the brag:`,
    detail: "“That's why they call me ___.”",
  };
}

// ── Timers ──────────────────────────────────────────────────────────────────

/**
 * M15: seconds left on a server timer, tolerant of a skewed device clock.
 * `receivedAtMs` is the local time the message arrived.
 */
export function secondsLeft(nowMs: number, serverTimestamp: number, receivedAtMs: number, durationMs: number): number {
  const elapsed = countdownElapsedMs(nowMs, serverTimestamp, receivedAtMs, durationMs);
  return Math.max(0, (durationMs - elapsed) / 1000);
}

/** A ticking countdown: `start` (re)arms it, `stop` clears it. */
export interface Ticker {
  start(serverTimestamp: number, durationMs: number): void;
  stop(): void;
}

/** Calls `onTick(secondsLeft)` every 200 ms until stopped. */
export function createTicker(onTick: (secs: number) => void): Ticker {
  let timer: ReturnType<typeof setInterval> | null = null;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = null;
  };
  return {
    start(serverTimestamp: number, durationMs: number) {
      stop();
      const receivedAt = Date.now();
      const tick = () => onTick(secondsLeft(Date.now(), serverTimestamp, receivedAt, durationMs));
      tick();
      timer = setInterval(tick, 200);
    },
    stop,
  };
}

/** Elapsed ms on a server timer (recap stagger), skew-tolerant. */
export function elapsedMs(nowMs: number, serverTimestamp: number, receivedAtMs: number, durationMs: number): number {
  return countdownElapsedMs(nowMs, serverTimestamp, receivedAtMs, durationMs);
}

export function prefersReducedMotion(): boolean {
  try {
    return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}
