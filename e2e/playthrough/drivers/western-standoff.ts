// Western Standoff (bracket duels): phones lock in facing away at a reading
// tilt, wait for DRAW!, then turn right round with the phone up and fire.
// Phone 1 jumps the gun once (a false start, to show the ruling); phone 2
// first fires without turning once per duel, to show the rejection.
import { latest, orient, visible } from "../helpers";
import type { Driver } from "../types";

const STAGES = ["standoff_bracket_init", "standoff_match_preview", "standoff_calibrate_start", "standoff_paces_countdown", "standoff_steady", "standoff_false_start", "standoff_draw", "standoff_match_result", "standoff_bracket_round_advance", "standoff_tournament_complete"];
const FACING_AWAY = { alpha: 0, beta: 60, gamma: 0 };
const TURNED = { alpha: 180, beta: 90, gamma: 0 };

export const westernStandoff: Driver = {
  game: "registry-44-western-standoff",
  phones: 3,
  timeoutSec: 420,
  phaseKey: (c) => {
    const { type, at } = latest(c.msgs, STAGES);
    return `${c.state.phase}-${c.state.phase === "in_round" ? type.replace("standoff_", "") + "-" + at : ""}`;
  },
  settleMs: 450,
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    // A real phone streams orientation all the time: send the facing-away pose until the draw.
    const drawn = (c.msgs.standoff_draw?.at ?? -1) > (c.msgs.standoff_calibrate_start?.at ?? 0);
    const pick = await visible(p, `[data-testid="standoff-pick-${1 + (i % 2)}"]`);
    if (pick && (await pick.getAttribute("data-selected")) !== "true") {
      await pick.click({ timeout: 600 }).catch(() => {});
      return;
    }
    if (!drawn && i === 0 && !c.mem.foul && (await visible(p, '[data-subphase="countdown"]'))) {
      c.mem.foul = 1;
      for (let k = 0; k < 6; k++) {
        await orient(p, TURNED);
        await p.waitForTimeout(100);
      }
      return;
    }
    if (!drawn) await orient(p, FACING_AWAY);
    const lock = await visible(p, '[data-testid="standoff-lock"]');
    if (lock) {
      for (let k = 0; k < 3; k++) await orient(p, FACING_AWAY);
      if (await lock.isEnabled()) await lock.click({ timeout: 600 }).catch(() => {});
      return;
    }
    const fire = await visible(p, '[data-testid="standoff-fire"]');
    if (fire && (await fire.isEnabled())) {
      const drawAt = c.msgs.standoff_draw?.at ?? 0;
      if (c.t() - drawAt < 450 + i * 380) return; // stagger who shoots first
      const fumble = i === 1 && !c.mem["fumble" + drawAt];
      if (fumble) c.mem["fumble" + drawAt] = 1;
      for (let k = 0; k < 3; k++) await orient(p, fumble ? FACING_AWAY : TURNED);
      await fire.dispatchEvent("pointerdown", {}, { timeout: 500 }).catch(() => {});
      await fire.click({ timeout: 500 }).catch(() => {});
    }
  },
};
