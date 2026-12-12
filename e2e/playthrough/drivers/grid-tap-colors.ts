// Grid Tap Colors (3 phones = 3 solo turns a round, 2 rounds): the host taps
// "Phones Are Ready" ~3 s into placement; during a run, whichever phone shows
// TAP! is tapped after a reaction delay set by who is racing: Avery quick,
// Blake medium, Casey slow and freezing ~2.5 s on the fifth light.
import { clickIf, latest, setRounds, visible } from "../helpers";
import type { Ctx, Driver } from "../types";

const MSGS = ["grid_waiting_for_admin", "grid_round_start", "grid_player_announce", "grid_group_start", "grid_group_results", "grid_round_scores"];
const last = (c: Ctx) => latest(c.msgs, MSGS).type;

export const gridTapColors: Driver = {
  game: "registry-10-grid-tap-colors",
  phones: 3,
  timeoutSec: 420,
  phaseKey: (c) => {
    const l = last(c);
    const gi = c.msgs[l]?.payload?.groupIndex;
    return `${c.state.phase}-r${c.state.currentRound}-${c.state.phase === "in_round" ? l.replace("grid_", "") + (gi ?? "") : ""}`;
  },
  settleMs: 700,
  filmEvery: 2200,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round" && (last(c) === "grid_group_start" || (last(c) === "grid_round_scores" && c.t() - c.msgs.grid_round_scores.at < 5000)),
  async afterSelect(host) {
    await setRounds(host, 2);
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const l = last(c);
    if (l === "grid_waiting_for_admin") {
      if (i === 0 && c.t() - c.msgs.grid_waiting_for_admin.at > 3000) await clickIf(p, '[data-testid="grid-ready-btn"]:not([disabled])');
      return;
    }
    if (l !== "grid_group_start") return;
    const k = "lit" + i;
    const tap = await visible(p, '[data-testid="grid-tap-area"]');
    if (!tap) {
      c.mem[k] = 0;
      return;
    }
    if (!c.mem[k]) c.mem[k] = c.t();
    const start = c.msgs.grid_group_start;
    const racer: string = start.payload?.playerNames?.[0] || "";
    const ri = Math.max(0, c.names.indexOf(racer));
    const nk = "n" + racer + start.at;
    const n: number = (c.mem[nk] = c.mem[nk] || 0);
    let delay = [120, 450, 800][ri % 3] + ((c.t() / 37) % 200);
    if (ri % 3 === 2 && n === 4) delay = 2500; // Casey hesitates on the fifth light
    if (c.t() - c.mem[k] < delay) return;
    const b = await tap.boundingBox().catch(() => null);
    if (!b) return;
    await p.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await p.mouse.down();
    await p.mouse.up();
    c.mem[k] = 0;
    c.mem[nk] = n + 1;
  },
};
