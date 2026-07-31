import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./e2e",
  timeout: 60_000,
  expect: { timeout: 10_000 },
  fullyParallel: false, // e2e tests share a live server — run serially
  // No retries: specs must be deterministic on their own (state-based waits,
  // no fixed sleeps). Retries mask intermittency instead of surfacing it (Q5).
  retries: 0,

  // Global setup/teardown: starts the server before tests
  globalSetup: "./e2e/globalSetup.ts",
  globalTeardown: "./e2e/globalTeardown.ts",

  use: {
    baseURL: "http://localhost:5173",
    trace: "on-first-retry",
    video: "retain-on-failure",
  },

  projects: [
    {
      name: "chromium",
      use: { ...devices["Desktop Chrome"] },
    },
  ],
});
