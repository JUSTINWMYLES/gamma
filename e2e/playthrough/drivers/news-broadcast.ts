// News Broadcast (no GIF service key, no TTS): phones write a headline and a
// script, pick a visual (phone 1 the stock frame, the others stock clips),
// tweak the logo designer and file it, then vote. Phone 3 is the slow one: it
// types its script but never presses submit (the server must file the draft),
// and leaves its logo untouched for the deadline to file.
import { clickIf, fillIf, latest, visible } from "../helpers";
import type { Driver } from "../types";

const HEAD = ["Local raccoon elected mayor by mistake", "Moon announces it is moving to Florida", "Town bans Mondays after record complaints"];
const SCRIPT = [
  "Witnesses say the raccoon promised free trash for everyone and lower bins.",
  "Scientists confirm the moon packed light and left a note for the tides.",
  "Officials say Tuesday will now open with a brunch for all residents.",
];
const STAGES = ["headline_submission_start", "headline_assignment_reveal", "script_voice_submission_start", "gif_selection_start", "logo_creation_start", "stage_last_call", "broadcast_buffering_start", "presentation_start", "presentation_end", "voting_start", "round_result", "round_skipped"];

export const newsBroadcast: Driver = {
  game: "registry-45-news-broadcast",
  phones: 3,
  timeoutSec: 720,
  phaseKey: (c) => {
    const { type, at } = latest(c.msgs, STAGES);
    return `${c.state.phase}-${c.state.phase === "in_round" ? type + at : ""}`;
  },
  settleMs: 900,
  filmEvery: 3500,
  filmWhen: (c) => c.state.phase === "in_round" && ((!!c.msgs.presentation_start && !c.msgs.voting_start) || (!!c.msgs.round_result && c.t() - c.msgs.round_result.at < 9000)),
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const since = (m: string) => (c.msgs[m] ? c.t() - c.msgs[m].at : -1);
    const once = (k: string) => {
      const key = k + i;
      if (c.mem[key]) return false;
      c.mem[key] = 1;
      return true;
    };
    if (await visible(p, '[data-testid="nb-headline-input"]')) {
      if (since("headline_submission_start") < 1500 + i * 3000) return;
      await fillIf(p, '[data-testid="nb-headline-input"]', HEAD[i]);
      await clickIf(p, '[data-testid="nb-submit-headline"]:not([disabled])');
      return;
    }
    if (await visible(p, '[data-testid="nb-script-input"]')) {
      if (since("script_voice_submission_start") < 2000 + i * 2500) return;
      if (once("script")) await fillIf(p, '[data-testid="nb-script-input"]', SCRIPT[i]);
      if (i !== 2) await clickIf(p, '[data-testid="nb-submit-script"]:not([disabled])');
      return;
    }
    if (await visible(p, '[data-testid="nb-media-grid"], [data-testid="nb-stock-frame"]')) {
      if (await clickIf(p, '[data-testid="nb-submit-visual"]:not([disabled])')) return;
      if (since("gif_selection_start") < 2000 + i * 1500) return;
      if (i === 0) {
        await clickIf(p, '[data-testid="nb-stock-frame"]:not([disabled])');
        return;
      }
      const opts = p.locator('[data-testid="nb-media-option"]:not([disabled])');
      const n = await opts.count();
      if (n) await opts.nth((i * 3) % n).click({ timeout: 700 }).catch(() => {});
      return;
    }
    if (await visible(p, '[data-testid="nb-submit-logo"]:not([disabled])')) {
      if (i === 2 || since("logo_creation_start") < 2500 + i * 2000) return;
      if (once("logo")) {
        const btns = p.locator('[data-testid="news-broadcast-player"] .rounded-2xl.border button');
        const n = await btns.count();
        for (const k of [2, 7, 12]) if (k < n) await btns.nth(k).click({ timeout: 600 }).catch(() => {});
        return;
      }
      await clickIf(p, '[data-testid="nb-submit-logo"]:not([disabled])');
      return;
    }
    if (await visible(p, '[data-testid="nb-vote-option"]')) {
      if (since("voting_start") < 2500 + i * 1500) return;
      const opts = p.locator('[data-testid="nb-vote-option"]:not([disabled])');
      const n = await opts.count();
      if (n && once("vote" + (c.msgs.voting_start?.at ?? 0))) await opts.nth(i % n).click({ timeout: 700 }).catch(() => {});
    }
  },
};
