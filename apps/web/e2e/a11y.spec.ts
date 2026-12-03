import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { CUSTOMERS } from './support/constants.mjs';
import { signIn } from './helpers';

const PUBLIC = [
  '/',
  '/login',
  '/register',
  '/forgot-password',
  '/services/cac',
  '/services/nin',
  '/services/affidavit',
  '/terms',
];
const PRIVATE = [
  '/dashboard',
  '/buy',
  '/buy/airtime',
  '/buy/data',
  '/buy/electricity',
  '/buy/cable',
  '/orders',
  '/wallet',
  '/profile',
  '/notifications',
  '/support',
  '/requests',
  '/agent',
  '/business',
  '/requests/new/cac-business-name',
  '/requests/new/cac-limited-company',
  '/requests/new/nin-modification',
  '/requests/new/affidavit',
];
const SCHEMES = ['light', 'dark'] as const;

async function audit(page: Page, path: string) {
  // A fresh load per scheme: emulated media changes apply asynchronously mid-page. Reduced
  // motion makes colours settle instantly, so contrast is measured on final values.
  for (const colorScheme of SCHEMES) {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.goto(path);
    await page.waitForLoadState('networkidle');
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
      .analyze();
    const summary = results.violations.map(
      (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`,
    );
    expect(summary, `${path} (${colorScheme}) accessibility violations`).toEqual([]);
  }
}

test.describe('accessibility (WCAG 2.1 A/AA, light and dark)', () => {
  test('public pages', async ({ page }) => {
    for (const path of PUBLIC) await audit(page, path);
  });

  test('signed-in pages', async ({ page }) => {
    await signIn(page, CUSTOMERS.a11y);
    for (const path of PRIVATE) await audit(page, path);
  });
});
