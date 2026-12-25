import { defineConfig, devices } from "@playwright/test";
import baseConfig from "./playwright.config";

/**
 * The e2e suite in a browser against the kind cluster (scripts/kind/kind-test.sh,
 * `make test-kind`): the page, the WebSocket and every request go through the
 * Gateway to the operator-managed pods, instead of the local stack that
 * e2e/globalSetup.ts starts. Nothing is started here; GAMMA_KIND_URL is the
 * cluster's address.
 */
export default defineConfig({
  ...baseConfig,
  globalSetup: undefined,
  globalTeardown: undefined,
  outputDir: "test-results/kind/playwright",
  use: {
    ...baseConfig.use,
    baseURL: process.env.GAMMA_KIND_URL || "http://localhost:8480",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
