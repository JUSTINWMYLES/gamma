import { describe, it, expect } from "vitest";
import {
  bragEnding,
  glyph,
  joinList,
  lineText,
  phasePrompt,
  secondsLeft,
  storyCast,
  storyLine,
  storyLines,
  voteWeight,
  PHASE_META,
  ROLE_META,
  type HistoryEntry,
  type PhaseResult,
} from "./medicalStory";

const roles = { a: "patient", b: "doctor", c: "nurse", d: "bystander" };
const names: Record<string, string> = { a: "Alex", b: "Blair", c: "Casey", d: "Dee" };
const cast = storyCast(roles, (id) => names[id]);

const entry = (over: Partial<PhaseResult>): PhaseResult => ({ playerId: "d", text: "x", voteCount: 1, ...over });

describe("medicalStory story lines", () => {
  it("names the cast from the roles", () => {
    expect(cast).toEqual({ patient: "Alex", doctor: "Blair", nurse: "Casey" });
  });

  it("reads the four winners as one story", () => {
    const history: HistoryEntry[] = [
      { phase: "complaint", winner: entry({ text: "I swallowed a kazoo", bodyPart: "neck" }) },
      { phase: "diagnosis", winner: entry({ text: "Acute Kazooitis", tests: ["Listened to it dramatically", "Shook it"] }) },
      { phase: "procedure", winner: entry({ text: "the Reverse Hum", action: "Slap" }) },
      { phase: "catchphrase", winner: entry({ text: "That's why they call me the kazoo whisperer" }) },
    ];
    expect(storyLines(history, cast).map(lineText)).toEqual([
      "Alex came in by ambulance: “I swallowed a kazoo”, right in the neck.",
      "Nurse Casey listened to it dramatically and shook it, then diagnosed “Acute Kazooitis”.",
      "Dr Blair performed “the Reverse Hum” with a slap.",
      "Alex lived! Dr Blair took a bow: “That's why they call me the kazoo whisperer.”",
    ]);
  });

  it("marks the players' words and the cast's names for styling", () => {
    const line = storyLine("procedure", entry({ text: "the Zap", action: "Shock" }), cast);
    expect(line.segments.filter((s) => s.kind === "fill").map((s) => s.text)).toEqual(["“the Zap”", "with one big shock"]);
    expect(line.segments.filter((s) => s.kind === "name").map((s) => s.text)).toEqual(["Dr Blair"]);
    expect(line.authorId).toBe("d");
  });

  it("uses the canon pick when nobody voted, and flags it", () => {
    const canon = entry({ text: "my ears hum", bodyPart: "left ear", voteCount: 0 });
    const [line] = storyLines([{ phase: "complaint", winner: null, canon }], cast);
    expect(lineText(line)).toContain("“my ears hum”");
    expect(line.byChance).toBe(true);
  });

  it("still reads when a phase had no entries or a role holder left", () => {
    const empty = storyLines([{ phase: "diagnosis", winner: null, canon: null }], { patient: null, doctor: null, nurse: null });
    expect(lineText(empty[0])).toBe("The nurse shrugged: no diagnosis.");
    expect(empty[0].authorId).toBeNull();
  });

  it("does not double the brag's punctuation", () => {
    expect(lineText(storyLine("catchphrase", entry({ text: "Dr. Oops!" }), cast))).toMatch(/“That's why they call me Dr\. Oops!”$/);
    expect(bragEnding("well, that's why they call me the fixer")).toBe("the fixer");
    expect(bragEnding("“Thats why they call me Doc”")).toBe("Doc");
  });

  it("joins lists the way people say them", () => {
    expect(joinList([])).toBe("");
    expect(joinList(["a"])).toBe("a");
    expect(joinList(["a", "b"])).toBe("a and b");
    expect(joinList(["a", "b", "c"])).toBe("a, b and c");
  });
});

describe("medicalStory prompts", () => {
  it("builds each prompt on the earlier winners", () => {
    const history: HistoryEntry[] = [
      { phase: "complaint", winner: entry({ text: "my knee sings", bodyPart: "left knee" }) },
      { phase: "diagnosis", winner: entry({ text: "Opera Patella" }) },
    ];
    expect(phasePrompt("complaint", [], cast).headline).toBe("Alex just came in by ambulance. What's wrong?");
    expect(phasePrompt("diagnosis", history, cast).headline).toBe("Nurse Casey: what's wrong with Alex's left knee?");
    expect(phasePrompt("procedure", history, cast).headline).toBe("How does Dr Blair treat “Opera Patella”?");
    expect(phasePrompt("catchphrase", history, cast).headline).toBe("Dr Blair saved Alex! Finish the brag:");
  });

  it("falls back gracefully without earlier winners", () => {
    expect(phasePrompt("diagnosis", [], cast).headline).toBe("Nurse Casey: what's wrong with Alex?");
    expect(phasePrompt("procedure", [], cast).headline).toBe("How does Dr Blair fix Alex?");
  });
});

describe("medicalStory roles and icons", () => {
  it("doubles the specialty votes like the server", () => {
    expect(voteWeight("patient", "complaint")).toBe(2);
    expect(voteWeight("nurse", "diagnosis")).toBe(2);
    expect(voteWeight("doctor", "catchphrase")).toBe(2);
    expect(voteWeight("doctor", "procedure")).toBe(1);
    expect(voteWeight("bystander", "complaint")).toBe(1);
  });

  it("uses existing icons and falls back for icons still to be drawn", () => {
    expect(glyph("stethoscope", null, "x").icon).toBe("stethoscope");
    expect(glyph("not-an-icon-yet", "chat", "x").icon).toBe("chat");
    expect(glyph("not-an-icon-yet", null, "🤒")).toEqual({ icon: null, emoji: "🤒" });
    expect(ROLE_META.doctor.glyph.icon).toBe("stethoscope");
    expect(PHASE_META.catchphrase.glyph.icon).toBe("mic");
  });
});

describe("medicalStory secondsLeft (M15)", () => {
  it("trusts the server clock when it agrees with the device", () => {
    expect(secondsLeft(10_000, 5_000, 5_100, 45_000)).toBe(40);
  });

  it("falls back to the time since arrival on a skewed device", () => {
    // Device clock 2 minutes ahead: the server timestamp looks ancient.
    expect(secondsLeft(130_000, 5_000, 128_000, 45_000)).toBe(43);
  });
});
