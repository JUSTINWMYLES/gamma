// Shave the Yak: the phone strokes across the body and head fur, one stroke a
// tick, with every 5th stroke a deliberate miss (dragged off the yak). Bot 1
// rasters the body and head over the socket; bot 2 stays quiet.
import type { Page } from "@playwright/test";
import { visible } from "../helpers";
import type { Driver } from "../types";

type Box = { x: number; y: number; width: number; height: number };
async function stroke(p: Page, b: Box, x0: number, x1: number, y: number, steps = 7) {
  await p.mouse.move(b.x + b.width * x0, b.y + b.height * y);
  await p.mouse.down();
  for (let s = 1; s <= steps; s++) await p.mouse.move(b.x + b.width * (x0 + ((x1 - x0) * s) / steps), b.y + b.height * y);
  await p.mouse.up();
}

export const shaveTheYak: Driver = {
  game: "registry-19-shave-the-yak",
  phones: 1,
  phoneScale: 1,
  bots: 2,
  botEveryMs: 200,
  filmEvery: 3000,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round",
  async phone(p, i, c) {
    if (c.state.phase !== "in_round") return;
    const steady = await visible(p, '[data-testid="yak-steady-btn"]');
    if (steady) {
      await steady.dispatchEvent("pointerdown", {}, { timeout: 500 }).catch(() => {});
      await p.waitForTimeout(900);
      await steady.dispatchEvent("pointerup", {}, { timeout: 500 }).catch(() => {});
      return;
    }
    const cv = await visible(p, '[data-testid="yak-3d-viewport"] canvas');
    const b = cv && (await cv.boundingBox());
    if (!b) return;
    const k = (c.mem[i] = (c.mem[i] || 0) + 1);
    if (k % 5 === 0) {
      await p.mouse.move(b.x + b.width * 0.5, b.y + b.height * 0.59);
      await p.mouse.down();
      for (let s = 1; s <= 10; s++) await p.mouse.move(b.x + b.width * (0.5 + 0.045 * s), b.y + b.height * (0.59 + 0.035 * s));
      await p.mouse.up();
      return;
    }
    const rows = [0.56, 0.575, 0.59, 0.605, 0.62];
    await stroke(p, b, 0.15, 0.85, rows[k % rows.length] + (Math.floor(k / rows.length) % 3) * 0.004);
  },
  bot(r, i, c) {
    if (i !== 0 || c.state.phase !== "in_round") return;
    const k = (c.mem.bot = (c.mem.bot || 0) + 1);
    const y = 8 + ((Math.floor(k / 2) * 16) % 272);
    r.send("game_input", { action: "swipe", strokeId: k, part: k % 2 ? "body" : "head", points: [0, y, 100, y, 200, y, 300, y], onTarget: true });
  },
};
