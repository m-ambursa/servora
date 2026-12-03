import type { Page } from '@playwright/test';
import { expect, test } from './fixtures';
import { CUSTOMERS, STAFF } from './support/constants.mjs';
import { expectDelivered, signIn, staffApi } from './helpers';

/** Through the fake hosted checkout, from a page with a funding form; ends on the callback. */
async function payCheckout(page: Page) {
  await page.waitForURL(/\/checkout\//);
  await page.getByRole('button', { name: 'Pay now' }).click();
  await page.waitForURL(/\/payments\/callback/);
  await expect(page.getByText('Payment confirmed')).toBeVisible();
}

async function buyAirtime(page: Page, network: string, naira: string) {
  await page.goto('/buy/airtime');
  await page.getByRole('group', { name: 'Network' }).getByText(network, { exact: true }).click();
  await page.getByLabel('Amount (₦)').fill(naira);
  await page.getByRole('button', { name: 'Continue to payment' }).click();
  await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
}

test.describe('agents and business accounts', () => {
  test('agent: apply, approval, fund, sell, commission and referral link', async ({
    page,
    request,
    clientIp,
  }) => {
    test.setTimeout(120_000);
    await signIn(page, CUSTOMERS.agent, '/agent');
    await expect(page.getByRole('heading', { name: 'Become a Servora agent' })).toBeVisible();
    await page.getByLabel('Business or shop name').fill('Emeka Phones');
    await page.getByLabel('Business address').fill('3 Market Road');
    await page.getByLabel('City or town').fill('Onitsha');
    await page.getByLabel('State', { exact: true }).selectOption('Anambra');
    // The terms must be accepted (same schema as the API).
    await page.getByRole('button', { name: 'Submit application' }).click();
    await expect(page.getByText('You must accept the agent terms')).toBeVisible();
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Submit application' }).click();
    await expect(page.getByText('Application under review')).toBeVisible();

    // Back office: approve with step-up.
    const staff = await staffApi(request, STAFF.admin, clientIp);
    const list = await staff.get<{ data: Array<{ id: string }> }>(
      '/admin/agents?status=PENDING&q=Emeka',
    );
    await staff.stepUp();
    await staff.post(`/admin/agents/${list.data[0]!.id}/approve`, { tier: 'SILVER' });

    await page.reload();
    await expect(page.getByText('Approved agent')).toBeVisible();
    const code = (await page.locator('p:has-text("Code:") strong').textContent())!.trim();
    expect(code).toMatch(/^[A-Z0-9]{8}$/);

    // Fund the agent wallet by card.
    await page.goto('/wallet');
    await page.getByLabel('Amount (₦)').fill('5000');
    await page.getByRole('button', { name: 'Continue' }).click();
    await payCheckout(page);

    // Sell ₦1,000 airtime at the agent price (2% off) from the agent wallet.
    await buyAirtime(page, 'MTN', '1000');
    await expect(page.getByText('₦980.00').first()).toBeVisible();
    await page.getByLabel('Wallet PIN').fill(CUSTOMERS.agent.pin!);
    await page.getByRole('button', { name: 'Pay from wallet' }).click();
    await expectDelivered(page);

    // The sale and its commission (1% of ₦980, on hold) appear in the portal.
    await page.goto('/agent/sales');
    await expect(page.getByRole('cell', { name: /₦9\.80/ })).toBeVisible({ timeout: 20_000 });
    await page.goto('/agent/commissions');
    await expect(page.getByText('On hold').filter({ visible: true }).first()).toBeVisible();
    await expect(page.getByText('₦9.80').first()).toBeVisible();

    // The sales export is a CSV for this agent only.
    const csv = await page.request.get('/api/v1/agents/me/sales.csv');
    expect(csv.headers()['content-type']).toContain('text/csv');
    expect(await csv.text()).toContain('9.80');

    // The referral link pre-fills the code on sign-up.
    await page.context().clearCookies();
    await page.goto(`/register?ref=${code}`);
    await expect(page.getByLabel('Referral code (optional)')).toHaveValue(code);
  });

  test('business: open, verify, add a buyer, fund, buy from the business wallet, statement', async ({
    page,
    browser,
    request,
    clientIp,
  }) => {
    test.setTimeout(150_000);
    await signIn(page, CUSTOMERS.owner, '/business');
    await page.getByLabel('Registered business name').fill('Funke Foods Ltd');
    await page.getByLabel('CAC number (RC or BN)').fill('RC 7654321');
    await page.getByLabel('Billing email').fill('accounts@funkefoods.example');
    await page.getByRole('button', { name: 'Submit for verification' }).click();
    await page.waitForURL(/\/business\/[0-9a-f-]{36}$/);
    await expect(page.getByText('Awaiting verification')).toBeVisible();
    const orgId = page.url().split('/').pop()!;

    const staff = await staffApi(request, STAFF.bizAdmin, clientIp);
    await staff.stepUp();
    await staff.post(`/admin/organizations/${orgId}/verify`);
    await page.reload();
    await expect(page.getByText('Active', { exact: true })).toBeVisible();

    // Add the buyer with a monthly limit.
    await page.getByRole('tab', { name: 'Members' }).click();
    await page.getByLabel('Phone or email').fill(CUSTOMERS.member.phone.replace('+234', '0'));
    await page.getByLabel('Role', { exact: true }).selectOption('BUYER');
    await page.getByLabel('Monthly limit (₦)').fill('20000');
    await page.getByRole('button', { name: 'Add member' }).click();
    await expect(page.getByText('Gbenga Tester', { exact: true })).toBeVisible();
    await expect(page.getByText(CUSTOMERS.member.phone)).toHaveCount(0); // masked

    // Fund the business wallet by card; the callback returns to the business page.
    await page.getByRole('tab', { name: 'Wallet' }).click();
    await page.getByLabel('Amount (₦)').fill('10000');
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await payCheckout(page);
    await page.getByRole('link', { name: 'View business wallet' }).click();
    await expect(page.getByText('₦10,000.00').first()).toBeVisible();

    // The buyer pays for their own airtime from the business wallet.
    const ctx2 = await browser.newContext({
      ...test.info().project.use,
      extraHTTPHeaders: { 'X-Forwarded-For': `${clientIp.split('.').slice(0, 3).join('.')}.249` },
    });
    const buyer = await ctx2.newPage();
    await signIn(buyer, CUSTOMERS.member, '/dashboard');
    await buyAirtime(buyer, 'Glo', '1500');
    await buyer.getByLabel('Your PIN').fill(CUSTOMERS.member.pin!);
    await buyer.getByRole('button', { name: 'Pay from Funke Foods Ltd' }).click();
    await expectDelivered(buyer);
    await ctx2.close();

    // The owner's statement shows the purchase and reconciles.
    await page.reload();
    await page.getByRole('tab', { name: 'Statement' }).click();
    await expect(page.getByText('Gbenga T.').first()).toBeVisible();
    await expect(page.getByText('₦8,500.00').first()).toBeVisible();
    const csv = await page.request.get(`/api/v1/organizations/${orgId}/statement.csv`);
    expect(await csv.text()).toContain('Closing balance');
  });
});
