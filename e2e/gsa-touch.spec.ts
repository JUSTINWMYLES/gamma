/**
 * e2e/gsa-touch.spec.ts
 *
 * Verifies the Google-Search-App (GSA) tap fix end-to-end in a real browser.
 *
 * Every other e2e spec drives the UI with `page.click()` (a mouse click), which
 * hits the `use:tap` action's *click fallback*. That is NOT the path the GSA
 * fix depends on: GSA/iOS 18.2+ WKWebView stops synthesizing `click` from a
 * touch, so the fix drives the critical buttons from `touchend` instead. This
 * spec runs the app under a GSA user-agent (so `isGoogleInAppBrowser()` is true
 * → the iOS tap shim installs and the GSA lobby layout applies) on a touch
 * device context, and uses `page.tap()` — which dispatches real `touchstart` /
 * `touchend` — to drive the host setup wizard and the leave button.
 *
 * Chromium's touch model is standards-compliant (touchend fires), so this tests
 * the integration (touchend → `use:tap` handler → optimistic state → Svelte
 * re-render → lobby; leave button → dialog → role select) under GSA detection,
 * not GSA's specific click-synthesis regression (that's covered by the unit
 * tests in tapAction.test.ts). If the wizard advances and the leave dialog
 * opens on touch taps with the shim installed, the fix's wiring is correct.
 */
import { test, expect, Page, BrowserContext, Browser } from "@playwright/test";

// iPhone + GSA token. The `GSA/<version>` token makes isGoogleInAppBrowser()
// true; "iPhone" makes isIOS() true so installIOSTapShim() runs.
const GSA_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_2 like Mac OS X) AppleWebKit/605.1.15 " +
  "(KHTML, like Gecko) GSA/223.0.463913120 Mobile/15E148 Safari/604.1";

async function gsaContext(browser: Browser): Promise<BrowserContext> {
  return browser.newContext({
    userAgent: GSA_UA,
    hasTouch: true,
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    isMobile: true,
  });
}

// Navigate to the host setup wizard. Navigation uses page.click() (mouse) for
// reliability — the role/host screens are not the thing under test. The wizard
// itself is then driven with page.tap() (touch) to exercise the use:tap path.
async function gotoHostWizard(page: Page): Promise<void> {
  await page.addInitScript(() => {
    localStorage.setItem("gamma-device-consent", "skipped");
  });
  await page.goto("/");
  await page.click('[data-testid="role-player-btn"]');
  await page.click('[data-testid="landing-host-btn"]');
  await page.fill('[data-testid="host-name-input"]', "HostPlayer");
  await page.click('[data-testid="host-btn"]');
  await page.locator("button:has-text('Together')").waitFor({ state: "visible", timeout: 10_000 });
}

// Drive the 3-step setup wizard with touch taps and land in the lobby.
async function completeWizardViaTap(page: Page): Promise<void> {
  // Step 1 → 2: tap "Together". Wizard must advance to "How active?" — proves
  // touchend fires the use:tap handler AND the optimistic local state
  // re-renders, with no dependence on a server patch round-trip.
  await page.locator("button:has-text('Together')").tap();
  await expect(page.locator("text=How active?")).toBeVisible({ timeout: 10_000 });

  // Step 2 → 3: tap "None" activity.
  await page.locator('[data-testid="setup-activity-none"]').tap();
  await expect(page.locator("text=Using a shared screen?")).toBeVisible({ timeout: 10_000 });

  // Step 3 → done: tap "Phone only" (no shared display).
  await page.locator("button:has-text('Phone only')").tap();
  await expect(page.locator('[data-testid="phone-lobby"]')).toBeVisible({ timeout: 15_000 });
}

test.describe("GSA touch path (Google app iPhone)", () => {
  let ctx: BrowserContext;
  let page: Page;

  test.beforeEach(async ({ browser }) => {
    ctx = await gsaContext(browser);
    page = await ctx.newPage();
  });

  test.afterEach(async () => {
    await ctx?.close();
  });

  test("T1 — host setup wizard advances via touch taps on GSA", async () => {
    await gotoHostWizard(page);
    await completeWizardViaTap(page);
    // Lobby reached: the "Pick a game" heading confirms setup is done. (Use the
    // heading role — "Pick a game" also appears on the disabled start button.)
    await expect(page.getByRole("heading", { name: "Pick a game" })).toBeVisible({ timeout: 10_000 });
  });

  test("T2 — leave button opens dialog + Leave returns to role select via touch taps", async () => {
    await gotoHostWizard(page);
    await completeWizardViaTap(page);
    await expect(page.locator('[data-testid="phone-lobby"]')).toBeVisible({ timeout: 15_000 });

    // Tap the fixed top-left leave button (use:tap; under GSA this is the
    // button the shim's elementsFromPoint/rect-guard + __gammaTapHandler path
    // is built for). The confirm dialog must appear.
    await page.locator('button[aria-label="Leave room"]').tap();
    await expect(page.locator("text=Leave room?")).toBeVisible({ timeout: 10_000 });

    // Tap "Leave" in the dialog (use:tap) → resetToRoleSelect() → role screen.
    // The icon leave button holds only an SVG (no text), so has-text('Leave')
    // uniquely resolves to the dialog's Leave button.
    await page.locator("button:has-text('Leave')").tap();
    await expect(page.locator('[data-testid="role-player-btn"]')).toBeVisible({ timeout: 10_000 });
  });
});