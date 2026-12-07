import { test, expect } from "@playwright/test";
import { startAsHost, getHostRoomCode, joinAsViewer, joinAsPlayer } from "./helpers";

/**
 * Theme / semantic-token migration (C12) smoke tests.
 *
 * The client migrated all neutral surfaces/text/borders off hardcoded Tailwind
 * gray/slate shades onto semantic `*-app-*` utilities backed by CSS variables.
 * These specs pin the contract: dark is the default, the toggle switches the
 * CSS-variable theme, and the dark-on-dark offender classes stay gone.
 */

const DARK_BASE = "rgb(12, 11, 20)"; // --bg-base dark (#0c0b14, 2026 refresh)
const LIGHT_BASE = "rgb(246, 245, 251)"; // --bg-base light (#f6f5fb)

test.describe("Theme system", () => {
  // theme.ts falls back to prefers-color-scheme; headless Chromium defaults to
  // light, so pin the emulated scheme to dark for the default-theme assertions.
  test.use({ colorScheme: "dark" });

  test("TH01 — dark mode is the default and the toggle switches to light", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("body")).toHaveCSS("background-color", DARK_BASE);

    await page.locator('[aria-label="Switch to light mode"]').click();
    await expect(page.locator("html")).toHaveClass(/light/);
    await expect(page.locator("body")).toHaveCSS("background-color", LIGHT_BASE);
    expect(await page.evaluate(() => localStorage.getItem("gamma-theme"))).toBe("light");

    await page.screenshot({ path: "test-results/theme-landing-light.png" });
    await page.locator('[aria-label="Switch to dark mode"]').click();
    await expect(page.locator("html")).not.toHaveClass(/light/);
    await expect(page.locator("body")).toHaveCSS("background-color", DARK_BASE);
    await page.screenshot({ path: "test-results/theme-landing-dark.png" });
  });

  test("TH02 — migrated screens contain no hardcoded dark neutral surfaces", async ({ page }) => {
    await startAsHost(page);
    await getHostRoomCode(page); // wait for the lobby to render
    const html = await page.content();
    // The dark-on-dark offenders from issues.md — these must stay gone.
    for (const cls of ["bg-gray-950", "bg-gray-900", "bg-gray-800", "bg-slate-950", "bg-slate-900", "bg-slate-800"]) {
      expect(html, `lobby DOM should not contain ${cls}`).not.toContain(cls);
    }
  });

  test("TH03 — TV lobby renders correctly in both themes", async ({ browser, page }) => {
    await startAsHost(page);
    const roomCode = await getHostRoomCode(page);
    const tvPage = await joinAsViewer(await browser.newPage(), roomCode);
    await joinAsPlayer(await browser.newPage(), roomCode, "Alice");

    await expect(tvPage.getByText("Alice")).toBeVisible();
    await expect(tvPage.locator("body")).toHaveCSS("background-color", DARK_BASE);
    await tvPage.screenshot({ path: "test-results/theme-tv-lobby-dark.png" });

    await tvPage.locator('[aria-label="Switch to light mode"]').click();
    await expect(tvPage.locator("body")).toHaveCSS("background-color", LIGHT_BASE);
    // Player names must stay readable (semantic text tokens, not dark-on-dark).
    await expect(tvPage.getByText("Alice")).toBeVisible();
    await tvPage.screenshot({ path: "test-results/theme-tv-lobby-light.png" });
  });
});
