import { type Page, expect } from '@playwright/test';
import type { E2eCustomer } from './support/constants.mjs';

export async function signIn(page: Page, c: E2eCustomer, next = '/dashboard') {
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await page.getByLabel('Phone number or email').fill(c.phone.replace('+234', '0'));
  await page.getByLabel('Password').fill(c.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL((u) => u.pathname === next.split('?')[0]);
}

/** On the order page: pay through the fake hosted checkout and come back. */
export async function payByCard(page: Page) {
  await page.getByRole('button', { name: /Pay with card/ }).click();
  await page.waitForURL(/\/checkout\//);
  await page.getByRole('button', { name: 'Pay now' }).click();
  await page.waitForURL(/\/payments\/callback/);
  await expect(page.getByText('Payment confirmed')).toBeVisible();
  await page.getByRole('link', { name: 'View order' }).click();
}

export async function payWithWallet(page: Page, pin: string) {
  await page.getByLabel('Wallet PIN').fill(pin);
  await page.getByRole('button', { name: 'Pay from wallet' }).click();
}

export async function expectDelivered(page: Page) {
  await expect(page.getByText('Successful', { exact: true }).first()).toBeVisible({
    timeout: 30_000,
  });
}
