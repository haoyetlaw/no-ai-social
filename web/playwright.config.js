import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests of the main flows, against a running stack in test mode:
 *
 *   docker compose up -d --build --wait     (with DEV_MODE=true and ADMIN_EMAILS=admin@test.com)
 *   cd web && npm run e2e            (Chrome; add the other engines with
 *   npx playwright test --project=firefox --project=safari --project=iphone)
 *
 * E2E_BASE_URL is the site (default http://localhost:8080). E2E_API_URL is where test accounts
 * are made; it defaults to the API's own port, so setting up doesn't use up nginx's limits.
 */
const viewport = { width: 1280, height: 860 };
// Only Chrome can pretend to have a camera and a microphone, and asks before using the clipboard.
const chrome = {
  permissions: ["microphone", "camera", "clipboard-read", "clipboard-write"],
  launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] },
};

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
    // Safari's engine lets requests past page.route() once a page has a service worker.
    // The tests about public/sw.js (iphone.spec.js) turn it on again.
    serviceWorkers: "block",
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    { name: "desktop", testIgnore: /phone\.spec/, use: { ...devices["Desktop Chrome"], ...chrome, viewport } },
    // The whole Chrome: the smaller one that tests get by default refuses every notification.
    { name: "phone", testMatch: /phone\.spec/, use: { ...devices["Pixel 7"], ...chrome, channel: "chromium" } },
    { name: "firefox", testIgnore: /phone\.spec/, use: { ...devices["Desktop Firefox"], viewport } },
    { name: "safari", testIgnore: /phone\.spec/, use: { ...devices["Desktop Safari"], viewport } },
    { name: "iphone", testMatch: /phone\.spec/, use: { ...devices["iPhone 15"] } },
  ],
});
