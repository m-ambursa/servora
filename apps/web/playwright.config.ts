import { defineConfig, devices } from '@playwright/test';
import { PORTS } from './e2e/support/constants.mjs';

const ports = PORTS;

/**
 * End-to-end: real Next build + real API/worker against a throwaway database, the mock VTU
 * provider and a fake Paystack (e2e/support). Build first: `pnpm --filter @servora/web e2e`.
 */
export default defineConfig({
  testDir: './e2e',
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${ports.web}`,
    trace: 'off',
    locale: 'en-NG',
    timezoneId: 'Africa/Lagos',
  },
  projects: [
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
    { name: 'desktop', use: { ...devices['Desktop Chrome'] }, testMatch: /a11y\.spec\.ts/ },
  ],
  webServer: [
    {
      command: 'node e2e/support/stack.mjs',
      url: `http://127.0.0.1:${ports.api}/api/v1/health/ready`,
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'pipe',
    },
    {
      command: `npx next start --port ${ports.web}`,
      url: `http://localhost:${ports.web}`,
      timeout: 60_000,
      reuseExistingServer: false,
      env: { API_ORIGIN: `http://127.0.0.1:${ports.api}` },
    },
  ],
});
