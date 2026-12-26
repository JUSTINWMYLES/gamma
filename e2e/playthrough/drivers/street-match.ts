// Street Match (no MAPILLARY_TOKEN -> stock locations fallback):
// 4 phones write prompts, hunt/pick a destination, walk a step in Street View,
// lock in their spots, then watch the TV fly in and guess prompts for every spot.
import { clickIf, fillIf, latest, visible } from "../helpers";
import type { Driver } from "../types";

const PROMPTS = [
  "Worst possible spot for a first date",
  "Where a secret supervillain definitely lives",
  "Where aliens are hiding their spaceship",
  "Where a wizard buys his weekly groceries",
];

const SEARCH_TERMS = ["tokyo", "boring", "nevada", "edinburgh"];

const STAGES = [
  "sm_prompt_start",
  "sm_hunt_start",
  "sm_spot_fly_in",
  "sm_spot_guess_start",
  "sm_reveal_spot",
  "sm_round_result",
  "sm_round_skipped",
];

export const streetMatch: Driver = {
  game: "registry-46-street-match",
  phones: 4,
  timeoutSec: 360,
  phaseKey: (c) => {
    const { type, at } = latest(c.msgs, STAGES);
    return `${c.state.phase}-${c.state.phase === "in_round" ? type + at : ""}`;
  },
  settleMs: 900,
  filmEvery: 3000,
  filmWhen: (c) =>
    c.state.phase === "in_round" &&
    (!!c.msgs.sm_spot_fly_in || !!c.msgs.sm_reveal_spot || !!c.msgs.sm_round_result),
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const once = (k: string) => {
      const key = `${k}:${i}`;
      if (c.mem[key]) return false;
      c.mem[key] = 1;
      return true;
    };

    // Stage 1: Write prompt
    if (await visible(p, '[data-testid="sm-prompt-input"]')) {
      await fillIf(p, '[data-testid="sm-prompt-input"]', PROMPTS[i % PROMPTS.length]);
      await clickIf(p, '[data-testid="sm-submit-prompt"]:not([disabled])');
      return;
    }

    // Stage 3: Hunt & frame a spot
    if (await visible(p, '[data-testid="sm-search-input"]')) {
      // If we already picked a spot (Lock In Spot is enabled), walk one step then lock in
      if (await visible(p, '[data-testid="sm-lock-spot"]:not([disabled])')) {
        if (once("walk")) {
          await clickIf(p, '[data-testid="sm-walk-forward"]');
          return;
        }
        await clickIf(p, '[data-testid="sm-lock-spot"]:not([disabled])');
        return;
      }

      if (once("search")) {
        await fillIf(p, '[data-testid="sm-search-input"]', SEARCH_TERMS[i % SEARCH_TERMS.length]);
        return;
      }

      const results = p.locator('[data-testid="sm-search-result"]');
      if ((await results.count()) > 0) {
        await results.first().click({ timeout: 700 }).catch(() => {});
        return;
      }

      await clickIf(p, '[data-testid="sm-random-spot"]');
      return;
    }

    // Stage 4: Guess prompt for each presented spot
    if (await visible(p, '[data-testid="sm-guess-option"]')) {
      const spotAt = c.msgs.sm_spot_guess_start?.at ?? 0;
      const opts = p.locator('[data-testid="sm-guess-option"]:not([disabled])');
      const n = await opts.count();
      if (n > 0 && once(`guess-${spotAt}`)) {
        await opts.nth(i % n).click({ timeout: 700 }).catch(() => {});
      }
    }
  },
};
