// Camp Fire (2 rounds): strike, blow, shake, extinguish.
//  - Phone 1 swipes the striker (the real gesture) and blows into the fake mic
//    (looping noise puffs) with no tap fallback, to exercise the mic path.
//  - Phones 2 and 3 tap the striker and use the blow tap fallback; phone 3 has
//    no mic grant.
//  - Shake is synthetic devicemotion at a different strength per phone (phone 3
//    uses the shake tap fallback when it shows).
import type { Page } from "@playwright/test";
import { enableMic, motion, setRounds, visible } from "../helpers";
import type { Ctx, Driver } from "../types";

const CODE: Record<string, string> = { strike: "S", blow: "B", shake: "K", extinguish: "X" };
interface FirePlayer {
  playerName: string;
  stage?: string;
  finished?: boolean;
}
const live = (c: Ctx) => !!c.msgs.fire_round_start && c.msgs.fire_round_start.at > (c.msgs.fire_round_end?.at ?? -1);
const update = (c: Ctx): { players: FirePlayer[] } | null =>
  c.msgs.fire_update && c.msgs.fire_update.at > (c.msgs.fire_round_start?.at ?? 0) ? c.msgs.fire_update.payload : null;
const stageOf = (c: Ctx, i: number) => {
  const me = (update(c)?.players || []).find((p) => p.playerName === c.names[i]);
  if (!me) return "strike";
  return me.finished ? "done" : me.stage || "done";
};
async function tapBurst(p: Page, sel: string, n: number) {
  const b = await visible(p, sel);
  if (!b) return;
  for (let k = 0; k < n; k++) await b.dispatchEvent("pointerdown", {}, { timeout: 500 }).catch(() => {});
}

export const fireMatchBlowShake: Driver = {
  game: "registry-17-fire-match-blow-shake",
  phones: 3,
  timeoutSec: 360,
  mic: "noise",
  // One screenshot per change in anyone's stage (S/B/K/X, D = done), plus the
  // "Round complete!" / "Time's up!" hold after fire_round_end.
  phaseKey: (c) => {
    const base = `${c.state.phase}-r${c.state.currentRound}`;
    if (c.state.phase !== "in_round") return base;
    if (!c.msgs.fire_round_start) return `${base}-waiting`;
    if (!live(c)) return `${base}-round_end_msg${c.msgs.fire_round_end.payload?.allFinished ? "-all" : "-timeup"}`;
    const u = update(c);
    if (!u) return `${base}-start`;
    const stages = [...u.players]
      .sort((a, b) => String(a.playerName).localeCompare(String(b.playerName)))
      .map((p) => (p.finished ? "D" : CODE[p.stage || ""] || "?"))
      .join("");
    return `${base}-${stages}`;
  },
  settleMs: 500,
  filmEvery: 3000,
  filmWhen: (c) => c.state.phase === "in_round" && live(c),
  async lobbyPhone(p, i) {
    if (i < 2) await enableMic(p);
  },
  async afterSelect(host) {
    await setRounds(host, 2);
  },
  async phone(p, i, c) {
    if (c.state.phase !== "in_round" || !live(c)) return;
    const stage = stageOf(c, i);
    if (stage === "strike") {
      const el = await visible(p, '[data-testid="fire-strike-btn"]');
      const b = el && (await el.boundingBox().catch(() => null));
      if (!b) return;
      const y = b.y + b.height / 2;
      if (i === 0) {
        await p.mouse.move(b.x + b.width * 0.1, y);
        await p.mouse.down();
        for (let k = 0; k < 3; k++) {
          await p.mouse.move(b.x + b.width * 0.9, y, { steps: 4 });
          await p.mouse.move(b.x + b.width * 0.1, y, { steps: 4 });
        }
        await p.mouse.up();
        return;
      }
      // A tap: pointerdown + pointerup with no stroke (the striker counts it on release).
      for (let k = 0; k < ([3, 2, 1][i] ?? 1); k++) {
        await p.mouse.move(b.x + b.width / 2, y);
        await p.mouse.down();
        await p.mouse.up();
      }
      return;
    }
    if (stage === "extinguish") return tapBurst(p, '[data-testid="fire-extinguish-btn"]', [4, 3, 2][i] ?? 2);
    if (stage === "blow") {
      if (i > 0) await tapBurst(p, '[data-testid="fire-blow-tap-btn"]', 3);
      return;
    }
    if (stage === "shake") {
      if (i === 2 && (await visible(p, '[data-testid="fire-shake-tap-btn"]'))) return tapBurst(p, '[data-testid="fire-shake-tap-btn"]', 2);
      const s = [22, 16, 13][i] ?? 13;
      const k = (c.mem["sh" + i] = (c.mem["sh" + i] || 0) + 1);
      await motion(p, { x: k % 2 ? s : -s, y: 3, z: 0 });
    }
  },
};
