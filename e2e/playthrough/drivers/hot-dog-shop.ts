// Hot Dog Shop (bracket heats, 5 players: a 2-heat and a 3-heat, then a final).
//  - Phone 1 squeezes with Space; phone 2 drags across the dog with the mouse
//    and alternates ketchup and mustard; phone 3 overfills every 3rd dog.
//  - Two bots report finished dogs over the socket at different paces; bot 2
//    drowns some.
// A squeeze is held across ticks and released in the page the moment the meter
// reaches the line, so a slow tick can't overfill a dog.
import type { Page } from "@playwright/test";
import { latest } from "../helpers";
import type { Driver } from "../types";

const STAGES = ["hds_bracket_init", "hds_wave_start", "hds_countdown", "hds_timer_start", "hds_heat_result", "hds_sloppiest", "hds_bracket_round_advance", "hds_tournament_complete"];

/** In-page watcher: releases the held squeeze at the line (or 1.5× for a sloppy dog). */
async function watcher(p: Page, i: number) {
  await p
    .evaluate((i) => {
      const w = window as unknown as { __hw?: number; __hold?: boolean; __sloppy?: boolean; __pid?: number };
      if (w.__hw) return;
      w.__hw = window.setInterval(() => {
        if (!w.__hold) return;
        const m = document.querySelector('[data-testid="hds-meter"]');
        if (!m) return;
        const done = w.__sloppy ? Number(m.getAttribute("data-fill")) >= 1.5 : m.getAttribute("data-ready") === "true";
        if (!done) return;
        w.__hold = false;
        if (i === 1) window.dispatchEvent(new PointerEvent("pointerup", { pointerId: w.__pid || 1, bubbles: true, pointerType: "mouse" }));
        else document.querySelector('[data-testid="hds-stage"]')?.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space", bubbles: true }));
      }, 16);
      window.addEventListener(
        "pointerdown",
        (e) => {
          w.__pid = e.pointerId;
        },
        true,
      );
    }, i)
    .catch(() => {});
}

interface Hold {
  hold: boolean;
  k: number;
  t: number;
  b: { x: number; y: number; width: number; height: number } | null;
  right: boolean;
}

export const hotDogShop: Driver = {
  game: "registry-41-hot-dog-shop",
  phones: 3,
  bots: 2,
  botEveryMs: 250,
  timeoutSec: 720,
  phaseKey: (c) => {
    const { type, at } = latest(c.msgs, STAGES);
    return `${c.state.phase}-r${c.state.currentRound}-${c.state.phase === "in_round" ? type.replace("hds_", "") + at : ""}`;
  },
  settleMs: 400,
  filmEvery: 2600,
  filmPhones: true,
  filmWhen: (c) => c.state.phase === "in_round" && (c.msgs.hds_timer_start?.at ?? 0) > (c.msgs.hds_heat_result?.at ?? -1),
  async phone(p, i, c) {
    const m: Hold = (c.mem["p" + i] = c.mem["p" + i] || { hold: false, k: 0, t: 0, b: null, right: true });
    const release = async () => {
      if (!m.hold) return;
      m.hold = false;
      if (i === 1) await p.mouse.up().catch(() => {});
      else await p.keyboard.up("Space").catch(() => {});
    };
    if (c.state.phase !== "in_round" || !(await p.locator('[data-testid="hds-live"]').count())) {
      await release();
      return;
    }
    const sloppy = i === 2 && m.k % 3 === 2;
    await watcher(p, i);
    if (m.hold) {
      const done = await p.evaluate(() => !(window as unknown as { __hold?: boolean }).__hold).catch(() => true);
      if (done || Date.now() - m.t > 9000) {
        await release();
        return;
      }
      if (i === 1 && m.b) {
        // Keep sweeping so the drag speed stays up.
        for (let s = 0; s < 3; s++) {
          await p.mouse.move(m.b.x + m.b.width * (m.right ? 0.85 : 0.15), m.b.y + m.b.height / 2, { steps: 5 });
          m.right = !m.right;
        }
      }
      return;
    }
    const dog = p.locator('[data-testid="hds-dog"][data-state="ready"]');
    if (!(await dog.count())) return;
    m.k += 1;
    m.t = Date.now();
    if (i === 1) {
      const order = (await dog.getAttribute("data-order").catch(() => "ketchup")) || "ketchup";
      if (order === "both") {
        // Use Space for "both" orders so the virtual squeeze handles both condiments cleanly.
        await p.focus('[data-testid="hds-stage"]').catch(() => {});
        await p.keyboard.down("Space");
      } else {
        await p.click(`[data-testid="hds-bottle-${order}"]`, { timeout: 500 }).catch(() => {});
        m.b = await dog.boundingBox();
        if (!m.b) return;
        await p.mouse.move(m.b.x + m.b.width * 0.15, m.b.y + m.b.height / 2);
        await p.mouse.down();
      }
    } else {
      await p.focus('[data-testid="hds-stage"]').catch(() => {});
      await p.keyboard.down("Space");
    }
    await p
      .evaluate((s) => {
        const w = window as unknown as { __hold?: boolean; __sloppy?: boolean };
        w.__sloppy = s;
        w.__hold = true;
      }, sloppy)
      .catch(() => {});
    m.hold = true;
  },
  bot(r, i, c) {
    if (c.state.phase !== "in_round") return;
    const L = r.last;
    const go = L.hds_go;
    if (!go) return;
    if (c.mem["go" + i] !== go) {
      c.mem["go" + i] = go;
      c.mem["srv" + i] = go.served ?? 0;
      c.mem["bt" + i] = c.t();
      c.mem["res" + i] = L.hds_heat_result;
    }
    if (L.hds_heat_result && L.hds_heat_result !== c.mem["res" + i]) return; // heat over
    for (const t of ["hds_dog_ok", "hds_dog_rejected"]) {
      if (L[t] && L[t] !== c.mem[t + i]) {
        c.mem[t + i] = L[t];
        if (L[t].matchId === go.matchId) {
          c.mem["srv" + i] = L[t].served;
          if (t === "hds_dog_rejected") {
            c.mem["sent" + i] = null;
            c.log(`bot ${i} dog rejected: ${L[t].reason}`);
          }
        }
      }
    }
    const gap = 1300 + i * 700;
    if (c.t() - c.mem["bt" + i] < gap) return;
    const s: number = c.mem["srv" + i];
    const dogs: { target: number; order?: "ketchup" | "mustard" | "both" }[] = go.dogs || [];
    if (s >= dogs.length || c.mem["sent" + i] === `${go.matchId}:${s}`) return;
    c.mem["bt" + i] = c.t();
    c.mem["sent" + i] = `${go.matchId}:${s}`;
    const spec = dogs[s];
    const total = i === 1 && s % 4 === 3 ? spec.target * 1.8 : spec.target;
    const ketchup = spec.order === "mustard" ? 0 : spec.order === "both" ? total * 0.5 : total;
    const mustard = spec.order === "ketchup" ? 0 : spec.order === "both" ? total * 0.5 : total;
    r.send("game_input", { action: "dog_done", matchId: go.matchId, dogIndex: s, ketchup, mustard, spill: 0, ms: gap });
  },
};
