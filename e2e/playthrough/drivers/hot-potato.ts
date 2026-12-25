// Hot Potato: the potato phone accepts each pass after a short, varying delay;
// jurors vote; the potato phone reclaims (press and hold) before voting.
// hotPotatoDuo is the 2-player game, which has no jury.
import { clickIf, latest, visible } from "../helpers";
import type { Driver } from "../types";

const STAGES = ["potato_round_start", "potato_heat", "potato_exploded", "potato_vote_start", "potato_result"];

export const hotPotato: Driver = {
  game: "registry-07-hot-potato",
  phones: 4,
  shootPhones: 4,
  timeoutSec: 480,
  phaseKey: (c) => {
    const { type } = latest(c.msgs, STAGES);
    const heat = type === "potato_heat" ? (c.msgs.potato_heat.payload?.level ?? "") : "";
    return `${c.state.phase}-r${c.state.currentRound}-${c.state.phase === "in_round" ? type + heat : ""}`;
  },
  settleMs: 600,
  filmEvery: 2500,
  filmPhones: true,
  filmWhen: (c) => {
    const ex = c.msgs.potato_exploded;
    return c.state.phase === "in_round" && !!ex && c.t() - ex.at < 3200 && ex.at > (c.msgs.potato_round_start?.at ?? 0);
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const accept = await visible(p, '[data-testid="potato-accept"]');
    if (accept && (await accept.isEnabled())) {
      const shown = c.msgs.potato_show_target?.at ?? 0;
      if (c.t() - shown > 1400 + ((shown / 100) % 7) * 250) await accept.click({ timeout: 600 }).catch(() => {});
      return;
    }
    const reclaim = await visible(p, '[data-testid="potato-reclaim"]');
    if (reclaim) {
      const b = await reclaim.boundingBox();
      if (!b) return;
      await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await p.mouse.down();
      await p.waitForTimeout(1100);
      await p.mouse.up();
      return;
    }
    const k = "v" + i + (c.msgs.potato_vote_start?.at ?? 0);
    if (!c.mem[k] && (await clickIf(p, i % 2 ? '[data-testid="potato-vote-target"]' : '[data-testid="potato-vote-holder"]'))) c.mem[k] = 1;
  },
};

export const hotPotatoDuo: Driver = { ...hotPotato, phones: 2, shootPhones: 2, timeoutSec: 360 };
