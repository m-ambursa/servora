import { CUSTOMERS, STAFF } from '../../web/e2e/support/constants.mjs';
import { confirmStepUp, expect, staffSignIn, test } from './helpers';

test('customers cannot use the back office', async ({ page }) => {
  await page.goto('/login');
  await page.getByLabel('Email').fill(CUSTOMERS.card.phone.replace('+234', '0'));
  await page.getByLabel('Password').fill(CUSTOMERS.card.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByText('This site is for Servora staff only.')).toBeVisible();
  await page.goto('/orders');
  await page.waitForURL(/\/login/);
});

test('a price change needs a second staff member, who confirms with a fresh code', async ({
  page,
}) => {
  const maker = STAFF.admin;
  const checker = STAFF.bizAdmin;

  // Maker proposes a new customer price.
  await staffSignIn(page, maker);
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await page.getByRole('link', { name: 'Catalogue and pricing' }).click();
  await page.getByRole('link', { name: 'DStv Padi (mock)' }).click();
  await expect(page.getByRole('heading', { name: /DStv Padi/ })).toBeVisible();
  await page.getByRole('button', { name: 'Propose a price' }).click();
  const propose = page.getByRole('dialog', { name: 'Propose a price' });
  await propose.getByLabel('Price (₦, FIXED only)').fill('3650');
  await propose.getByLabel('Reason for the approver').fill('E2E: new bouquet price from DStv');
  await propose.getByRole('button', { name: 'Propose a price' }).click();
  await expect(page.getByText('Price sent for approval.')).toBeVisible();

  // The maker cannot approve their own request.
  await page.goto('/approvals');
  const row = page.getByRole('row').filter({ hasText: 'E2E: new bouquet price' });
  await expect(row.getByText('Waiting for someone else')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Approve' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.waitForURL(/\/login/);

  // Checker approves; the API asks for a fresh code (step-up) and the request resumes.
  await staffSignIn(page, checker, '/approvals');
  const pending = page.getByRole('row').filter({ hasText: 'E2E: new bouquet price' });
  await pending.getByRole('button', { name: 'Approve' }).click();
  const approve = page.getByRole('dialog', { name: 'Approve' });
  await approve.getByRole('button', { name: 'Approve' }).click();
  await confirmStepUp(page, checker);
  await expect(page.getByText('Approved and applied.')).toBeVisible();

  // The new price is current, and the decision is in the audit log.
  await page.goto('/catalogue');
  await page.getByRole('link', { name: 'DStv Padi (mock)' }).click();
  const current = page.getByRole('row').filter({ hasText: '₦3,650.00' });
  await expect(current.getByText('Current')).toBeVisible();
  await page.goto('/audit?action=approval.');
  await expect(page.getByText('approval.approve').first()).toBeVisible();
});
