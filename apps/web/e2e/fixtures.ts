import { test as base } from '@playwright/test';

let n = 0;

/**
 * Each test browses from its own client address (X-Forwarded-For; the API trusts one proxy hop:
 * Next in front of it). Like real users, tests then have separate per-IP rate limits.
 */
export const test = base.extend<{ clientIp: string }>({
  clientIp: [
    async ({ page }, use, info) => {
      n += 1;
      const ip = `10.${info.workerIndex % 250}.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`;
      await page.setExtraHTTPHeaders({ 'X-Forwarded-For': ip });
      await use(ip);
    },
    { auto: true },
  ],
});

export { expect } from '@playwright/test';
