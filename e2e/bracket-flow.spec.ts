/**
 * e2e/bracket-flow.spec.ts
 *
 * End-to-end test for the fixed-tree bracket flow (Q4) using Tap Speed
 * (registry-03), the bracket-capable game with the shortest heats:
 *
 *   host + 1 player + TV → select "Tap Speed" → instructions → bracket
 *   wave reveal → 1v1 heat (player taps, host idles) → champion → scoreboard.
 *
 * With exactly 2 players the bracket is a single 1v1 heat, so the flow is
 * deterministic: the tapping player always wins the heat and the tournament.
 */

import { test, expect, Page, BrowserContext } from "@playwright/test";
import {
  confirmInstructions,
  getHostRoomCode,
  hostSelectGame,
  hostStartGame,
  joinAsPlayer,
  joinAsViewer,
  startAsHost,
} from "./helpers";

test.describe("Tap Speed bracket flow", () => {
  // Bracket heats run on seeded 5–20s match timers plus reveal/countdown
  // delays — the whole flow can take ~60s worst case.
  test.setTimeout(120_000);

  let hostCtx: BrowserContext;
  let tvCtx: BrowserContext;
  let p1Ctx: BrowserContext;

  let hostPage: Page;
  let tvPage: Page;
  let phone1: Page;

  test.beforeEach(async ({ browser }) => {
    hostCtx = await browser.newContext();
    tvCtx = await browser.newContext();
    p1Ctx = await browser.newContext();

    hostPage = await hostCtx.newPage();
    tvPage = await tvCtx.newPage();
    phone1 = await p1Ctx.newPage();
  });

  test.afterEach(async () => {
    await hostCtx?.close();
    await tvCtx?.close();
    await p1Ctx?.close();
  });

  test("B01 — 2-player bracket runs lobby → heat → champion → scoreboard", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");

    // Host selects Tap Speed (bracket-capable) and starts.
    await hostSelectGame(hostPage, "Tap Speed");
    await hostStartGame(hostPage);

    // Instructions phase, then everyone confirms.
    await expect(tvPage.locator('[data-testid="instructions-screen"]')).toBeVisible({ timeout: 10_000 });
    await confirmInstructions(hostPage, [phone1]);

    // Both phones land in the Tap Speed bracket UI; the TV shows the Tap
    // Speed board plus the shared bracket panel overlay.
    await expect(phone1.locator('[data-testid="tap-speed"]')).toBeVisible({ timeout: 15_000 });
    await expect(tvPage.locator('[data-testid="tap-speed-tv"]')).toBeVisible({ timeout: 15_000 });
    await expect(tvPage.locator('[data-testid="bracket-tv-panel"]')).toBeVisible({ timeout: 15_000 });

    // Wait for the heat's tapping phase, then tap once as Alice.
    // The pad re-renders on every tap (the count is inside it), which
    // detaches the element mid-click — so dispatch mousedown directly
    // instead of using actionability-checked clicks.
    const tapPad = phone1.locator('[data-testid="tap-speed"] div.aspect-square');
    await expect(tapPad).toBeVisible({ timeout: 30_000 });
    await tapPad.dispatchEvent("mousedown");

    // One confirmed tap is enough: the host never taps, so Alice wins the
    // heat 1–0 (rapid-fire taps would trip the server's input rate limit).
    await expect(phone1.locator('[data-testid="tap-speed-my-count"]')).toHaveText("1", {
      timeout: 10_000,
    });

    // Host never taps, so Alice wins the only heat and the tournament.
    // The TV shows the tournament result and then the scoreboard phase.
    await expect(tvPage.locator('[data-testid="scoreboard-screen"]')).toBeVisible({ timeout: 60_000 });
    await expect(tvPage.locator('[data-testid="scoreboard-screen"]')).toContainText("Alice");
  });
});
