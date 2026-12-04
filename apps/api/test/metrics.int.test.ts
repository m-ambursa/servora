import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestContext, createTestContext } from './support/test-app.js';

const TOKEN = 'metrics-token-for-tests-0123456789abcdef';
let ctx: TestContext;
let off: TestContext;

beforeAll(async () => {
  ctx = await createTestContext({ METRICS_TOKEN: TOKEN });
  off = await createTestContext();
});

afterAll(async () => {
  await ctx.close();
  await off.close();
});

describe('GET /health/metrics', () => {
  it('does not exist without a configured token', async () => {
    const res = await off
      .http()
      .get('/api/v1/health/metrics')
      .set('Authorization', `Bearer ${TOKEN}`);
    expect(res.status).toBe(404);
  });

  it('refuses a missing or wrong token', async () => {
    expect((await ctx.http().get('/api/v1/health/metrics')).status).toBe(401);
    const wrong = await ctx
      .http()
      .get('/api/v1/health/metrics')
      .set('Authorization', 'Bearer nope');
    expect(wrong.status).toBe(401);
  });

  it('returns Prometheus gauges with the right token', async () => {
    const res = await ctx
      .http()
      .get('/api/v1/health/metrics')
      .set('Authorization', `Bearer ${TOKEN}`)
      .buffer(true)
      .parse((r, cb) => {
        let body = '';
        r.on('data', (c: Buffer) => (body += c.toString()));
        r.on('end', () => cb(null, body));
      });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
    expect(res.headers['cache-control']).toBe('no-store');
    const text = res.body as string;
    for (const name of [
      'servora_up 1',
      '# TYPE servora_queue_jobs gauge',
      'servora_outbox_pending ',
      'servora_webhook_oldest_unprocessed_seconds ',
      'servora_orders{status="REQUIRES_REVIEW"} ',
      'servora_refunds{status="FAILED"} ',
      'servora_ledger_check_passed ',
    ]) {
      expect(text).toContain(name);
    }
    // Every sample line is "name{labels} number".
    for (const line of text.split('\n').filter((l) => l && !l.startsWith('#'))) {
      expect(line).toMatch(/^[a-z_][a-z0-9_]*(\{[^}]*\})? -?\d+(\.\d+)?$/);
    }
  });
});
