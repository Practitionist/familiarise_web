/** Browser journeys. `scripts/dev/e2e-local.sh` runs them; docs/testing/playwright.md explains them. */
import { defineConfig, devices } from "@playwright/test";

import {
  APP_PORT,
  APP_URL,
  IDP_PORT,
  isGstRegistered,
  localAppEnv,
  RAZORPAY_PORT,
  REDIS_REST_PORT,
} from "./tests/e2e/support/local-env";

// Refuses a database or Redis on another machine before anything starts.
const env = localAppEnv();
// One run serves the app in one GST regime, and only the registered one bills organisations.
const suite = isGstRegistered() ? "organisations" : "local";

export default defineConfig({
  testDir: "./tests/e2e",
  // One database and one seeded learner: the journeys run one at a time.
  workers: 1,
  forbidOnly: !!process.env.CI,
  // No retries: a flaky journey is a fault to fix, not to run again.
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 20_000 },
  // A folder for each suite, so the second run keeps what the first one left.
  outputDir: `test-results/${suite}`,
  reporter: [
    ["list"],
    ["html", { open: "never", outputFolder: `playwright-report/${suite}` }],
  ],
  globalSetup: "./tests/e2e/support/global-setup.ts",
  use: {
    baseURL: APP_URL,
    locale: "en-IN",
    timezoneId: "Asia/Kolkata",
    actionTimeout: 20_000,
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: suite,
      testDir: `./tests/e2e/${suite}`,
      use: { ...devices["Desktop Chrome"] },
    },
  ],
  webServer: [
    {
      command: "node_modules/.bin/tsx tests/e2e/support/redis-rest.ts",
      port: REDIS_REST_PORT,
      env,
      reuseExistingServer: false,
    },
    {
      command: "node_modules/.bin/tsx tests/e2e/support/razorpay.ts",
      port: RAZORPAY_PORT,
      env,
      reuseExistingServer: false,
    },
    {
      command: "node_modules/.bin/tsx tests/e2e/support/identity-provider.ts",
      port: IDP_PORT,
      env,
      reuseExistingServer: false,
    },
    {
      command: `node_modules/.bin/next start -H localhost -p ${APP_PORT}`,
      url: `${APP_URL}/api/health/live`,
      env: {
        ...env,
        NODE_OPTIONS: ["razorpay", "identity-provider"]
          .map((name) => `--import ./tests/e2e/support/${name}-to-stand-in.mjs`)
          .join(" "),
      },
      reuseExistingServer: false,
      stdout: "pipe",
      timeout: 120_000,
    },
  ],
});
