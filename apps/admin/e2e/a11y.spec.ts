import AxeBuilder from '@axe-core/playwright';
import type { Page } from '@playwright/test';
import { STAFF } from '../../web/e2e/support/constants.mjs';
import { expect, staffSignIn, test } from './helpers';

const PAGES = [
  '/',
  '/approvals',
  '/orders',
  '/payments',
  '/refunds',
  '/service-requests',
  '/support',
  '/customers',
  '/agents',
  '/businesses',
  '/partners',
  '/staff',
  '/commissions',
  '/commissions?tab=rules',
  '/wallets',
  '/ledger',
  '/reconciliation',
  '/reports',
  '/reports?tab=providers',
  '/reports?tab=agents',
  '/catalogue',
  '/providers',
  '/settings',
  '/jobs',
  '/audit',
];

async function audit(page: Page, path: string) {
  for (const colorScheme of ['light', 'dark'] as const) {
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
  test('sign-in page', async ({ page }) => {
    await audit(page, '/login');
  });

  test('console pages', async ({ page }) => {
    test.setTimeout(240_000);
    await staffSignIn(page, STAFF.auditor);
    for (const path of PAGES) await audit(page, path);
  });
});
