import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { JobRegistry } from '../src/common/jobs/job-registry.js';
import { OutboxService } from '../src/common/jobs/outbox.service.js';
import { PricingService } from '../src/modules/catalogue/pricing.service.js';
import { jobs, setupAirtime } from './support/commerce.js';
import {
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
  stepUp,
} from './support/test-app.js';

let ctx: TestContext;
let fx: Awaited<ReturnType<typeof setupAirtime>>;
const auth = (c: { accessToken: string; ip: string }) => ({
  Authorization: `Bearer ${c.accessToken}`,
  'X-Forwarded-For': c.ip,
});

beforeAll(async () => {
  ctx = await createTestContext({ OUTBOX_POLL_MS: '50' });
  fx = await setupAirtime(ctx);
});

afterAll(async () => {
  await ctx.close();
});

async function until<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > deadline)
      throw new Error(`condition not met in ${timeoutMs}ms: ${JSON.stringify(v)}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe('pricing publish (maker–checker)', () => {
  it('a proposed price takes effect only after a different staff member approves it', async () => {
    const maker = await createStaff(ctx, ['SUPER_ADMIN']);
    const checker = await createStaff(ctx, ['SUPER_ADMIN']);
    const proposal = await ctx
      .http()
      .post(`/api/v1/admin/catalogue/products/${fx.product.id}/pricing`)
      .set(auth(maker))
      .send({
        audience: 'CUSTOMER',
        mode: 'FIXED',
        priceKobo: '101000',
        feeKobo: '500',
        reason: 'Provider cost increase',
      });
    expect(proposal.status).toBe(202);
    const pricing = ctx.app.get(PricingService);
    expect((await pricing.quote(fx.product.id, { audience: 'CUSTOMER' })).totalKobo).toBe(100_000n);

    await stepUp(ctx, maker);
    const self = await ctx
      .http()
      .post(`/api/v1/admin/approvals/${proposal.body.approvalId}/approve`)
      .set(auth(maker))
      .send({});
    expect(self.body.code).toBe('APPROVAL_SELF_APPROVAL');

    await stepUp(ctx, checker);
    await ctx
      .http()
      .post(`/api/v1/admin/approvals/${proposal.body.approvalId}/approve`)
      .set(auth(checker))
      .send({ note: 'ok' })
      .expect(200);
    const q = await pricing.quote(fx.product.id, { audience: 'CUSTOMER' });
    expect(q.unitPriceKobo).toBe(101_000n);
    expect(q.totalKobo).toBe(101_500n);
    // Exactly one effective customer price remains.
    const open = await ctx.prisma.servicePricing.count({
      where: { productId: fx.product.id, audience: 'CUSTOMER', effectiveTo: null },
    });
    expect(open).toBe(1);
  });

  it('agents see tier pricing; FIXED pricing is refused for variable products', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    const bad = await ctx
      .http()
      .post(`/api/v1/admin/catalogue/products/${fx.variable.id}/pricing`)
      .set(auth(admin))
      .send({
        audience: 'CUSTOMER',
        mode: 'FIXED',
        priceKobo: '100',
        reason: 'should be rejected',
      });
    expect(bad.status).toBe(422);
    await ctx.prisma.servicePricing.create({
      data: {
        productId: fx.product.id,
        audience: 'AGENT',
        agentTier: 'GOLD',
        mode: 'DISCOUNT_BPS',
        bps: 250,
        effectiveFrom: new Date(Date.now() - 1000),
      },
    });
    await ctx.prisma.servicePricing.create({
      data: {
        productId: fx.product.id,
        audience: 'AGENT',
        mode: 'DISCOUNT_BPS',
        bps: 150,
        effectiveFrom: new Date(Date.now() - 1000),
      },
    });
    const pricing = ctx.app.get(PricingService);
    expect(
      (await pricing.quote(fx.product.id, { audience: 'AGENT', agentTier: 'GOLD' })).unitPriceKobo,
    ).toBe(97_500n);
    expect(
      (await pricing.quote(fx.product.id, { audience: 'AGENT', agentTier: 'BRONZE' }))
        .unitPriceKobo,
    ).toBe(98_500n);
  });

  it('customers cannot reach admin catalogue endpoints', async () => {
    const c = await createCustomer(ctx);
    await ctx.http().get('/api/v1/admin/catalogue/services').set(auth(c)).expect(403);
    await ctx.http().get('/api/v1/admin/approvals').set(auth(c)).expect(403);
  });
});

describe('settings', () => {
  it('validates values, requires step-up and audits changes', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    await ctx
      .http()
      .put('/api/v1/admin/settings/orders.payment_expiry_minutes')
      .set(auth(admin))
      .send({ value: 45, reason: 'longer window' })
      .expect(403);
    await stepUp(ctx, admin);
    await ctx
      .http()
      .put('/api/v1/admin/settings/orders.payment_expiry_minutes')
      .set(auth(admin))
      .send({ value: 1, reason: 'too short' })
      .expect(422);
    await ctx
      .http()
      .put('/api/v1/admin/settings/unknown.key')
      .set(auth(admin))
      .send({ value: 1, reason: 'unknown key' })
      .expect(404);
    const ok = await ctx
      .http()
      .put('/api/v1/admin/settings/orders.payment_expiry_minutes')
      .set(auth(admin))
      .send({ value: 45, reason: 'longer window' });
    expect(ok.status).toBe(200);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'settings.update', entityId: 'orders.payment_expiry_minutes' },
    });
    expect(audit.before).toBe(30);
    expect(audit.after).toBe(45);
    const ops = await createStaff(ctx, ['OPERATIONS_ADMIN']);
    await ctx.http().get('/api/v1/admin/settings').set(auth(ops)).expect(403);
  });
});

describe('background jobs (real BullMQ)', () => {
  it('relays outbox events to workers, retries, and dead-letters exhausted jobs', async () => {
    const registry = ctx.app.get(JobRegistry);
    const seen: string[] = [];
    const exhausted: string[] = [];
    registry.register<{ n: string }>({
      topic: 'test.ok',
      queue: 'maintenance',
      handler: async (p) => void seen.push(p.n),
    });
    let failures = 0;
    registry.register<{ n: string }>({
      topic: 'test.flaky',
      queue: 'maintenance',
      attempts: 3,
      backoffMs: 10,
      handler: async (p) => {
        failures += 1;
        if (failures < 3) throw new Error('transient');
        seen.push(p.n);
      },
    });
    registry.register<{ n: string }>({
      topic: 'test.broken',
      queue: 'maintenance',
      attempts: 2,
      backoffMs: 10,
      handler: async () => {
        throw new Error('always fails');
      },
      onExhausted: async (p) => void exhausted.push(p.n),
    });

    const outbox = ctx.app.get(OutboxService);
    await ctx.prisma.$transaction((tx) =>
      outbox.add(
        tx,
        { topic: 'test.ok', dedupeKey: 'test.ok:1', payload: { n: 'a' } },
        { topic: 'test.ok', dedupeKey: 'test.ok:1', payload: { n: 'duplicate' } },
        { topic: 'test.flaky', dedupeKey: 'test.flaky:1', payload: { n: 'b' } },
        { topic: 'test.broken', dedupeKey: 'test.broken:1', payload: { n: 'c' } },
      ),
    );
    // A rolled-back transaction emits nothing.
    await ctx.prisma
      .$transaction(async (tx) => {
        await outbox.add(tx, {
          topic: 'test.ok',
          dedupeKey: 'test.ok:rollback',
          payload: { n: 'never' },
        });
        throw new Error('rollback');
      })
      .catch(() => undefined);

    // Earlier files' leftovers are irrelevant here; drop unrelated pending events.
    await ctx.prisma.outboxEvent.updateMany({
      where: { publishedAt: null, topic: { notIn: ['test.ok', 'test.flaky', 'test.broken'] } },
      data: { publishedAt: new Date() },
    });
    await jobs(ctx).startWorkers({ concurrency: 2 });

    await until(
      async () => [...seen].sort(),
      (v) => v.length === 2,
    );
    expect([...seen].sort()).toEqual(['a', 'b']);
    await until(
      async () => exhausted,
      (v) => v.length === 1,
    );
    expect(exhausted).toEqual(['c']);
    const dlq = await until(
      () => jobs(ctx).deadLetters(),
      (v) => v.length === 1,
    );
    expect(dlq[0]!.topic).toBe('test.broken');
    expect(
      await ctx.prisma.outboxEvent.count({
        where: { publishedAt: null, topic: { startsWith: 'test.' } },
      }),
    ).toBe(0);

    const ops = await createStaff(ctx, ['OPERATIONS_ADMIN']);
    const stats = await ctx.http().get('/api/v1/admin/jobs/queues').set(auth(ops)).expect(200);
    expect(stats.body.queues.map((q: { name: string }) => q.name)).toContain('dead-letter');
    const list = await ctx.http().get('/api/v1/admin/jobs/dead-letter').set(auth(ops)).expect(200);
    expect(list.body.items).toHaveLength(1);
    await ctx
      .http()
      .post(`/api/v1/admin/jobs/dead-letter/${list.body.items[0].id}/retry`)
      .set(auth(ops))
      .expect(202);
    expect(await jobs(ctx).deadLetters()).toHaveLength(0);
    await until(
      async () => exhausted,
      (v) => v.length === 2,
    );
  });
});
