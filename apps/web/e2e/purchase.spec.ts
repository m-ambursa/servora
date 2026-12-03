import { expect, test } from './fixtures';
import { CUSTOMERS } from './support/constants.mjs';
import { expectDelivered, payByCard, payWithWallet, signIn } from './helpers';

test.describe('buying with the mock VTU provider', () => {
  test('airtime paid by card through the hosted checkout', async ({ page }) => {
    await signIn(page, CUSTOMERS.card, '/buy/airtime');
    await expect(page.getByLabel('Phone number')).toHaveValue(/^0803\s?111\s?1101$/);
    await page.getByRole('group', { name: 'Network' }).getByText('MTN', { exact: true }).click();
    await page.getByLabel('Amount (₦)').fill('500');
    await expect(page.getByRole('definition').filter({ hasText: '₦500.00' }).last()).toBeVisible();
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await page.waitForURL(/\/orders\/[0-9a-f-]{36}$/);
    await expect(page.getByText('Awaiting payment').first()).toBeVisible();
    await payByCard(page);
    await expectDelivered(page);
    await expect(page.getByRole('link', { name: /Download receipt/ })).toBeVisible();

    // The receipt is a real PDF for the owner.
    const href = await page.getByRole('link', { name: /Download receipt/ }).getAttribute('href');
    const pdf = await page.request.get(href!);
    expect(pdf.headers()['content-type']).toBe('application/pdf');
    expect((await pdf.body()).subarray(0, 8).toString()).toBe('%PDF-1.4');
  });

  test('a cancelled checkout is reported and nothing is delivered', async ({ page }) => {
    await signIn(page, CUSTOMERS.card, '/buy/airtime');
    await page.getByRole('group', { name: 'Network' }).getByText('Glo', { exact: true }).click();
    await page.getByLabel('Amount (₦)').fill('100');
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await page.waitForURL(/\/orders\//);
    await page.getByRole('button', { name: /Pay with card/ }).click();
    await page.getByRole('button', { name: 'Cancel payment' }).click();
    await expect(page.getByText('Payment not completed')).toBeVisible();
    await page.getByRole('link', { name: 'Try again' }).click();
    await expect(page.getByText('Awaiting payment').first()).toBeVisible();
  });

  test('data paid from the wallet with the PIN', async ({ page }) => {
    await signIn(page, CUSTOMERS.wallet, '/buy/data');
    await page.getByRole('group', { name: 'Network' }).getByText('Airtel', { exact: true }).click();
    await page
      .getByRole('group', { name: 'Plan' })
      .getByText(/AIRTEL 1GB/)
      .click();
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await page.waitForURL(/\/orders\//);
    await payWithWallet(page, '1111');
    await expect(page.getByText(/incorrect|invalid|wrong/i).first()).toBeVisible();
    await payWithWallet(page, CUSTOMERS.wallet.pin!);
    await expectDelivered(page);
  });

  test('electricity: verify meter, pay by card, reveal the token', async ({ page }) => {
    await signIn(page, CUSTOMERS.card, '/buy/electricity');
    await page.getByLabel('Electricity company').selectOption({ label: 'Ikeja Electric' });
    await page
      .getByRole('group', { name: 'Meter type' })
      .getByText('Prepaid', { exact: true })
      .click();
    await page.getByLabel('Meter number').fill('45000000000');
    await page.getByRole('button', { name: 'Verify meter' }).click();
    await expect(page.getByRole('alert')).toBeVisible();
    await page.getByLabel('Meter number').fill('45012345678');
    await page.getByRole('button', { name: 'Verify meter' }).click();
    await expect(page.getByText('MOCK CUSTOMER')).toBeVisible();
    await page.getByLabel('Amount (₦)').fill('500');
    await expect(page.getByText('Minimum is ₦1,000.00')).toBeVisible();
    await page.getByLabel('Amount (₦)').fill('2000');
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await page.waitForURL(/\/orders\//);
    await payByCard(page);
    await expectDelivered(page);
    await page.getByRole('button', { name: 'Show token' }).click();
    await expect(page.getByText(/MOCK-\d{4}-\d{4}-\d{4}-\d{4}-\d{4}/)).toBeVisible();
  });

  test('cable TV: verify card and renew from the wallet', async ({ page }) => {
    await signIn(page, CUSTOMERS.wallet, '/buy/cable');
    await page
      .getByRole('group', { name: 'TV provider' })
      .getByText('DStv', { exact: true })
      .click();
    await page.getByLabel('Smartcard / IUC number').fill('7012345678');
    await page.getByRole('button', { name: 'Verify card' }).click();
    await expect(page.getByText('Current: Mock Compact')).toBeVisible();
    await expect(page.getByRole('radio', { name: /Renew current bouquet/ })).toBeChecked();
    await page.getByRole('button', { name: 'Continue to payment' }).click();
    await page.waitForURL(/\/orders\//);
    await expect(page.getByText('₦10,500.00').first()).toBeVisible();
    await payWithWallet(page, CUSTOMERS.wallet.pin!);
    await expectDelivered(page);
  });

  test('orders appear in transactions and on the dashboard', async ({ page }) => {
    await signIn(page, CUSTOMERS.wallet, '/orders');
    await expect(page.getByRole('link', { name: /Cable TV/ }).first()).toBeVisible();
    await page.goto('/dashboard');
    await expect(page.getByRole('heading', { name: /Bola/ })).toBeVisible();
    await expect(page.getByText('Recent transactions')).toBeVisible();
  });
});

test.describe('accounts', () => {
  test('protected pages redirect to sign-in and come back', async ({ page }) => {
    await page.goto('/wallet');
    await page.waitForURL(/\/login\?next=%2Fwallet/);
    await page.getByLabel('Phone number or email').fill(CUSTOMERS.wallet.phone);
    await page.getByLabel('Password').fill('wrong-password');
    await page.getByRole('button', { name: 'Sign in' }).click();
    await expect(page.getByText('The phone number or password is incorrect.')).toBeVisible();
    await page.getByLabel('Password').fill(CUSTOMERS.wallet.password);
    await page.getByRole('button', { name: 'Sign in' }).click();
    await page.waitForURL(/\/wallet$/);
    await expect(page.getByText('Available balance')).toBeVisible();
  });

  test('registration validates and asks for the SMS code', async ({ page }) => {
    await page.goto('/register');
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByText('You must accept the terms and privacy notice')).toBeVisible();
    await page.getByLabel('First name').fill('Dayo');
    await page.getByLabel('Last name').fill('Tester');
    await page.getByLabel('Phone number').fill('0803 111 0099');
    await page.getByLabel('Password').fill('a-long-password');
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Create account' }).click();
    await expect(page.getByRole('heading', { name: 'Verify your phone' })).toBeVisible();
    await expect(page.getByText(/0803\s?111\s?0099/)).toBeVisible();
  });

  test('a session survives a reload (CSRF token is recovered)', async ({ page }) => {
    await signIn(page, CUSTOMERS.card, '/profile');
    await page.reload();
    await page.getByLabel('First name').fill('Adaeze');
    await page.getByRole('button', { name: 'Save' }).click();
    await expect(page.getByText('Profile saved.')).toBeVisible();
  });
});
