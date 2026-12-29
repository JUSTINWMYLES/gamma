// Dream Pitch (no external keys -> stock locations + built-in stock clips):
// 3 phones: chooser defines the category, every player completes all 3 parts
// (Location + Activity GIF + Outfit Drawing), each presenter clicks through
// all 4 slides on the TV, then everyone votes after all pitches finish.
import { clickIf, fillIf, latest, visible } from "../helpers";
import type { Driver } from "../types";

const STAGES = [
  "dp_category_start",
  "dp_category_chosen",
  "dp_build_start",
  "dp_pitch_start",
  "dp_voting_start",
  "dp_round_result",
  "dp_round_skipped",
];

export const dreamPitch: Driver = {
  game: "registry-47-dream-pitch",
  phones: 3,
  timeoutSec: 360,
  phaseKey: (c) => {
    const { type, at } = latest(c.msgs, STAGES);
    return `${c.state.phase}-${c.state.phase === "in_round" ? type + at : ""}`;
  },
  settleMs: 900,
  filmEvery: 3000,
  filmWhen: (c) =>
    c.state.phase === "in_round" &&
    (!!c.msgs.dp_pitch_start || !!c.msgs.dp_voting_start || !!c.msgs.dp_round_result),
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const once = (k: string) => {
      const key = `${k}:${i}`;
      if (c.mem[key]) return false;
      c.mem[key] = 1;
      return true;
    };

    // Stage 1: Category chooser sets a category
    if (await visible(p, '[data-testid="dp-category-input"]')) {
      if (once("category")) {
        await fillIf(p, '[data-testid="dp-category-input"]', "Ideal First Date");
      }
      await clickIf(p, '[data-testid="dp-category-submit"]:not([disabled])');
      return;
    }

    // Stage 2: 3-Part Pitch Builder
    if (await visible(p, '[data-testid="dp-submit-pitch"]')) {
      // If all 3 parts are ready, Lock In Pitch!
      if (await visible(p, '[data-testid="dp-submit-pitch"]:not([disabled])')) {
        await clickIf(p, '[data-testid="dp-submit-pitch"]:not([disabled])');
        return;
      }

      // Part 1: Location
      if (once("pick-location")) {
        await clickIf(p, '[data-testid="dp-tab-location"]');
        await clickIf(p, '[data-testid="dp-random-location"]');
        return;
      }

      // Part 2: Activity GIF
      if (once("pick-gif")) {
        await clickIf(p, '[data-testid="dp-tab-activity"]');
        const gifs = p.locator('[data-testid="dp-gif-option"]');
        if ((await gifs.count()) > 0) {
          await gifs.nth(i % (await gifs.count())).click({ timeout: 800 }).catch(() => {});
        }
        return;
      }

      // Part 3: Outfit Drawing
      if (once("draw-outfit")) {
        await clickIf(p, '[data-testid="dp-tab-outfit"]');
        const canvas = p.locator('[data-testid="dp-outfit-canvas"]');
        const box = await canvas.boundingBox().catch(() => null);
        if (box) {
          await p.mouse.move(box.x + box.width * 0.35, box.y + box.height * 0.35);
          await p.mouse.down();
          await p.mouse.move(box.x + box.width * 0.65, box.y + box.height * 0.65, { steps: 6 });
          await p.mouse.up();
        }
        return;
      }

      return;
    }

    // Stage 3: Live Pitch Presentation — presenter clicks through slides & finishes
    if (await visible(p, '[data-testid="dp-presenter-remote"]')) {
      if (await visible(p, '[data-testid="dp-pitch-next"]')) {
        await clickIf(p, '[data-testid="dp-pitch-next"]');
        return;
      }
      if (await visible(p, '[data-testid="dp-pitch-finish"]')) {
        await clickIf(p, '[data-testid="dp-pitch-finish"]');
        return;
      }
      return;
    }

    // Audience sends one fun reaction per pitch
    if (await visible(p, '[data-testid="dp-audience-view"]')) {
      const pitchAt = c.msgs.dp_pitch_start?.at ?? 0;
      if (once(`react-${pitchAt}`)) {
        await clickIf(p, '[data-testid="dp-react-fire"]');
      }
      return;
    }

    // Stage 4: Voting (after all pitches have finished)
    if (await visible(p, '[data-testid="dp-vote-option"]:not([disabled])')) {
      const opts = p.locator('[data-testid="dp-vote-option"]:not([disabled])');
      const n = await opts.count();
      if (n > 0 && once("vote")) {
        await opts.nth(i % n).click({ timeout: 800 }).catch(() => {});
      }
    }
  },
};
