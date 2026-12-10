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
 *     gets S (host) vs A (Alice) — a 1–1 split, which is "no agreement" (a
 *     tier needs 2+ votes, so nobody scores); "Pineapple" gets D from both.
 *   - A TV is connected, so phones follow the TV's reveal clock and show the
 *     full results list once the TV has revealed every item.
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
  hostConfigureGame,
} from "./helpers";

// ── Local helpers ─────────────────────────────────────────────────────────────

/**
 * Rank one item: the phone shows one item at a time, so wait for its card,
 * then tap the tier button (S/A/B/C/D).
 */
async function rankItem(page: Page, item: string, tier: string): Promise<void> {
  await expect(page.locator(`[data-testid="tr-current-item"][data-item="${item}"]`)).toBeVisible({ timeout: 10_000 });
  // The phone swallows a second tier tap within 220 ms (an accidental double
  // tap would rank the next card), so tap like a person: after it lands.
  await page.waitForTimeout(300);
  await page.locator(`[data-testid="tr-current-item"][data-item="${item}"] [data-testid="tr-tier-${tier}"]`).click();
}

/**
 * Submit an entry during the entry phase and wait for acceptance.
 * The last submitter's ack races the server ending the phase (it ends early
 * once everyone has entered), so accept either the ack confirmation or the
 * ranking phase itself — a rejected entry would show neither within the
 * timeout (the server would wait out the full 30s entry window).
 */
async function submitEntry(page: Page, entry: string): Promise<void> {
  await page.fill('[data-testid="tr-entry-input"]', entry);
  await page.click('[data-testid="tr-entry-submit"]');
  await expect(
    page.locator('[data-testid="tr-entry-accepted"]').or(page.locator('[data-testid="tr-rank-header"]')),
  ).toBeVisible({ timeout: 10_000 });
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
  await page.click('[data-testid="tr-rankings-submit"]');
  await expect(
    page
      .locator('[data-testid="tr-rankings-submitted"]')
      .or(page.locator('[data-testid="tr-follow"]'))
      .or(page.locator('[data-testid="tr-results-summary"]')),
  ).toBeVisible({ timeout: 10_000 });
}

// ── Tests ─────────────────────────────────────────────────────────────────────

test.describe("S-Tier Ranking voting flow", () => {
  // One full round includes a ~15s results display plus phase transitions —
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
    await hostConfigureGame(hostPage, { expectDefaultRounds: 3, rounds: 1 });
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
          (await hostPage.locator('[data-testid="tr-chooser"]').isVisible()) ||
          (await phone1.locator('[data-testid="tr-chooser"]').isVisible()),
        { timeout: 20_000 },
      )
      .toBe(true);
    const chooserPage = (await hostPage.locator('[data-testid="tr-chooser"]').isVisible())
      ? hostPage
      : phone1;

    await chooserPage.fill('[data-testid="tr-category-input"]', "Pizza Toppings");
    await chooserPage.click('[data-testid="tr-category-go"]');

    // ── Entry submission ─────────────────────────────────────────────────
    for (const phone of [hostPage, phone1]) {
      await expect(phone.locator('[data-testid="tr-entry"]')).toBeVisible({ timeout: 10_000 });
    }
    // Entry order determines the ranking item order: Anchovies, Pineapple.
    await submitEntry(hostPage, "Anchovies");
    await submitEntry(phone1, "Pineapple");

    // ── Tier ranking (the vote) ──────────────────────────────────────────
    for (const phone of [hostPage, phone1]) {
      await expect(phone.locator('[data-testid="tr-rank-header"]')).toBeVisible({ timeout: 10_000 });
    }
    // Scripted split vote on Anchovies (S vs A) and a unanimous D on
    // Pineapple. A tier needs 2+ votes to be the room's pick, so on a 1–1
    // split there is no agreement and neither side scores.
    await submitRankings(hostPage, [
      { item: "Anchovies", tier: "S" },
      { item: "Pineapple", tier: "D" },
    ]);
    await submitRankings(phone1, [
      { item: "Anchovies", tier: "A" },
      { item: "Pineapple", tier: "D" },
    ]);

    // ── Results on TV ────────────────────────────────────────────────────
    // The reveal runs on a clock, which Chromium throttles on hidden pages —
    // bring the TV to the front first.
    await tvPage.bringToFront();
    await expect(tvPage.locator('[data-testid="tr-tv-results"]')).toBeVisible({ timeout: 15_000 });
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toContainText(
      /Consensus tier board|The final tier list|Round scores/,
      { timeout: 15_000 },
    );

    // ── Results on phones ────────────────────────────────────────────────
    // With a TV connected the phones follow the reveal, then show the list.
    // Anchovies: S vs A → no agreement, both miss. Pineapple: both D → match.
    const hostAnchovies = hostPage.locator('[data-testid="tr-result-row"][data-item="Anchovies"]');
    await expect(hostAnchovies).toHaveAttribute("data-status", "miss", { timeout: 20_000 });
    await expect(hostAnchovies).toContainText("No agreement");
    await expect(hostAnchovies).toContainText("you: S");

    const aliceAnchovies = phone1.locator('[data-testid="tr-result-row"][data-item="Anchovies"]');
    await expect(aliceAnchovies).toHaveAttribute("data-status", "miss", { timeout: 20_000 });

    const alicePineapple = phone1.locator('[data-testid="tr-result-row"][data-item="Pineapple"]');
    await expect(alicePineapple).toHaveAttribute("data-status", "match");
    await expect(alicePineapple).toContainText("+1");
    await expect(phone1.locator('[data-testid="tr-my-score"]')).toContainText("+1");

    // Once every item has landed (and the final board has held a beat) the
    // TV shows the round-score podium.
    await tvPage.bringToFront();
    await expect(tvPage.locator('[data-testid="tr-tv-summary"]')).toBeVisible({ timeout: 25_000 });
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toContainText("Round scores");
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toContainText("Alice");
    await expect(tvPage.locator('[data-testid="tier-ranking-tv"]')).toContainText("HostPlayer");

    // ── Game end ─────────────────────────────────────────────────────────
    await expect(tvPage.locator('[data-testid="scoreboard-screen"]')).toBeVisible({ timeout: 30_000 });
    await expect(tvPage.locator('[data-testid="scoreboard-screen"]')).toContainText("Alice");
  });
});
