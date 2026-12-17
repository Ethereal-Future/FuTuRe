// @ts-check
const { defineConfig, devices } = require('@playwright/test');

/**
 * Playwright configuration for the E2E suite.
 *
 * The suite runs against a local, containerized `stellar/quickstart`
 * standalone network instance (see docker-compose.e2e.yml). Retries are
 * disabled and parallelism is tuned so runs are deterministic and complete
 * well under the 3 minute CI budget.
 */

const PORT = Number(process.env.E2E_PORT || 3000);
const BASE_URL = process.env.E2E_BASE_URL || `http://127.0.0.1:${PORT}`;

module.exports = defineConfig({
  testDir: './specs',
  testMatch: '**/*.spec.js',

  // Deterministic runs: never retry, fail fast on the first unexpected error.
  retries: 0,
  forbidOnly: !!process.env.CI,
  fullyParallel: false,
  workers: process.env.CI ? 2 : 1,

  // Keep the whole suite comfortably inside the 3 minute CI budget.
  timeout: 30_000,
  expect: {
    timeout: 10_000,
  },

  // Fail the run if tests are accidentally left focused.
  reporter: process.env.CI
    ? [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]]
    : [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],

  outputDir: 'test-results',

  use: {
    baseURL: BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'retain-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 15_000,
    // The standalone quickstart network is local and unencrypted.
    ignoreHTTPSErrors: true,
  },

  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  // Start the app under test (and, when available, the local quickstart
  // network) before running the specs.
  webServer: process.env.E2E_SKIP_WEBSERVER
    ? undefined
    : {
        command: 'npm run start:e2e',
        url: BASE_URL,
        reuseExistingServer: !process.env.CI,
        timeout: 60_000,
        stdout: 'pipe',
        stderr: 'pipe',
      },
});