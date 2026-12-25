// Bird Flight: 4 phones + 1 bot = a pair and a trio.
//  - Naming: each phone picks a suggestion and locks (phone 4 types its own word).
//  - Flying: phones 1 and 3 flap with synthetic device motion (an in-page 60 Hz
//    sine, ~2 Hz flaps, phone 3 weaker so its team drifts); phones 2 and 4 use
//    the tap fallback at different rates; the bot sends flap summaries.
// Taps and flaps run inside the page so screenshot pauses can't starve them.
import type { Page } from "@playwright/test";
import { clickIf, fillIf, visible } from "../helpers";
import type { Driver } from "../types";

const T = (id: string) => `[data-testid="${id}"]`;
type Win = Record<string, number | undefined>;

/** Tap the fallback button every `gap` ms (0 stops). */
async function tapper(p: Page, gap: number) {
  await p
    .evaluate(
      ([gap, sel]) => {
        const w = window as unknown as Win;
        if (!gap) {
          if (w.__bt) clearInterval(w.__bt);
          w.__bt = 0;
          return;
        }
        if (w.__bt) return;
        w.__bt = window.setInterval(() => {
          document.querySelector(sel)?.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true, pointerType: "touch" }));
        }, gap);
      },
      [gap, T("bird-tap")] as const,
    )
    .catch(() => {});
}

/** Stream devicemotion: a 2 Hz flap of amplitude `amp` (m/s²). */
async function flapper(p: Page, amp: number) {
  await p
    .evaluate((amp) => {
      const w = window as unknown as Win;
      if (w.__bf && w.__bfAmp === amp) return;
      if (w.__bf) clearInterval(w.__bf);
      w.__bfAmp = amp;
      const t0 = performance.now();
      w.__bf = window.setInterval(() => {
        const t = (performance.now() - t0) / 1000;
        const v = amp * Math.sin(2 * Math.PI * 2 * t);
        window.dispatchEvent(
          new DeviceMotionEvent("devicemotion", {
            acceleration: { x: 0, y: v, z: 0 },
            accelerationIncludingGravity: { x: 0, y: 9.81 + v, z: 0 },
            rotationRate: { alpha: 0, beta: 0, gamma: 0 },
            interval: 16,
          }),
        );
      }, 16);
    }, amp)
    .catch(() => {});
}

export const birdFlight: Driver = {
  game: "registry-35-bird-flight",
  phones: 4,
  bots: 1,
  botEveryMs: 100,
  timeoutSec: 600,
  phaseKey: (c) => {
    const ph = c.msgs.bird_phase?.payload?.phase || "";
    return `${c.state.phase}-r${c.state.currentRound}-${c.state.phase === "in_round" ? ph : ""}`;
  },
  settleMs: 400,
  filmEvery: 3000,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round" && ["flight", "preflight"].includes(c.msgs.bird_phase?.payload?.phase),
  async phone(p, i, c) {
    // A real phone keeps sending readings at rest, so between rounds send rest-level ones.
    if (c.state.phase !== "in_round") {
      if (i % 2 === 0) await flapper(p, 0.3);
      else await tapper(p, 0);
      return;
    }
    if (i % 2 === 0 && !c.mem["mo" + i] && (await clickIf(p, T("bird-enable-motion")))) {
      c.mem["mo" + i] = 1;
      c.log(`p${i + 1} turned on motion`);
    }
    const mode = await p.getAttribute(T("bird-phone"), "data-input", { timeout: 300 }).catch(() => null);
    if (mode && c.mem["mode" + i] !== mode) {
      c.mem["mode" + i] = mode;
      c.log(`p${i + 1} input=${mode} sub=${c.msgs.bird_phase?.payload?.phase}`);
    }
    if (await visible(p, T("bird-name-lock"))) {
      if ((await p.getAttribute(T("bird-name-lock"), "data-locked").catch(() => null)) === "true") return;
      const k = `nm${i}`;
      if (!c.mem[k]) {
        c.mem[k] = 1;
        if (i === 3 && (await fillIf(p, T("bird-name-input"), "Zoomy"))) return;
        const chips = p.locator(T("bird-suggestion"));
        const n = await chips.count();
        if (n) await chips.nth(i % n).click({ timeout: 600 }).catch(() => {});
        return;
      }
      if (c.mem[k] === 1) {
        c.mem[k] = 2;
        await p.waitForTimeout(400 + i * 500);
      }
      await clickIf(p, `${T("bird-name-lock")}:not([disabled])`);
      return;
    }
    const flying = (await visible(p, T("bird-preflight"))) || (await visible(p, T("bird-flight")));
    if (i % 2 === 0) {
      if (!flying) {
        await flapper(p, 0.3);
        return;
      }
      if (await clickIf(p, T("bird-enable-motion"))) c.log(`p${i + 1} turned on motion (in flight)`);
      await clickIf(p, T("bird-switch-motion"));
      await flapper(p, i === 0 ? 18 : 11);
      return;
    }
    if (!flying) {
      await tapper(p, 0);
      return;
    }
    if (await clickIf(p, T("bird-use-tap"))) return;
    await tapper(p, i === 1 ? 150 : 190);
  },
  bot(r, i, c) {
    if (c.state.phase !== "in_round") return;
    if (!c.mem["req" + i]) {
      c.mem["req" + i] = 1;
      r.send("game_input", { action: "request_round_state" });
    }
    const ph = (r.last.bird_phase || c.msgs.bird_phase?.payload || {}).phase;
    if (ph === "naming") {
      const you = r.last.bird_you || {};
      if (!c.mem["bw" + i] && (you.suggestions || []).length) {
        c.mem["bw" + i] = c.t();
        r.send("game_input", { action: "name_word", word: you.suggestions[1] || you.suggestions[0] });
      }
      if (c.mem["bw" + i] && !c.mem["bl" + i] && c.t() - c.mem["bw" + i] > 2500) {
        c.mem["bl" + i] = 1;
        r.send("game_input", { action: "name_lock", locked: true });
      }
      return;
    }
    if (ph === "preflight" || ph === "flight") {
      // Flap steadily, glide for a beat every ~8 s.
      const glide = Math.floor(c.t() / 1000) % 8 === 7;
      r.send("game_input", { action: "flap", a: glide ? 0 : 0.9, r: glide ? 0 : 2, m: "tap" });
    }
  },
};
