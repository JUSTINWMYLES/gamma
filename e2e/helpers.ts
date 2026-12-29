/**
 * e2e/helpers.ts
 *
 * Shared flow helpers for the Playwright e2e specs (host setup wizard,
 * room creation, viewer/player joins). Extracted from game-flow.spec.ts
 * so bracket-flow and reconnect specs drive the exact same paths.
 */

import { expect, Page } from "@playwright/test";

export const APP_URL = "/";

/**
 * Complete the host setup wizard (3-step: location → activity → display).
 * Chooses "same room", "none" activity, "with TV" display (fastest path through).
 * Waits for and dismisses the device consent dialog which overlays the wizard on first load.
 */
async function completeSetupWizard(page: Page) {
  const skipBtn = page.locator("button:has-text('Skip for now')");
  if (await skipBtn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await skipBtn.click();
  }
  // Step 1: location
  await page.locator("button:has-text('Together')").waitFor({ state: "visible", timeout: 10000 });
  await page.locator("button:has-text('Together')").click();
  // Step 2: activity
  await page.locator('[data-testid="setup-activity-none"]').waitFor({ state: "visible", timeout: 10000 });
  await page.locator('[data-testid="setup-activity-none"]').click();
  // Step 3: display
  await page.locator("button:has-text('TV, laptop')").waitFor({ state: "visible", timeout: 10000 });
  await page.locator("button:has-text('TV, laptop')").click();
  // Step 4: color-blind filter
  await page.locator('[data-testid="setup-colorblind-off"]').waitFor({ state: "visible", timeout: 10000 });
  await page.locator('[data-testid="setup-colorblind-off"]').click();
}

/**
 * Start a host session: navigate, select Player → Host, complete wizard.
 * Returns the page once the lobby (phone-lobby testid) is visible.
 */
export async function startAsHost(page: Page): Promise<void> {
  // Pre-set localStorage to skip the device consent dialog entirely
  await page.addInitScript(() => {
    localStorage.setItem("gamma-device-consent", "skipped");
  });
  await page.goto(APP_URL);

  await expect(page.locator('[data-testid="role-player-btn"]')).toBeVisible();
  await page.click('[data-testid="role-player-btn"]');
  await expect(page.locator('[data-testid="landing-host-btn"]')).toBeVisible();
  await page.click('[data-testid="landing-host-btn"]');
  await expect(page.locator('[data-testid="host-name-input"]')).toBeVisible();
  await page.fill('[data-testid="host-name-input"]', "HostPlayer");
  await page.click('[data-testid="host-btn"]');
  // Complete the 3-step setup wizard
  await completeSetupWizard(page);
  await expect(page.locator('[data-testid="phone-lobby"]')).toBeVisible({ timeout: 15_000 });
}

/**
 * Read the room code from the host's phone lobby.
 */
export async function getHostRoomCode(hostPage: Page): Promise<string> {
  // Room code is the 4-char mono text in the phone lobby
  const codeEl = hostPage.locator('[data-testid="lobby-room-code"]');
  await expect(codeEl).toBeVisible({ timeout: 10_000 });
  return (await codeEl.textContent())?.trim() ?? "";
}

/**
 * Join as TV viewer: navigate, select Display, enter room code.
 * Returns once the TV lobby with the room-code element is visible.
 */
export async function joinAsViewer(page: Page, roomCode: string): Promise<Page> {
  await page.addInitScript(() => {
    localStorage.setItem("gamma-device-consent", "skipped");
  });
  await page.goto(APP_URL);
  await expect(page.locator('[data-testid="role-viewer-btn"]')).toBeVisible();
  await page.click('[data-testid="role-viewer-btn"]');
  // Enter room code in the viewer join form
  await page.fill('input[placeholder="ROOM CODE"]', roomCode);
  await page.click('button:has-text("Join as Display")');
  await expect(page.locator('[data-testid="room-code"]')).toBeVisible({ timeout: 15_000 });
  return page;
}

/**
 * Join as a regular player: navigate, select Player → Join, fill code + name.
 * Returns the page once phone-lobby is visible and the player marked ready.
 */
