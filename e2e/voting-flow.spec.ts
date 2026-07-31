/**
 * e2e/voting-flow.spec.ts
 *
 * End-to-end test for the voting flow (Q4) using S-Tier Ranking
 * (registry-11), the category-based tier-list voting game:
 *
 *   host + 1 player + TV → lobby → instructions → category pick → entry
 *   submission → tier ranking (the vote) → aggregated results → scoreboard.
 *
 * Determinism notes:
 *   - The category chooser is picked by seeded RNG (roomCode + round), which
 *     the spec cannot predict — so it detects which phone is the chooser from
 *     the DOM instead of guessing.
 *   - Votes are scripted so the aggregation outcome is fixed: "Anchovies"
 *     gets S (host) vs A (Alice) — a 1–1 tie the server breaks in favour of
 *     the higher tier (S); "Pineapple" gets D from both — a clean majority.
 *   - No fixed sleeps: every step waits on visible state, and phases end
 *     early server-side once all players submit.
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

// ── Local helpers ─────────────────────────────────────────────────────────────

/** Click a tier button (S/A/B/C/D) on the card for a given item. */
async function rankItem(page: Page, item: string, tier: string): Promise<void> {
  const card = page.locator('[data-testid="tier-ranking"] div.bg-gray-800.rounded-xl.p-3', {
    hasText: item,
  });
  await card.getByRole("button", { name: tier, exact: true }).click();
}

/**
 * Submit an entry during the entry phase and wait for acceptance.
 * The last submitter's ack races the server ending the phase (it ends early
 * once everyone has entered), so accept either the ack confirmation or the
 * ranking phase itself — a rejected entry would show neither within the
 * timeout (the server would wait out the full 30s entry window).
 */
async function submitEntry(page: Page, entry: string): Promise<void> {
  await page.fill('input[placeholder="Your entry for this category..."]', entry);
  await page.click('button:has-text("Submit Entry")');
  await expect(page.getByText("✓ Entry submitted!").or(page.getByText("Rank Everything!"))).toBeVisible({
    timeout: 10_000,
  });
}

/**
 * Rank the given items, submit, and wait for acceptance. Same early-end race
 * as submitEntry: the last submitter may jump straight to the results phase,
 * so accept either the ack or the results screen.
 */
