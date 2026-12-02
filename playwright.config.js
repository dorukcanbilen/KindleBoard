import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/browser',
  fullyParallel: false,
  workers: 1,
  timeout: 35000,
  expect: { timeout: 12000 },
  use: {
    baseURL: 'http://127.0.0.1:4187',
    channel: 'chrome',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'npm run build && node tests/browser-server.js',
    url: 'http://127.0.0.1:4187/api/state',
    reuseExistingServer: false,
  },
});
