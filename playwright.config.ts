import { defineConfig } from '@playwright/test';

const chrome = process.env.CHROME_PATH || undefined;

export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 90_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:8787',
    trace: 'retain-on-failure',
    launchOptions: {
      executablePath: chrome,
      args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']
    }
  },
  webServer: [
    { command: 'node tests/e2e/mock-hyperbeam.mjs', port: 9100, reuseExistingServer: !process.env.CI },
    { command: 'node tests/e2e/static.mjs', port: 8081, reuseExistingServer: !process.env.CI },
    {
      command:
        'npm run build -w apps/web && cd apps/server && npx wrangler dev --port 8787 --ip 127.0.0.1 --persist-to ../../.wrangler-e2e ' +
        '--var CINEMA_PASS:love --var HB_API_KEY:test --var HB_API_BASE:http://127.0.0.1:9100',
      url: 'http://localhost:8787/api/health',
      timeout: 120_000,
      reuseExistingServer: !process.env.CI
    }
  ]
});
