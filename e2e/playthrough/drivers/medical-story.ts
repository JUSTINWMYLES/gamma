// Medical Story (1 round, 20 s writing windows).
//  - Roles: phones vote by player chip (phone 2 changes its patient pick once).
//  - Writing: complaint (phone 1 taps the 3D body first, then falls back to the
//    "left knee" chip), diagnosis with 3 / 1 / 0 funny tests, procedure with an
//    action chip, catchphrase. Phone 3 is the slow writer.
//  - Votes: tap someone else's card, then the sticky Vote button (phone 2
//    changes its vote once in the diagnosis phase).
import type { Page } from "@playwright/test";
import { clickIf, fillIf, latest, setRounds, setTime, visible } from "../helpers";
import type { Ctx, Driver } from "../types";

const ROOT = '[data-testid="medical-story"]';
const T = (id: string) => `${ROOT} [data-testid="${id}"]`;
const ROLE_KEYS = ["patient", "doctor", "nurse"];
const ROLE_VOTES = [["Blake", "Avery", "Casey"], ["Blake", "Casey", "Avery"], ["Avery", "Blake", "Casey"]]; // patient, doctor, nurse
interface Entry {
  text: string;
  part?: string;
  tapModel?: boolean;
  tests?: string[];
  action?: string;
}
const WRITE: Record<string, Entry[]> = {
  complaint: [
    { text: "My knee hums the national anthem", part: "left knee", tapModel: true },
    { text: "Elbow keeps buffering", part: "left elbow" },
    { text: "Spleen has gone on strike", part: "spleen" },
  ],
  diagnosis: [
    { text: "Acute Wobbleitis", tests: ["Poked it", "Did a long sniff test", "Shook it", "Put it in rice for a minute"] },
    { text: "Chronic Snorkel Lung", tests: ["Listened to it dramatically"] },
    { text: "Spontaneous Kazoo Syndrome", tests: [] },
  ],
  procedure: [
    { text: "Reverse Hiccup Bypass", action: "Shock" },
    { text: "Emergency Tickle Transfer", action: "Roll" },
    { text: "Double Shake Reboot", action: "Shake" },
  ],
  catchphrase: [{ text: "Dr. Duct Tape" }, { text: "the midnight stitcher" }, { text: "Nurse No-Refunds" }],
};
const PHASES = ["complaint", "diagnosis", "procedure", "catchphrase"];
const MSGS = ["ms_intro", "ms_role_phase", "ms_roles_assigned", "ms_phase_preview", "ms_submission_phase", "ms_voting_phase", "ms_results_pending", "ms_phase_result", "ms_round_recap", "round_skipped"];
const last = (c: Ctx) => latest(c.msgs, MSGS).type;
const since = (c: Ctx, m: string) => (c.msgs[m] ? c.t() - c.msgs[m].at : -1);

async function roleChip(p: Page, c: Ctx, role: string, name: string) {
  const id = c.sessionOf(name);
  if (!id) return;
  await p.locator(`${T("ms-role-chip")}[data-role="${role}"][data-player-id="${id}"]`).first().click({ timeout: 800 }).catch(() => {});
}

