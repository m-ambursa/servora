import { createHmac } from 'node:crypto';
import { type APIRequestContext, type Page, expect } from '@playwright/test';
import { type E2eCustomer, type E2eStaff, PORTS } from './support/constants.mjs';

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

/** RFC 6238 code for a base32 secret (what an authenticator app would show). */
export function totp(secretBase32: string, atMs = Date.now()): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of secretBase32.replace(/=+$/, '')) {
    value = (value << 5) | alphabet.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / 30_000)));
  const digest = createHmac('sha1', Buffer.from(bytes)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const code = (digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000;
  return code.toString().padStart(6, '0');
}

/** Signs a staff member in against the API directly (bearer tokens) for back-office steps. */
export async function staffApi(request: APIRequestContext, s: E2eStaff, ip: string) {
  const base = `http://127.0.0.1:${PORTS.api}/api/v1`;
  const headers = { 'X-Auth-Mode': 'bearer', 'X-Forwarded-For': ip };
  const login = await request.post(`${base}/auth/login`, {
    headers,
    data: { identifier: s.email, password: s.password },
  });
  expect(login.status()).toBe(200);
  const { mfaToken } = (await login.json()) as { mfaToken: string };
  const verify = await request.post(`${base}/auth/mfa/verify`, {
    headers,
    data: { mfaToken, code: totp(s.totpSecret) },
  });
  expect(verify.status(), await verify.text()).toBe(200);
  const { accessToken } = (await verify.json()) as { accessToken: string };
  const auth = { ...headers, Authorization: `Bearer ${accessToken}` };
  return {
    /** Fresh MFA for sensitive actions: the next 30-second code (the login used this one). */
    stepUp: async () => {
      const res = await request.post(`${base}/auth/step-up`, {
        headers: auth,
        data: { code: totp(s.totpSecret, Date.now() + 30_000) },
      });
      expect(res.status(), await res.text()).toBe(200);
    },
    get: async <T>(path: string): Promise<T> => {
      const res = await request.get(`${base}${path}`, { headers: auth });
      expect(res.ok(), await res.text()).toBe(true);
      return (await res.json()) as T;
    },
    post: async (path: string, data?: unknown) => {
      const res = await request.post(`${base}${path}`, { headers: auth, data: data ?? {} });
      expect(res.ok(), `${path}: ${await res.text()}`).toBe(true);
    },
  };
}

/** Minimal files that pass the server's type sniffing (PNG/PDF signatures plus padding). */
export function pngFile(
  name: string,
  extra = '',
): { name: string; mimeType: string; buffer: Buffer } {
  return {
    name,
    mimeType: 'image/png',
    buffer: Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.alloc(256, 7),
      Buffer.from(extra),
    ]),
  };
}

export function pdfFile(name: string): { name: string; mimeType: string; buffer: Buffer } {
  return {
    name,
    mimeType: 'application/pdf',
    buffer: Buffer.concat([
      Buffer.from('%PDF-1.7\n'),
      Buffer.alloc(512, 32),
      Buffer.from('\n%%EOF'),
    ]),
  };
}
