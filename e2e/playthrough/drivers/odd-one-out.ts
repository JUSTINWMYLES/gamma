// Odd One Out (paired actions): 4 phones peek at their card and tap Got it;
// each window everyone taps "I did it"; once voting opens each phone (the odd
// one too, as a decoy) accuses someone and locks in. Phone 2 always picks the
// first option, phone 3 replays the action once a round, and phone 4 passes
// in round 2.
import { clickIf, latest, visible } from "../helpers";
import type { Driver } from "../types";

const STAGES = ["assign_prompt", "window_start", "window_pause", "voting_open", "voting_final", "round_result", "round_skipped"];

export const oddOneOut: Driver = {
  game: "registry-20-odd-one-out",
  phones: 4,
  shootPhones: 4,
  timeoutSec: 480,
  phaseKey: (c) => {
    const { type } = latest(c.msgs, STAGES);
    const w = c.msgs.window_start?.payload?.windowNumber ?? "";
    return `${c.state.phase}-r${c.state.currentRound}-${c.state.phase === "in_round" ? type + (/window/.test(type) ? w : "") : ""}`;
  },
  settleMs: 900,
  filmEvery: 1500,
  filmWhen: (c) => c.state.phase === "in_round" && !!c.msgs.round_result && c.t() - c.msgs.round_result.at < 7000,
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const r = c.state.currentRound;
    const card = await visible(p, '[data-testid="ooo-secret-card"]');
    if (card && !c.mem["peek" + i + r]) {
      c.mem["peek" + i + r] = 1;
      await card.dispatchEvent("pointerdown", {}, { timeout: 500 }).catch(() => {});
      await p.waitForTimeout(700 + i * 200);
      await card.dispatchEvent("pointerup", {}, { timeout: 500 }).catch(() => {});
      return;
    }
    if (await clickIf(p, '[data-testid="ooo-got-it-btn"]:not([disabled])')) return;
    if (await clickIf(p, '[data-testid="ooo-did-it-btn"]:not([data-done="true"]):not([disabled])')) return;
    if (i === 2 && !c.mem["replay" + r] && (await clickIf(p, '[data-testid="ooo-replay-btn"]'))) {
      c.mem["replay" + r] = 1;
      return;
    }
    if (await visible(p, '[data-testid="ooo-vote-locked"]')) return;
    const open = c.msgs.voting_open;
    if (!open || open.at < (c.msgs.assign_prompt?.at ?? 0)) return;
    if (c.t() - open.at < 1500 + i * 1800) return;
    if (await clickIf(p, '[data-testid="ooo-lock-vote-btn"]:not([disabled])')) return;
    if (i === 3 && r === 2 && (await clickIf(p, '[data-testid="ooo-pass-option"]:not([disabled])'))) return;
    const opts = p.locator('[data-testid="ooo-vote-option"]:not([disabled])');
    const n = await opts.count();
    if (n) await opts.nth(i === 1 ? 0 : i % n).click({ timeout: 600 }).catch(() => {});
  },
};
