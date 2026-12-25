// Tap Speed (simultaneous heats): 3 phones mash the pad at different speeds and
// 2 bots tap over the socket, so the 5-player bracket opens with a 3-player heat.
import { latest } from "../helpers";
import type { Ctx, Driver } from "../types";

const STAGES = ["tap_bracket_init", "tap_wave_start", "tap_countdown", "tap_timer_start", "tap_heat_result", "tap_bracket_round_advance", "tap_tournament_complete"];
const racing = (c: Ctx) => (c.msgs.tap_timer_start?.at ?? 0) > (c.msgs.tap_heat_result?.at ?? -1);

export const tapSpeed: Driver = {
  game: "registry-03-tap-speed",
  phones: 3,
  bots: 2,
  botEveryMs: 160,
  timeoutSec: 420,
  phaseKey: (c) => {
    const { type, at } = latest(c.msgs, STAGES);
    return `${c.state.phase}-r${c.state.currentRound}-${c.state.phase === "in_round" ? type.replace("tap_", "") + at : ""}`;
  },
  settleMs: 400,
  filmEvery: 2200,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round" && racing(c),
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const pad = p.locator('[data-testid="tap-speed-pad"]');
    if (!(await pad.count())) return;
    for (let k = 0; k < 2 + i * 2; k++) {
      await pad.first().dispatchEvent("mousedown", {}, { timeout: 400 }).catch(() => {});
      await p.waitForTimeout(35);
    }
  },
  bot(r, i, c) {
    if (c.state.phase !== "in_round" || !racing(c)) return;
    r.send("game_input", { action: "tap" });
    if (i === 1) r.send("game_input", { action: "tap" });
  },
};
