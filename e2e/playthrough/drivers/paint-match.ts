// Paint Match (1 round): phone 1 mixes deliberately (moves several sliders
// over time), phone 2 does the lazy 50/50/50 mix, phone 3 locks in late.
// paintMatchEight adds 5 bots that submit fixed mixes, for the 8-player reveal.
import { clickIf, setRange, visible } from "../helpers";
import type { Driver } from "../types";

const MIXES = [
  { red: 0, yellow: 40, blue: 60, white: 10, black: 5 },
  { red: 10, yellow: 70, blue: 40, white: 0, black: 0 },
  { red: 60, yellow: 60, blue: 0, white: 30, black: 0 },
  { red: 0, yellow: 0, blue: 80, white: 50, black: 0 },
  { red: 30, yellow: 20, blue: 50, white: 0, black: 20 },
];

export const paintMatch: Driver = {
  game: "registry-40-paint-match",
  phones: 3,
  timeoutSec: 420,
  filmEvery: 5000,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round",
  async afterSelect(host) {
    for (let k = 0; k < 4; k++) await clickIf(host, 'button[aria-label="Fewer rounds"]');
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    if (!(await visible(p, '[data-testid="submit-button"]'))) return;
    const k = "n" + i + "-" + c.state.currentRound;
    const n: number = (c.mem[k] = (c.mem[k] || 0) + 1);
    if (i === 0) {
      const plan: [string, number][] = [["red", 70], ["yellow", 40], ["blue", 10], ["white", 20], ["yellow", 55], ["black", 5]];
      if (n <= plan.length * 3) {
        const [col, v] = plan[Math.floor((n - 1) / 3)];
        await setRange(p, `[data-testid="slider-${col}"]`, v);
        return;
      }
      if (n === plan.length * 3 + 2) await clickIf(p, '[data-testid="submit-button"]');
    } else if (i === 1) {
      if (n === 2) for (const col of ["red", "yellow", "blue"]) await setRange(p, `[data-testid="slider-${col}"]`, 50);
      if (n === 6) await clickIf(p, '[data-testid="submit-button"]');
    } else {
      if (n === 4) await setRange(p, '[data-testid="slider-blue"]', 80);
      if (n === 30) await clickIf(p, '[data-testid="submit-button"]');
    }
  },
};

export const paintMatchEight: Driver = {
  ...paintMatch,
  bots: 5,
  botEveryMs: 1500,
  bot(r, i, c) {
    if (c.state.phase !== "in_round") return;
    const round = c.state.currentRound ?? 0;
    if (c.mem.botRound !== round) {
      c.mem.botRound = round;
      c.mem.botRoundAt = c.t();
    }
    const k = "pmbot" + i + "-" + round;
    if (c.mem[k] || c.t() - c.mem.botRoundAt < 3000 + i * 900) return;
    c.mem[k] = 1;
    const m = MIXES[(i + round) % MIXES.length];
    const mix = Object.fromEntries(Object.entries(m).map(([key, v]) => [key, v / 100])); // mixes are 0..1
    r.send("game_input", { action: "mix_update", mix });
    r.send("game_input", { action: "mix_submit", mix });
  },
};
