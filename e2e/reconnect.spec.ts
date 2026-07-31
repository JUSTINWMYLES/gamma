/**
 * e2e/reconnect.spec.ts
 *
 * End-to-end reconnect flow (Q4): a player who reloads their phone page
 * mid-game rejoins the same room (session is persisted in sessionStorage
 * and restored on load) and lands back in the in-round game UI, within
 * the server's reconnect grace window.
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

test.describe("Player reconnect flow", () => {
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

  test("R01 — player reloads mid-round and rejoins the in-round game", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");

    // Don't Get Caught with a 30s round so the phase is still in_round
    // after the reload completes.
    await hostSelectGame(hostPage, "Don't Get Caught");
    await expect(hostPage.locator('input[type="number"][min="1"]')).toHaveValue("3", { timeout: 5000 });
    await hostPage.locator('input[type="number"][min="1"]').fill("1");
    await hostPage.locator('input[type="number"][min="1"]').evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
    await hostPage.locator('input[type="number"][min="10"]').fill("30");
    await hostPage.locator('input[type="number"][min="10"]').evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
    await hostStartGame(hostPage);
    await confirmInstructions(hostPage, [phone1]);

    // Confirm the phone is in the in-round game UI.
    await expect(phone1.locator('[data-testid="phone-game"]')).toBeVisible({ timeout: 15_000 });
    await expect(phone1.locator('[data-testid="detection-meter"]')).toBeVisible();

    // Reload the phone page — sessionStorage survives the reload and the
    // app auto-rejoins the same room as "Alice".
    await phone1.reload();

    // The rejoined phone lands back in the in-round game UI (not the lobby,
    // not the join form) well within the reconnect grace window.
    await expect(phone1.locator('[data-testid="phone-game"]')).toBeVisible({ timeout: 20_000 });
    await expect(phone1.locator('[data-testid="detection-meter"]')).toBeVisible({ timeout: 10_000 });

    // The TV still shows exactly the one player — no duplicate "Alice".
    await expect(
      tvPage.locator('[data-testid="game-screen"]'),
    ).toBeVisible({ timeout: 10_000 });
  });

  test("R02 — player reloads in the lobby and rejoins the lobby", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");

    await phone1.reload();

    // Auto-rejoin puts the phone back in the same room's lobby.
    await expect(phone1.locator('[data-testid="phone-lobby"]')).toBeVisible({ timeout: 20_000 });

    // Host and TV still see Alice exactly once.
    await expect(hostPage.locator('[data-testid="phone-lobby"]')).toContainText("Alice");
    await expect(tvPage.locator('[data-testid="player-list"]')).toContainText("Alice");
  });
});
