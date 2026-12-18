import { defineConfig } from '@playwright/test';

// V9: one real server (global-setup.mjs), one worker, serial scenario.
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  globalSetup: './global-setup.mjs',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['./step-reporter.mjs']],
  use: {
    browserName: 'chromium',
    // The real Let's Encrypt certificate must validate: never ignore HTTPS errors.
    ignoreHTTPSErrors: false,
    trace: 'off',
  },
});
