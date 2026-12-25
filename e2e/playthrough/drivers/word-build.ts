// Word Build (needs 6+: 3 phones + 3 bots, 3 rounds). Each team's Done-button
// holder (a phone's "We Got It!" button, or a bot's wb_done) locks in on a
// per-round schedule: round 1 Team A first, round 2 Team B first, round 3
// Team B never (the timer runs out). Judges confirm "Correct", except that
// Team B's claim is ruled "Wrong" in round 2.
import { clickIf, latest } from "../helpers";
import type { Ctx, Driver } from "../types";

// Milliseconds after wb_round_go when each team's holder presses Done (null = never).
const DONE_AT: Record<number, Record<string, number | null>> = {
  1: { "team-a": 6000, "team-b": 11000 },
  2: { "team-a": 10000, "team-b": 5000 },
  3: { "team-a": 7000, "team-b": null },
};
const doneAt = (r: number, team: string | undefined) => (DONE_AT[r] || DONE_AT[1])[team ?? ""] ?? null;
const saysCorrect = (r: number, team: string | null) => !(r === 2 && team === "team-b");
const MSGS = ["wb_round_go", "wb_team_done", "wb_round_reveal", "wb_judging", "wb_verdict", "wb_round_result", "round_skipped"];
const last = (c: Ctx) => latest(c.msgs, MSGS).type;
const since = (c: Ctx, m: string) => (c.msgs[m] ? c.t() - c.msgs[m].at : -1);
const building = (c: Ctx) => ["wb_round_go", "wb_team_done"].includes(last(c));
const teamOf = (c: Ctx, name: string): string | undefined =>
  ((c.msgs.wb_round_go?.payload?.teams || []) as { teamId: string; playerNames?: string[] }[]).find((t) => (t.playerNames || []).includes(name))?.teamId;

export const wordBuild: Driver = {
  game: "registry-27-word-build",
  phones: 3,
  bots: 3,
  botEveryMs: 400,
  timeoutSec: 420,
  phaseKey: (c) => {
    const l = last(c);
    const sub = c.state.phase === "in_round" ? l.replace("wb_", "") + (l === "wb_team_done" ? "-" + c.msgs.wb_team_done.payload?.teamId : "") : "";
    return `${c.state.phase}-r${c.state.currentRound}-${sub}`;
  },
  settleMs: 800,
  filmEvery: 4000,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round" && (building(c) || last(c) === "wb_judging" || (last(c) === "wb_round_result" && since(c, "wb_round_result") < 5000)),
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const r: number = c.state.currentRound;
    if (building(c)) {
      const at = doneAt(r, teamOf(c, c.names[i]));
      if (at == null || since(c, "wb_round_go") < at) return;
      // The holder has the big button; anyone else on the team can lock in too.
      if (await clickIf(p, '[data-testid="wb-done-btn"]:not([disabled])')) return;
      if (i === 2) await clickIf(p, '[data-testid="wb-done-assist-btn"]:not([disabled])');
      return;
    }
    // Judging: the other team rules on each claim.
    const cards = p.locator('[data-testid="wb-judge-card"]');
    const n = await cards.count().catch(() => 0);
    for (let k = 0; k < n; k++) {
      const card = cards.nth(k);
      const claimTeam = await card.getAttribute("data-claim-team").catch(() => null);
      const key = `j${i}-${r}-${claimTeam}`;
      if (c.mem[key] || since(c, "wb_judging") < 2500) continue;
      const btn = card.locator(`[data-testid="${saysCorrect(r, claimTeam) ? "wb-judge-correct" : "wb-judge-wrong"}"]:not([disabled])`);
      if (await btn.count()) {
        await btn.first().click({ timeout: 800 }).catch(() => {});
        c.mem[key] = 1;
      }
    }
  },
  bot(rm, i, c) {
    if (c.state.phase !== "in_round") return;
    const setup = rm.last.wb_round_setup;
    if (setup && c.mem["bs" + i] !== setup) {
      c.mem["bs" + i] = setup;
      c.mem["bt" + i] = c.t();
    }
    const r: number = c.state.currentRound;
    if (setup && setup.hasDoneButton && building(c) && c.mem["bd" + i] !== setup) {
      const at = doneAt(r, setup.myTeamId);
      if (at != null && c.t() - c.mem["bt" + i] >= at) {
        rm.send("game_input", { action: "wb_done" });
        c.mem["bd" + i] = setup;
      }
    }
    // Bots on a judging team rule on the other team's claim after 4 s (phones usually beat them).
    const judging = rm.last.wb_judging;
    if (judging && setup && last(c) === "wb_judging" && since(c, "wb_judging") > 4000) {
      for (const cl of (judging.claims || []) as { judgeTeamId: string; teamId: string; verdict?: unknown }[]) {
        if (cl.judgeTeamId !== setup.myTeamId || cl.verdict) continue;
        const key = `bj${i}-${r}-${cl.teamId}`;
        if (c.mem[key]) continue;
        rm.send("game_input", { action: "wb_confirm", correct: saysCorrect(r, cl.teamId), teamId: cl.teamId });
        c.mem[key] = 1;
      }
    }
  },
};
