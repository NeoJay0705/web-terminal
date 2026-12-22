import { defineConfig } from '@playwright/test';

// Repeatable browser tests against real Pi and agy (not matched by default playwright.config.mjs).
export default defineConfig({
  testDir: '.',
  testMatch: ['isolation.spec.mjs', 'real-tui.check.mjs'],
  globalSetup: './global-setup.mjs',
  workers: 1,
  fullyParallel: false,
  retries: 0,
  timeout: 240_000,
  expect: { timeout: 20_000 },
  reporter: [['list']],
  use: {
    browserName: 'chromium',
    channel: 'chromium',
    // The real Let's Encrypt certificate must validate: never ignore HTTPS errors.
    ignoreHTTPSErrors: false,
    trace: 'off',
  },
});