export const medicalStory: Driver = {
  game: "registry-43-medical-story",
  phones: 3,
  timeoutSec: 480,
  phaseKey: (c) => {
    const l = last(c);
    const ph = c.msgs[l]?.payload?.phase;
    const sub = c.state.phase === "in_round" ? l.replace("ms_", "") + (ph ? "-" + ph : "") : "";
    return `${c.state.phase}-r${c.state.currentRound}-${sub}`;
  },
  settleMs: 800,
  filmEvery: 5000,
  filmWhen: (c) => c.state.phase === "in_round" && ["ms_intro", "ms_round_recap", "ms_phase_result", "ms_results_pending"].includes(last(c)),
  async afterSelect(host) {
    await setRounds(host, 1);
    await setTime(host, 20);
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const l = last(c);
    const r = c.state.currentRound;
    if (l === "ms_role_phase") {
      if (since(c, l) < [1500, 2500, 4500][i]) return;
      if (!(await visible(p, T("ms-role-submit")))) return;
      const k = `role${i}-${r}`;
      const step: number = (c.mem[k] = c.mem[k] || 0);
      if (step > 5) return;
      const plan: (number | "x" | "submit")[] = i === 1 ? ["x", 0, 1, 2, "submit"] : [0, 1, 2, "submit"];
      const act = plan[Math.min(step, plan.length - 1)];
      if (act === "x") await roleChip(p, c, "patient", "Casey"); // second thoughts…
      else if (act === "submit") await p.locator(T("ms-role-submit")).click({ timeout: 800 }).catch(() => {});
      else await roleChip(p, c, ROLE_KEYS[act], ROLE_VOTES[i][act]);
      c.mem[k] = step + 1;
      return;
    }
    if (l === "ms_submission_phase") {
      const phase: string = c.msgs.ms_submission_phase.payload?.phase;
      const w = (WRITE[phase] || [])[i];
      if (!w) return;
      const late = phase === "diagnosis" && i === 2 ? 9000 : [1000, 2000, 4000][i];
      if (since(c, l) < late) return;
      const input = T("ms-entry-input");
      if (!(await visible(p, input))) return; // submitted (or not this screen)
      const k = `sub${i}-${phase}`;
      const step: number = (c.mem[k] = c.mem[k] || 0);
      const plan = ["text"];
      if (w.part) plan.push(...(w.tapModel ? ["model"] : []), "part");
      for (const t of w.tests || []) plan.push("test:" + t);
      if (w.action) plan.push("action");
      plan.push("submit");
      const act = plan[Math.min(step, plan.length - 1)];
      c.mem[k] = step + 1;
      if (act === "text") await fillIf(p, input, w.text);
      else if (act === "model") {
        const cv = p.locator(`${T("ms-body-model")} canvas`).first();
        await cv.scrollIntoViewIfNeeded({ timeout: 800 }).catch(() => {});
        const b = await cv.boundingBox().catch(() => null);
        if (b) await p.mouse.click(b.x + b.width * 0.46, b.y + b.height * 0.72);
      } else if (act === "part") {
        // Only fall back to the chip if the model tap didn't select anything.
        const chip = `${T("ms-part-chip")}[data-part="${w.part}"]`;
        if (!(await visible(p, chip))) await clickIf(p, T("ms-part-list-toggle"));
        await clickIf(p, chip);
      } else if (act.startsWith("test:")) {
        // The 4th test is disabled (3 max), so this click is refused.
        await p.locator(T("ms-test-chip"), { hasText: act.slice(5) }).first().click({ timeout: 800 }).catch(() => {});
      } else if (act === "action") {
        await p.locator(T("ms-action-chip"), { hasText: w.action }).first().click({ timeout: 800 }).catch(() => {});
      } else {
        await clickIf(p, `${T("ms-submit")}:not([disabled])`);
      }
      return;
    }
    if (l === "ms_voting_phase") {
      const phase: string = c.msgs.ms_voting_phase.payload?.phase;
      const k = `vote${i}-${phase}`;
      const step: number = (c.mem[k] = c.mem[k] || 0);
      if (since(c, l) < [1500, 2500, 4000][i]) return;
      const plan = i === 1 && phase === "diagnosis" ? ["pick", "vote", "pick2", "vote"] : ["pick", "vote"];
      if (step >= plan.length) return;
      const act = plan[step];
      const cards = p.locator(T("ms-vote-card"));
      const n = await cards.count().catch(() => 0);
      if (!n) return;
      if (act === "pick") await cards.nth((i + PHASES.indexOf(phase)) % n).click({ timeout: 800 }).catch(() => {});
      else if (act === "pick2") await cards.nth((i + PHASES.indexOf(phase) + 1) % n).click({ timeout: 800 }).catch(() => {});
      else if (!(await clickIf(p, `${T("ms-vote-submit")}:not([disabled])`))) return;
      c.mem[k] = step + 1;
    }
  },
};
