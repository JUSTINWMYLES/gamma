import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  // Play-throughs (every game to game_over, ~90 min) have their own config:
  // playwright.playthrough.config.ts / npm run test:playthrough.
  testIgnore: "**/playthrough/**",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false, // e2e tests share a live server — run serially
  // INF-43: fullyParallel:false only serializes tests WITHIN a file; spec
  // files still ran in parallel workers against the one shared server.
  workers: 1,
  // No retries: specs must be deterministic on their own (state-based waits,
  // no fixed sleeps). Retries mask intermittency instead of surfacing it (Q5).
  retries: 0,

  // Global setup/teardown: starts the server before tests
  globalSetup: "./e2e/globalSetup.ts",
  globalTeardown: "./e2e/globalTeardown.ts",

  use: {
    // E2E_CLIENT_PORT: see e2e/globalSetup.ts.
    baseURL: `http://localhost:${process.env.E2E_CLIENT_PORT || "5173"}`,
    // INF-43: with retries: 0 "on-first-retry" never recorded a trace.
    trace: "retain-on-failure",
    video: "retain-on-failure",
  },

  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
