/**
 * e2e/resilience.spec.ts
 *
 * Rainy-day flows (docs/resilience-audit.md) against the real server and
 * production client build:
 *   RS01  a phone that loses its network mid-round gets back in by itself
 *   RS02  a phone gone longer than the reconnect grace (app killed, tab
 *         closed) comes back mid-game from a fresh tab, sits the round out,
 *         and plays the next one — it used to get "Game already in progress"
 *
 * Set RECONNECT_GRACE_SECONDS (read by the server too) to shorten RS02.
 */

import { test, expect, Page, BrowserContext } from "@playwright/test";
import {
  confirmInstructions,
  getHostRoomCode,
  hostConfigureGame,
  hostSelectGame,
  hostStartGame,
  joinAsPlayer,
  joinAsViewer,
  startAsHost,
} from "./helpers";

const GRACE_MS = (Number(process.env.RECONNECT_GRACE_SECONDS) || 30) * 1000;

test.describe("Rainy day: flaky phones", () => {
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

  async function startDontGetCaught(rounds: number, timeSecs: number) {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");
    await hostSelectGame(hostPage, "Don't Get Caught");
    await hostConfigureGame(hostPage, { expectDefaultRounds: 3, rounds, timeSecs });
    await hostStartGame(hostPage);
    await confirmInstructions(hostPage, [phone1]);
    await expect(phone1.locator('[data-testid="phone-game"]')).toBeVisible({ timeout: 15_000 });
    return code;
  }

  test("RS01 — a phone that loses its network mid-round reconnects by itself", async () => {
    test.setTimeout(150_000);
    await startDontGetCaught(1, 90);

    await p1Ctx.setOffline(true);
    // Either the socket closes or the heartbeat watchdog notices the silence.
    await expect(phone1.getByTestId("reconnecting-panel")).toBeVisible({ timeout: 25_000 });
    await expect(phone1.getByTestId("reconnecting-panel")).toContainText(/offline/i, { timeout: 10_000 });

    await p1Ctx.setOffline(false);
    await expect(phone1.locator('[data-testid="phone-game"]')).toBeVisible({ timeout: 30_000 });
    await expect(phone1.getByTestId("reconnecting-panel")).toBeHidden();
  });

  test("RS02 — a phone gone past the grace comes back mid-game from a fresh tab", async () => {
    test.setTimeout(GRACE_MS + 200_000);
    await startDontGetCaught(2, Math.min(180, Math.ceil((GRACE_MS + 40_000) / 10_000) * 10));

    // The app is killed / the tab is closed: no goodbye, sessionStorage gone.
    await phone1.close();
    await hostPage.waitForTimeout(GRACE_MS + 5_000);

    phone1 = await p1Ctx.newPage();
    await phone1.goto("/");
    await phone1.click('[data-testid="role-player-btn"]');
    // The last-room hint (localStorage) offers the way back.
    await expect(phone1.getByTestId("landing-rejoin-btn")).toBeVisible({ timeout: 10_000 });
    await phone1.getByTestId("landing-rejoin-btn").click();

    // Back in the room, sitting out the rest of this round…
    await expect(phone1.getByTestId("game-sitting-out")).toBeVisible({ timeout: 20_000 });
    await expect(phone1.getByTestId("error-panel")).toBeHidden();
    // …and playing again when the next one starts.
    await expect(phone1.locator('[data-testid="phone-game"]')).toBeVisible({ timeout: 150_000 });
  });
});
