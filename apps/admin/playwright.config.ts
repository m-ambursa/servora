import { defineConfig, devices } from '@playwright/test';
import { ADMIN_PORTS as ports } from '../web/e2e/support/constants.mjs';

/**
 * Admin console end-to-end: real Next build + real API/worker on their own ports and database
 * (the web suite's stack with E2E_STACK=admin). Build first: `pnpm --filter @servora/admin e2e`.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${ports.web}`,
    trace: 'off',
    locale: 'en-NG',
    timezoneId: 'Africa/Lagos',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] }, testIgnore: /mobile\.spec\.ts/ },
    { name: 'mobile', use: { ...devices['Pixel 7'] }, testMatch: /mobile\.spec\.ts/ },
  ],
  webServer: [
    {
      command: 'node ../web/e2e/support/stack.mjs',
      url: `http://127.0.0.1:${ports.api}/api/v1/health/ready`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'pipe',
      env: { E2E_STACK: 'admin' },
    },
    {
      command: `npx next start --port ${ports.web}`,
      url: `http://localhost:${ports.web}/login`,
      timeout: 60_000,
      reuseExistingServer: false,
      env: { API_ORIGIN: `http://127.0.0.1:${ports.api}` },
    },
  ],
});
