import { defineConfig } from "@playwright/test";

/**
 * Play-throughs: every game from the lobby to game_over (e2e/playthrough/).
 * Slow (~90 min for all of them in one worker), so they have their own config
 * and CI workflow instead of running with the default e2e suite.
 *
 *   npm run test:playthrough
 *   npm run test:playthrough -- -g "western-standoff$"
 *   npm run test:playthrough -- --workers=2          # if the machine can take it
 *
 * Each test launches its own Chromium (fake mic and camera, SwiftShader
 * WebGL) against the server and client that globalSetup starts.
 */
export default defineConfig({
  testDir: "./e2e/playthrough",
  testMatch: "*.spec.ts",
  // Per-test timeouts come from each driver (see playthrough.spec.ts).
  timeout: 20 * 60_000,
  // Each game runs in its own room, so tests are independent; --shard splits
  // individual games across CI jobs.
  fullyParallel: true,
  // One game at a time by default: each one drives 3–5 pages with software WebGL.
  workers: 1,
  retries: 0,
  globalSetup: "./e2e/globalSetup.ts",
  globalTeardown: "./e2e/globalTeardown.ts",
  outputDir: "test-results/playthrough",
  reporter: process.env.CI ? [["list"], ["html", { open: "never", outputFolder: "playwright-report/playthrough" }]] : [["list"]],
});
