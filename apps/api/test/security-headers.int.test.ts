import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestContext, createTestContext } from './support/test-app.js';

/** Response headers the ZAP baseline checks, pinned here so a regression fails fast. */
let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
});

const CSP = "default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'";

describe('security headers', () => {
  it('API responses carry a locked-down CSP, nosniff and no-store, and no X-Powered-By', async () => {
    for (const path of ['/api/v1/services', '/api/v1/orders', '/api/v1/does-not-exist']) {
      const res = await ctx.http().get(path);
      expect(res.headers['content-security-policy'], path).toBe(CSP);
      expect(res.headers['x-content-type-options'], path).toBe('nosniff');
      expect(res.headers['cache-control'], path).toBe('no-store');
      expect(res.headers['x-powered-by'], path).toBeUndefined();
    }
  });

  it('paths outside /api get a JSON 404 that keeps the headers', async () => {
    for (const path of ['/', '/api', '/api/v2/x', '/robots.txt', '/.env']) {
      const res = await ctx.http().get(path).expect(404);
      expect(res.headers['content-type']).toContain('application/problem+json');
      expect(res.headers['content-security-policy']).toBe(CSP);
      expect(res.text).not.toMatch(/<html|Cannot GET/i);
    }
  });
});