async function submitRankings(page: Page, votes: { item: string; tier: string }[]): Promise<void> {
  for (const { item, tier } of votes) {
    await rankItem(page, item, tier);
  }
  await page.click('button:has-text("Submit Rankings!")');
  await expect(
    page.getByText("✓ Rankings submitted!").or(page.getByText("Results", { exact: true })),
  ).toBeVisible({
    timeout: 10_000,
  });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test.describe("S-Tier Ranking voting flow", () => {
  // One full round includes a 15s results display plus phase transitions —
  // worst case well under this, but leave headroom like the bracket spec.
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

  test("V01 — lobby → category → entries → tier vote → results → scoreboard", async () => {
    await startAsHost(hostPage);
    const code = await getHostRoomCode(hostPage);
    await joinAsViewer(tvPage, code);
    await joinAsPlayer(phone1, code, "Alice");

    // Host selects S-Tier Ranking and cuts the match to a single round.
    await hostSelectGame(hostPage, "S-Tier Ranking");
    await expect(hostPage.locator('input[type="number"][min="1"]')).toHaveValue("3", { timeout: 5000 });
    await hostPage.locator('input[type="number"][min="1"]').fill("1");
    await hostPage
      .locator('input[type="number"][min="1"]')
      .evaluate((el) => el.dispatchEvent(new Event("change", { bubbles: true })));
    await hostStartGame(hostPage);

    // Instructions phase, then everyone confirms.
    await expect(tvPage.locator('[data-testid="instructions-screen"]')).toBeVisible({ timeout: 10_000 });
    await confirmInstructions(hostPage, [phone1]);

    // Both phones land in the Tier Ranking UI; the TV shows its board.
    await expect(phone1.locator('[data-testid="tier-ranking"]')).toBeVisible({ timeout: 15_000 });
    await expect(hostPage.locator('[data-testid="tier-ranking"]')).toBeVisible({ timeout: 15_000 });
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toBeVisible({ timeout: 15_000 });

    // ── Category pick ────────────────────────────────────────────────────
    // The chooser is seeded by roomCode, so detect it from the DOM: exactly
    // one phone shows the chooser UI (locators from different pages can't be
    // combined with .or(), so poll both).
    await expect
      .poll(
        async () =>
          (await hostPage.getByText("You're the Chooser!").isVisible()) ||
          (await phone1.getByText("You're the Chooser!").isVisible()),
        { timeout: 20_000 },
      )
      .toBe(true);
    const chooserPage = (await hostPage.getByText("You're the Chooser!").isVisible())
      ? hostPage
      : phone1;

    await chooserPage.fill('input[placeholder="Type your own category..."]', "Pizza Toppings");
    await chooserPage.click('button:has-text("Go")');

    // ── Entry submission ─────────────────────────────────────────────────
    for (const phone of [hostPage, phone1]) {
      await expect(phone.getByText("Submit Your Entry")).toBeVisible({ timeout: 10_000 });
    }
    // Entry order determines the ranking item order: Anchovies, Pineapple.
    await submitEntry(hostPage, "Anchovies");
    await submitEntry(phone1, "Pineapple");

    // ── Tier ranking (the vote) ──────────────────────────────────────────
    for (const phone of [hostPage, phone1]) {
      await expect(phone.getByText("Rank Everything!")).toBeVisible({ timeout: 10_000 });
    }
    // Scripted split vote on Anchovies (S vs A → tie broken to S) and a
    // majority D on Pineapple — the aggregate outcome is fixed.
    await submitRankings(hostPage, [
      { item: "Anchovies", tier: "S" },
      { item: "Pineapple", tier: "D" },
    ]);
    await submitRankings(phone1, [
      { item: "Anchovies", tier: "A" },
      { item: "Pineapple", tier: "D" },
    ]);

    // ── Results on phones ────────────────────────────────────────────────
    // Host predicted the consensus on both items; Alice missed Anchovies.
    const hostAnchovies = hostPage.locator(
      '[data-testid="tier-ranking"] div.bg-gray-800.rounded-xl.p-3',
      { hasText: "Anchovies" },
    );
    await expect(hostAnchovies).toContainText("S:1", { timeout: 15_000 });
    await expect(hostAnchovies).toContainText("A:1");
    await expect(hostAnchovies).toContainText("(you: S ✓");

    const aliceAnchovies = phone1.locator(
      '[data-testid="tier-ranking"] div.bg-gray-800.rounded-xl.p-3',
      { hasText: "Anchovies" },
    );
    await expect(aliceAnchovies).toContainText("(you: A ✕", { timeout: 15_000 });

    const alicePineapple = phone1.locator(
      '[data-testid="tier-ranking"] div.bg-gray-800.rounded-xl.p-3',
      { hasText: "Pineapple" },
    );
    await expect(alicePineapple).toContainText("D:2");
    await expect(alicePineapple).toContainText("(you: D ✓");

    // ── Results on TV ────────────────────────────────────────────────────
    // The reveal animation runs on a client-side interval, which Chromium
    // throttles on hidden pages — bring the TV to the front first.
    await tvPage.bringToFront();
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toContainText(
      "Consensus Tier Board",
      { timeout: 15_000 },
    );
    // The reveal cadence is 5s per item; once both are revealed the TV shows
    // the per-player round scores.
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toContainText("Round Scores", {
      timeout: 20_000,
    });
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toContainText("Alice");
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toContainText("HostPlayer");

    // ── Game end ─────────────────────────────────────────────────────────
    await expect(tvPage.locator('[data-testid="scoreboard-screen"]')).toBeVisible({ timeout: 30_000 });
    await expect(tvPage.locator('[data-testid="scoreboard-screen"]')).toContainText("Alice");
  });
});
