// S-Tier Ranking (3 rounds): the chooser picks "Pizza toppings", then types
// "Breakfast foods", then picks "Board games". Phones enter unique items at
// staggered times; in round 1 phone 2 first re-sends phone 1's entry to hit
// the duplicate error. Each phone tiers items one tap per tick with its own
// taste; in round 2 phone 3 ranks two items and never submits (its draft must
// still count when the timer runs out).
import { clickIf, fillIf, latest, visible } from "../helpers";
import type { Ctx, Driver } from "../types";

const ENTRIES: Record<string, string[]> = {
  "pizza toppings": ["Pineapple", "Pepperoni", "Anchovies"],
  "breakfast foods": ["Pancakes", "Cold pizza", "Porridge"],
  "board games": ["Monopoly", "Chess", "Catan"],
};
const FALLBACK = ["The classic one", "The weird one", "The one nobody likes"];
const TIERS = ["S", "A", "B", "C", "D"];
const TASTE: ((j: number) => string)[] = [(j) => TIERS[j % 5], (j) => ["A", "S", "C", "B", "D"][j % 5], () => "B"];
const MSGS = ["tr_category_phase", "tr_entry_phase", "tr_ranking_phase", "tr_round_result", "round_skipped"];
const last = (c: Ctx) => latest(c.msgs, MSGS).type;
const since = (c: Ctx, m: string) => (c.msgs[m] ? c.t() - c.msgs[m].at : -1);
const T = (id: string) => `[data-testid="${id}"]`;

export const tierRanking: Driver = {
  game: "registry-11-tier-ranking",
  phones: 3,
  timeoutSec: 420,
  phaseKey: (c) => {
    const l = last(c);
    const r = c.state.currentRound;
    let sub = "";
    if (c.state.phase === "in_round") {
      sub = l.replace("tr_", "");
      if (l === "tr_entry_phase") {
        const prog = c.msgs.tr_entry_progress;
        sub += `-n${prog && prog.at > c.msgs.tr_entry_phase.at ? (prog.payload?.currentEntryCount ?? 0) : 0}`;
      }
    }
    return `${c.state.phase}-r${r}-${sub}`;
  },
  settleMs: 800,
  filmEvery: 5000,
  filmWhen: (c) => c.state.phase === "in_round" && last(c) === "tr_round_result",
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const r: number = c.state.currentRound;
    const l = last(c);
    if (l === "tr_category_phase") {
      if (since(c, l) < 2500 || !(await visible(p, T("tr-chooser")))) return;
      if (r % 3 === 2) {
        // Round 2: type a custom category.
        if (await fillIf(p, T("tr-category-input"), "Breakfast foods")) return;
        await clickIf(p, `${T("tr-category-go")}:not([disabled])`);
      } else {
        await clickIf(p, T(r % 3 === 1 ? "tr-suggestion-0" : "tr-suggestion-1"));
      }
      return;
    }
    if (l === "tr_entry_phase") {
      if (!(await visible(p, T("tr-entry-input")))) return;
      const cat = String(c.msgs.tr_entry_phase.payload?.category || "").trim().toLowerCase();
      const list = ENTRIES[cat] || FALLBACK;
      const dk = "dup" + r;
      if (i === 1 && r === 1 && !c.mem[dk]) {
        // Re-send phone 1's entry first, to see the duplicate error.
        const prog = c.msgs.tr_entry_progress;
        if (prog && prog.at > c.msgs.tr_entry_phase.at && (prog.payload?.currentEntryCount ?? 0) >= 1) {
          await fillIf(p, T("tr-entry-input"), list[0]);
          if (await clickIf(p, `${T("tr-entry-submit")}:not([disabled])`)) c.mem[dk] = 1;
        }
        return;
      }
      if (i === 1 && c.mem[dk] === 1) {
        if (await visible(p, T("tr-entry-error"))) c.mem[dk] = 2;
        return;
      }
      if (since(c, l) < [1000, 2500, 5000][i]) return;
      if (await fillIf(p, T("tr-entry-input"), list[i % list.length])) return;
      await clickIf(p, `${T("tr-entry-submit")}:not([disabled])`);
      return;
    }
    if (l === "tr_ranking_phase") {
      if (since(c, l) < [600, 1500, 3000][i]) return;
      const k = `rk${i}-${r}`;
      const step: number = (c.mem[k] = c.mem[k] || 0);
      if (i === 2 && r === 2 && step >= 2) return;
      if (await p.locator(T("tr-current-item")).count()) {
        if (await clickIf(p, `${T("tr-current-item")} ${T("tr-tier-" + TASTE[i](step))}`)) c.mem[k] = step + 1;
        return;
      }
      await clickIf(p, `${T("tr-rankings-submit")}:not([disabled])`);
    }
  },
};