export async function joinAsPlayer(page: Page, roomCode: string, name: string): Promise<Page> {
  await page.addInitScript(() => {
    localStorage.setItem("gamma-device-consent", "skipped");
  });
  await page.goto(APP_URL);
  await page.click('[data-testid="role-player-btn"]');
  await expect(page.locator('[data-testid="landing-join-btn"]')).toBeVisible();
  await page.click('[data-testid="landing-join-btn"]');
  await expect(page.locator('[data-testid="join-screen"]')).toBeVisible();
  await page.fill('[data-testid="room-code-input"]', roomCode);
  await page.fill('[data-testid="name-input"]', name);
  await page.click('[data-testid="join-btn"]');
  await expect(page.locator('[data-testid="phone-lobby"]')).toBeVisible({ timeout: 10_000 });
  await page.click('[data-testid="ready-btn"]');
  return page;
}

/**
 * Host picks a game card by its display label (e.g. "Don't Get Caught").
 */
export async function hostSelectGame(hostPage: Page, gameLabel: string, gameMode?: string): Promise<void> {
  await hostPage.locator(".card-name", { hasText: gameLabel }).click();
  const modeDialog = hostPage.getByTestId("mode-picker-dialog");
  if (await modeDialog.isVisible({ timeout: 500 }).catch(() => false)) {
    const modeBtn = gameMode
      ? hostPage.getByTestId(`mode-option-${gameMode}`)
      : modeDialog.locator('[data-testid^="mode-option-"]').first();
    await modeBtn.click();
  }
}

/**
 * Host starts the selected game; asserts the start button is enabled first.
 */
/**
 * Wait for the selected game's default round count, then step the lobby's
 * Rounds stepper to the requested value (other game settings are fixed).
 */
export async function hostConfigureGame(
  hostPage: Page,
  opts: { expectDefaultRounds?: number; rounds?: number; timeSecs?: number },
): Promise<void> {
  const roundsValue = hostPage.getByTestId("config-rounds");
  if (opts.expectDefaultRounds !== undefined) {
    await expect(roundsValue).toHaveText(String(opts.expectDefaultRounds), { timeout: 5000 });
  }
  if (opts.rounds !== undefined) {
    await stepTo(hostPage, roundsValue, opts.rounds, "Fewer rounds", "More rounds", 1);
  }
  if (opts.timeSecs !== undefined) {
    const timeEl = hostPage.getByTestId("config-time");
    if (await timeEl.isVisible({ timeout: 300 }).catch(() => false)) {
      await stepTo(hostPage, timeEl, opts.timeSecs, "Less time", "More time", 10);
    }
  }
}

async function stepTo(
  page: Page,
  value: ReturnType<Page["getByTestId"]>,
  target: number,
  lessLabel: string,
  moreLabel: string,
  step: number,
): Promise<void> {
  for (let i = 0; i < 40; i++) {
    const current = parseInt((await value.textContent()) ?? "", 10);
    if (current === target) return;
    const next = current > target ? Math.max(target, current - step) : Math.min(target, current + step);
    await page.getByRole("button", { name: current > target ? lessLabel : moreLabel }).click();
    await expect(value).toHaveText(new RegExp(`^${next}s?$`), { timeout: 5000 });
  }
  throw new Error(`stepper never reached ${target}`);
}

export async function hostStartGame(hostPage: Page): Promise<void> {
  await expect(hostPage.locator('[data-testid="start-btn"]')).not.toBeDisabled();
  await hostPage.click('[data-testid="start-btn"]');
}

/**
 * Everyone (host + given player phones) confirms the instructions phase.
 */
export async function confirmInstructions(hostPage: Page, playerPages: Page[]): Promise<void> {
  for (const phone of playerPages) {
    await expect(phone.locator('[data-testid="phone-instructions"]')).toBeVisible({ timeout: 10_000 });
  }
  await expect(hostPage.locator('[data-testid="phone-instructions"]')).toBeVisible({ timeout: 10_000 });
  for (const phone of playerPages) {
    await phone.click('[data-testid="got-it-btn"]');
  }
  await hostPage.click('[data-testid="got-it-btn"]');
}
