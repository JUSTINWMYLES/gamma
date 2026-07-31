/**
 * e2e/game-flow.spec.ts
 *
 * End-to-end test for the full registry-14 game session flow.
 *
 * Actual app flow:
 *   1. Host player goes to APP_URL → picks "Player" → picks "Host" → completes setup wizard
 *   2. Host gets room code in the lobby
 *   3. TV viewer goes to APP_URL → picks "Display" → enters room code
 *   4. Additional players join via "Player" → "Join" flow
 *   5. Host selects game and starts from the phone lobby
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

// ── Tests ─────────────────────────────────────────────────────────────────────

test.describe("Registry-14 full game flow", () => {
  let hostCtx: BrowserContext;
  let tvCtx: BrowserContext;
  let p1Ctx: BrowserContext;
  let p2Ctx: BrowserContext;

  let hostPage: Page;
  let tvPage: Page;
  let phone1: Page;
  let phone2: Page;

  test.beforeEach(async ({ browser }) => {
    hostCtx = await browser.newContext();
    tvCtx = await browser.newContext();
    p1Ctx = await browser.newContext();
    p2Ctx = await browser.newContext();

    hostPage = await hostCtx.newPage();
    tvPage = await tvCtx.newPage();
    phone1 = await p1Ctx.newPage();
    phone2 = await p2Ctx.newPage();
  });

  test.afterEach(async () => {
    await hostCtx?.close();
    await tvCtx?.close();
    await p1Ctx?.close();
    await p2Ctx?.close();
  });

  test("T01 — Host creates room and room code is shown", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    expect(code).toMatch(/^[A-Z0-9]{4}$/);
    expect(code).not.toContain("0");
    expect(code).not.toContain("O");
  });

  test("T02 — TV viewer and players can join the room", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);

    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");
    await joinAsPlayer(phone2, code, "Bob");

    // TV lobby should show both players
    const playerList = tvPage.locator('[data-testid="player-list"]');
    await expect(playerList).toContainText("Alice");
    await expect(playerList).toContainText("Bob");

    // Host lobby should also show the players
    await expect(hostPage.locator('[data-testid="phone-lobby"]')).toContainText("Alice");
    await expect(hostPage.locator('[data-testid="phone-lobby"]')).toContainText("Bob");
  });

  test("T03 — Host can select game and start", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);

    await joinAsPlayer(phone1, code, "Alice");

    // Host selects "Don't Get Caught" from the game list
    await hostSelectGame(hostPage, "Don't Get Caught");

    // Start button should become active
    await hostStartGame(hostPage);

    // Phone should transition to instructions
    await expect(phone1.locator('[data-testid="phone-instructions"]')).toBeVisible({
      timeout: 10_000,
    });
  });

  test("T04 — Instructions phase: player confirms and game starts", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);

    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");

    // Host starts game
    await hostSelectGame(hostPage, "Don't Get Caught");
    await hostStartGame(hostPage);

    // TV and phone should show instructions
    await expect(tvPage.locator('[data-testid="instructions-screen"]')).toBeVisible({ timeout: 10_000 });
    await confirmInstructions(hostPage, [phone1]);

    // TV should advance to countdown then in_round
    await expect(tvPage.locator('[data-testid="countdown-screen"]')).toBeVisible({ timeout: 10_000 });
    await expect(tvPage.locator('[data-testid="game-screen"]')).toBeVisible({ timeout: 10_000 });
  });

  test("T05 — In-game: phone sends movement and hide inputs", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsPlayer(phone1, code, "Alice");

    // Select game, set short time limit (10s), start
    await hostSelectGame(hostPage, "Don't Get Caught");

    // Wait for the server to set the default rounds for the selected game
    await expect(hostPage.locator('input[type="number"][min="1"]')).toHaveValue("3", { timeout: 5000 });

    await hostPage.locator('input[type="number"][min="1"]').fill("1");
    await hostPage.locator('input[type="number"][min="1"]').evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
    await hostPage.locator('input[type="number"][min="10"]').fill("10");
    await hostPage.locator('input[type="number"][min="10"]').evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
    await hostStartGame(hostPage);

    await confirmInstructions(hostPage, [phone1]);

    // Wait for game screen on phone
    await expect(phone1.locator('[data-testid="phone-game"]')).toBeVisible({ timeout: 10_000 });

    // Verify detection meter is present
    await expect(phone1.locator('[data-testid="detection-meter"]')).toBeVisible();

    // Timer should show a positive whole number of seconds. Wait for the
    // text to actually be numeric instead of masking a missing/empty read
    // with a fallback (Q5).
    const timerEl = phone1.locator('[data-testid="phone-timer"]');
    await expect(timerEl).toHaveText(/^\d+$/, { timeout: 10_000 });
    const initialTime = parseInt((await timerEl.textContent())!, 10);
    expect(initialTime).toBeGreaterThan(0);
  });

  test("T06 — Game ends and scoreboard appears", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");

    await hostSelectGame(hostPage, "Don't Get Caught");

    // Wait for the server to set the default rounds for the selected game
    await expect(hostPage.locator('input[type="number"][min="1"]')).toHaveValue("3", { timeout: 5000 });

    await hostPage.locator('input[type="number"][min="1"]').fill("1");
    await hostPage.locator('input[type="number"][min="1"]').evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
    await hostPage.locator('input[type="number"][min="10"]').fill("10");
    await hostPage.locator('input[type="number"][min="10"]').evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
    await hostStartGame(hostPage);

    await confirmInstructions(hostPage, [phone1]);

    // Wait for scoreboard (10s round + transition phases; ~23s observed serial, so keep generous headroom)
    try {
      await expect(tvPage.locator('[data-testid="scoreboard-screen"]')).toBeVisible({ timeout: 45_000 });
    } catch (e) {
      console.log("TV PAGE HTML:", await tvPage.content());
      throw e;
    }

    // Scoreboard should show player name
    await expect(tvPage.locator('[data-testid="scoreboard-screen"]')).toContainText("Alice");
  });

  test("T07 — TV timer counts down correctly", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");

    await hostSelectGame(hostPage, "Don't Get Caught");
    await expect(hostPage.locator('input[type="number"][min="1"]')).toHaveValue("3", { timeout: 5000 });
    await hostPage.fill('input[type="number"][min="10"]', "30");
    await hostPage.locator('input[type="number"][min="10"]').evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
    await hostStartGame(hostPage);

    // Confirm instructions (state-based wait, not a best-effort click — Q5)
    await confirmInstructions(hostPage, [phone1]);
    await expect(tvPage.locator('[data-testid="game-screen"]')).toBeVisible({ timeout: 20_000 });

    const timerEl = tvPage.locator('[data-testid="timer"]');
    await expect(timerEl).toHaveText(/^\d+$/, { timeout: 10_000 });
    const t1 = parseInt((await timerEl.textContent())!, 10);

    // Poll until the displayed value drops below the initial reading —
    // no fixed sleep, no "99" fallback masking a missing element (Q5).
    await expect
      .poll(
        async () => {
          const text = await timerEl.textContent();
          const value = parseInt(text ?? "", 10);
          return Number.isNaN(value) ? t1 : value;
        },
        { timeout: 10_000 },
      )
      .toBeLessThan(t1);
  });

  test("T08 — Phase transition: lobby → instructions → countdown → in_round", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");

    // TV lobby should show room code
    await expect(tvPage.locator('[data-testid="room-code"]')).toBeVisible();

    await hostSelectGame(hostPage, "Don't Get Caught");
    await hostStartGame(hostPage);

    // Instructions
    await expect(tvPage.locator('[data-testid="instructions-screen"]')).toBeVisible({ timeout: 10_000 });
    await confirmInstructions(hostPage, [phone1]);

    // Countdown
    await expect(tvPage.locator('[data-testid="countdown-screen"]')).toBeVisible({ timeout: 8_000 });

    // In-round
    await expect(tvPage.locator('[data-testid="game-screen"]')).toBeVisible({ timeout: 8_000 });
  });
});
