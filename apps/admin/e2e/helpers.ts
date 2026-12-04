import { type Page, expect, test as base } from '@playwright/test';
import { totp } from '../../web/e2e/helpers';
import type { E2eStaff } from '../../web/e2e/support/constants.mjs';

let n = 0;

/** Each test browses from its own client address so per-IP rate limits stay separate. */
export const test = base.extend<{ clientIp: string }>({
  clientIp: [
    async ({ page }, use) => {
      n += 1;
      const ip = `10.200.${Math.floor(n / 250) % 250}.${(n % 250) + 1}`;
      await page.setExtraHTTPHeaders({ 'X-Forwarded-For': ip });
      await use(ip);
    },
    { auto: true },
  ],
});
export { expect };

/**
 * A code that has not been used yet. The API refuses a replayed code, so each use takes the
 * next 30-second window: sign-in uses the current one, step-ups the following ones.
 */
export function code(s: E2eStaff, windowsAhead = 0): string {
  return totp(s.totpSecret, Date.now() + windowsAhead * 30_000);
}

export async function staffSignIn(page: Page, s: E2eStaff, next = '/') {
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel('Email').fill(s.email);
  await page.getByLabel('Password').fill(s.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByLabel('Code').fill(code(s));
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForURL((u) => u.pathname === next);
}

/** Answers the step-up prompt that a sensitive action opens. */
export async function confirmStepUp(page: Page, s: E2eStaff, windowsAhead = 1) {
  const dialog = page.getByRole('dialog', { name: "Confirm it's you" });
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Authentication code').fill(code(s, windowsAhead));
  await dialog.getByRole('button', { name: 'Confirm' }).click();
}
