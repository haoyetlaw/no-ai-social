import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests of the main flows, against a running stack in test mode:
 *
 *   docker compose up -d --build --wait     (with DEV_MODE=true and ADMIN_EMAILS=admin@test.com)
 *   cd web && npm run e2e
 *
 * E2E_BASE_URL is the site (default http://localhost:8080). E2E_API_URL is where test accounts
 * are made; it defaults to the API's own port, so setting up doesn't use up nginx's limits.
 */
export default defineConfig({
  testDir: "./e2e",
  outputDir: "./e2e-results",
  timeout: 45_000,
  expect: { timeout: 10_000 },
  fullyParallel: true,
  workers: 2,
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? [["list"], ["github"], ["html", { outputFolder: "e2e-report", open: "never" }]] : "list",
  use: {
    baseURL: process.env.E2E_BASE_URL || "http://localhost:8080",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
    launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
  },
  projects: [
    { name: "desktop", testIgnore: /phone\.spec/, use: { ...devices["Desktop Chrome"], viewport: { width: 1280, height: 860 } } },
    { name: "phone", testMatch: /phone\.spec/, use: { ...devices["Pixel 7"] } },
  ],
});
