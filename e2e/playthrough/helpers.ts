/**
 * e2e/playthrough/helpers.ts
 *
 * Small, best-effort page helpers for drivers. None of them throw: a driver
 * step that can't find its button simply does nothing this tick and tries
 * again on the next one.
 */
import type { Locator, Page } from "@playwright/test";

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** `[data-testid="id"]`. */
export const tid = (id: string) => `[data-testid="${id}"]`;

/** First visible element matching the selector, or null. */
export async function visible(p: Page, sel: string): Promise<Locator | null> {
  try {
    const l = p.locator(sel);
    const n = await l.count();
    for (let i = 0; i < n; i++) if (await l.nth(i).isVisible()) return l.nth(i);
  } catch {
    // Page navigating or closed: nothing to find this tick.
  }
  return null;
}

/** Click the first visible (and, by default, enabled) match. */
export async function clickIf(p: Page, sel: string, opts: { enabledOnly?: boolean; force?: boolean } = {}): Promise<boolean> {
  const el = await visible(p, sel);
  if (!el) return false;
  try {
    if (opts.enabledOnly !== false && !(await el.isEnabled())) return false;
    await el.click({ timeout: 800, force: !!opts.force });
    return true;
  } catch {
    return false;
  }
}

/** Fill the first visible match; false if it already holds the text. */
export async function fillIf(p: Page, sel: string, text: string): Promise<boolean> {
  const el = await visible(p, sel);
  if (!el) return false;
  try {
    if ((await el.inputValue()) === text) return false;
    await el.fill(text, { timeout: 800 });
    return true;
  } catch {
    return false;
  }
}

/** Click the first visible, enabled element in `scope` whose text matches. */
export async function clickText(p: Page, re: RegExp, scope = "button"): Promise<string | null> {
  try {
    const l = p.locator(scope);
    const n = await l.count();
    for (let i = 0; i < n; i++) {
      const el = l.nth(i);
      if (!(await el.isVisible()) || !(await el.isEnabled())) continue;
      const t = (await el.innerText()).trim();
      if (re.test(t)) {
        await el.click({ timeout: 800 });
        return t;
      }
    }
  } catch {
    // Best effort.
  }
  return null;
}

/** Set every matching range input to a value and fire input + change. */
export async function setRange(p: Page, sel: string, value: number): Promise<number> {
  try {
    const l = p.locator(sel);
    const n = await l.count();
    for (let i = 0; i < n; i++) {
      await l.nth(i).evaluate((el, v) => {
        const input = el as HTMLInputElement;
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, String(v));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, value);
    }
    return n;
  } catch {
    return 0;
  }
}

/** One synthetic devicemotion reading (headless Chromium has no sensors). */
export function motion(p: Page, { x = 0, y = 0, z = 0, g = true } = {}): Promise<void> {
  return p
    .evaluate(([x, y, z, g]) => {
      window.dispatchEvent(
        new DeviceMotionEvent("devicemotion", {
          acceleration: { x, y, z },
          accelerationIncludingGravity: { x, y, z: z + (g ? 9.81 : 0) },
          rotationRate: { alpha: 0, beta: 0, gamma: 0 },
          interval: 16,
        }),
      );
    }, [x, y, z, g] as const)
    .catch(() => {});
}

/** One synthetic deviceorientation reading. */
export function orient(p: Page, { alpha = 0, beta = 0, gamma = 0 } = {}): Promise<void> {
  return p
    .evaluate(([alpha, beta, gamma]) => {
      window.dispatchEvent(new DeviceOrientationEvent("deviceorientation", { alpha, beta, gamma, absolute: false }));
    }, [alpha, beta, gamma] as const)
    .catch(() => {});
}

/**
 * Lobby: turn the mic on through the phone's consent sheet, retrying until
 * the phone's own chip no longer says "Mic: Not enabled".
 */
export async function enableMic(p: Page): Promise<boolean> {
  const dialog = p.getByTestId("consent-dialog");
  for (let attempt = 0; attempt < 4; attempt++) {
    const needsMic = !!(await visible(p, "text=/Mic: Not enabled/"));
    if (!needsMic) {
      if (await dialog.isVisible().catch(() => false)) {
        await clickText(p, /^Continue$/);
        await dialog.waitFor({ state: "hidden", timeout: 4000 }).catch(() => {});
      }
      return true;
    }
    if (!(await dialog.isVisible().catch(() => false))) {
      await clickText(p, /^Enable$/);
    }
    const enableBtn = dialog.locator('button:has-text("Enable Permissions"), button:has-text("Try again")').first();
    await enableBtn.waitFor({ state: "visible", timeout: 4000 }).catch(() => {});
    await enableBtn.click({ timeout: 4000 }).catch(() => {});
    await dialog.waitFor({ state: "hidden", timeout: 6000 }).catch(() => {});
    await p.waitForTimeout(400);
  }
  return false;
}

async function readNum(host: Page, testId: string): Promise<number> {
  try {
    return parseInt(await host.getByTestId(testId).innerText({ timeout: 800 }), 10);
  } catch {
    return NaN;
  }
}

/**
 * Click the host's −/+ stepper until the value the server reflects back hits
 * the target. Each click waits for the round trip, so it never double-sends,
 * and it stops if the server clamps (e.g. Lowball's 3-round minimum).
 */
async function stepTo(host: Page, testId: string, less: string, more: string, target: number, step: number): Promise<boolean> {
  for (let k = 0; k < 40; k++) {
    const cur = await readNum(host, testId);
    if (!Number.isFinite(cur)) return false;
    if (Math.abs(cur - target) < step) return true;
    const btn = host.locator(`button[aria-label="${cur > target ? less : more}"]`).first();
    try {
      if (!(await btn.isEnabled({ timeout: 500 }))) return false;
      await btn.click({ timeout: 800 });
    } catch {
      return false;
    }
    let moved = false;
    for (let w = 0; w < 15 && !moved; w++) {
      await sleep(100);
      moved = (await readNum(host, testId)) !== cur;
    }
    if (!moved) return false; // the server clamped it
  }
  return false;
}

/** Lobby config: number of rounds. */
export const setRounds = (host: Page, n: number) => stepTo(host, "config-rounds", "Fewer rounds", "More rounds", n, 1);
/** Lobby config: round time in seconds (the stepper moves in 10 s). */
export const setTime = (host: Page, secs: number) => stepTo(host, "config-time", "Less time", "More time", secs, 10);

/** Name of the most recent of these message types, and when it arrived. */
export function latest(msgs: Record<string, { at: number }>, types: readonly string[]): { type: string; at: number } {
  let type = "";
  let at = -1;
  for (const s of types) {
    const m = msgs[s];
    if (m && m.at > at) {
      at = m.at;
      type = s;
    }
  }
  return { type, at };
}
