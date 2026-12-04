import { STAFF } from '../../web/e2e/support/constants.mjs';
import { expect, staffSignIn, test } from './helpers';

test('a service manager sees only the pages their role allows', async ({ page }) => {
  await staffSignIn(page, STAFF.manager, '/service-requests');
  await expect(page.getByRole('heading', { name: 'Business services' })).toBeVisible();
  await page.getByRole('button', { name: 'Menu' }).click();
  const nav = page.locator('#mobile-nav');
  await expect(nav.getByRole('link', { name: 'Business services' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Partners' })).toBeVisible();
  await expect(nav.getByRole('link', { name: 'Ledger' })).toHaveCount(0);
  await expect(nav.getByRole('link', { name: 'Settings' })).toHaveCount(0);

  // Going straight to a page the role cannot read shows the API's refusal, not data.
  await page.goto('/ledger');
  await expect(page.getByRole('alert').first()).toBeVisible();
});
