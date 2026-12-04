import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { ReportsService } from '../src/modules/reports/reports.service.js';
import { WalletService } from '../src/modules/wallets/wallet.service.js';
import { approvedAgent } from './support/agents.js';
import { PRICE_KOBO, jobs, placeOrder, setSetting, setupAirtime } from './support/commerce.js';
import {
  PASSWORD,
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
} from './support/test-app.js';

let ctx: TestContext;
let fx: Awaited<ReturnType<typeof setupAirtime>>;
let finance: Awaited<ReturnType<typeof createStaff>>;
const AGENT_PRICE_KOBO = 98_000n;
type Who = { accessToken: string; ip: string; userId: string };
const auth = (c: { accessToken: string; ip: string }) => ({
  Authorization: `Bearer ${c.accessToken}`,
  'X-Forwarded-For': c.ip,
});

beforeAll(async () => {
  ctx = await createTestContext();
  fx = await setupAirtime(ctx);
  await setSetting(ctx, 'wallets.customer.enabled', true);
  await ctx.prisma.servicePricing.create({
    data: {
      productId: fx.product.id,
      audience: 'AGENT',
      mode: 'FIXED',
      priceKobo: AGENT_PRICE_KOBO,
      effectiveFrom: new Date(Date.now() - 60_000),
    },
  });
  // Product-scoped, so it cannot affect other test files' orders.
  await ctx.prisma.commissionRule.create({
    data: {
      serviceId: fx.service.id,
      productId: fx.product.id,
      kind: 'SALE',
      bps: 100,
      effectiveFrom: new Date(Date.now() - 60_000),
    },
  });
  finance = await createStaff(ctx, ['FINANCE_ADMIN']);
});

afterAll(async () => {
  await ctx.close();
});

async function delivered(buyer: Who, type: 'CUSTOMER' | 'AGENT') {
  await ctx
    .http()
    .post('/api/v1/wallet/pin')
    .set(auth(buyer))
    .send({ pin: '2580', password: PASSWORD })
    .expect((r) => expect([204, 409]).toContain(r.status));
  await ctx.prisma.$transaction(async (tx) => {
    const w = await ctx.app.get(WalletService).getOrCreate(tx, buyer.userId, type);
    await ctx.app.get(LedgerService).post(tx, {
      kind: 'test.funding',
      idempotencyKey: `test-funding-${w.id}-${Date.now()}-${Math.random()}`,
      description: 'test funding',
      entries: [
        { accountCode: 'EQUITY:OWNER_CAPITAL', direction: 'DEBIT', amountKobo: 200_000n },
        { accountId: w.ledgerAccountId, direction: 'CREDIT', amountKobo: 200_000n },
      ],
    });
  });
  const order = await placeOrder(ctx, buyer, fx.product.id);
  await ctx
    .http()
    .post(`/api/v1/orders/${order.id}/pay-with-wallet`)
    .set(auth(buyer))
    .set('Idempotency-Key', `pay-${order.id}`)
    .send({ pin: '2580' })
    .expect(200);
  await jobs(ctx).drainInline();
  return ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
}

describe('reports', () => {
  it('provider performance counts this provider exactly, with failover', async () => {
    const customer = await createCustomer(ctx);
    const a = await delivered(customer, 'CUSTOMER');
    expect(a.status).toBe('SUCCESS');
    // Primary refuses, backup delivers: one failed and one successful attempt.
    fx.providerA.purchaseScript.push({ outcome: 'FAILED', message: 'Declined' });
    const b = await delivered(customer, 'CUSTOMER');
    expect(b.status).toBe('SUCCESS');

    const res = await ctx
      .http()
      .get('/api/v1/admin/reports/providers')
      .set(auth(finance))
      .expect(200);
    const p = (code: string) =>
      res.body.providers.find((x: { code: string }) => x.code === code) as Record<string, unknown>;
    expect(p(fx.primary.code)).toMatchObject({
      attempts: 2,
      success: 1,
      failed: 1,
      successRatePct: 50,
    });
    expect(p(fx.backup.code)).toMatchObject({ attempts: 1, success: 1, successRatePct: 100 });

    const csv = await ctx
      .http()
      .get('/api/v1/admin/reports/providers.csv')
      .set(auth(finance))
      .expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain('Success rate (%)');
  });

  it('agent performance shows sales and commission for the agent', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    const agent = await approvedAgent(ctx, admin.userId, { businessName: 'Reports Test Phones' });
    const order = await delivered(agent, 'AGENT');
    expect(order.status).toBe('SUCCESS');
    const res = await ctx
      .http()
      .get('/api/v1/admin/reports/agents')
      .query({ limit: 500 })
      .set(auth(finance))
      .expect(200);
    const row = res.body.agents.find((x: { id: string }) => x.id === agent.agentId);
    expect(row).toMatchObject({
      businessName: 'Reports Test Phones',
      deliveredCount: 1,
      salesKobo: order.totalKobo.toString(),
      saleCommissionKobo: '980', // 1% of ₦980
      referralCommissionKobo: '0',
    });
  });

  it('revenue adds up: days sum to the totals, and profit is margin + fees − commission', async () => {
    const customer = await createCustomer(ctx);
    const before = await ctx.app.get(ReportsService).revenue({});
    const order = await delivered(customer, 'CUSTOMER');
    const after = await ctx.app.get(ReportsService).revenue({});
    // Other test files run in parallel, so only lower bounds are exact here.
    expect(BigInt(after.totals.salesKobo) - BigInt(before.totals.salesKobo)).toBeGreaterThanOrEqual(
      order.totalKobo,
    );
    const settle = await ctx.prisma.ledgerTransaction.findUniqueOrThrow({
      where: { idempotencyKey: `order:${order.id}:settle` },
      include: { entries: { include: { account: true } } },
    });
    const margin = settle.entries.find((e) => e.account.code === 'REVENUE:SERVICE_MARGIN');
    expect(margin?.amountKobo).toBe(PRICE_KOBO - 97_000n);

    expect(after.byDay).toHaveLength(30);
    const sum = (
      k: 'salesKobo' | 'marginKobo' | 'feesKobo' | 'commissionKobo' | 'grossProfitKobo',
    ) => after.byDay.reduce((s, d) => s + BigInt(d[k]), 0n).toString();
    for (const k of [
      'salesKobo',
      'marginKobo',
      'feesKobo',
      'commissionKobo',
      'grossProfitKobo',
    ] as const)
      expect(sum(k)).toBe(after.totals[k]);
    for (const d of [...after.byDay, after.totals])
      expect(BigInt(d.grossProfitKobo)).toBe(
        BigInt(d.marginKobo) + BigInt(d.feesKobo) - BigInt(d.commissionKobo),
      );
    expect(after.byService.some((s) => s.service === fx.service.name)).toBe(true);
  });

  it('uses Lagos days and bounded ranges', async () => {
    const svc = ctx.app.get(ReportsService);
    const one = await svc.revenue({ from: '2026-01-31', to: '2026-01-31' });
    expect(one.byDay.map((d) => d.day)).toEqual(['2026-01-31']);
    const http = ctx.http();
    await http
      .get('/api/v1/admin/reports/revenue')
      .query({ from: '2026-02-01', to: '2026-01-01' })
      .set(auth(finance))
      .expect(422);
    await http
      .get('/api/v1/admin/reports/revenue')
      .query({ from: '2024-01-01', to: '2026-01-01' })
      .set(auth(finance))
      .expect(422);
    await http
      .get('/api/v1/admin/reports/revenue')
      .query({ from: 'yesterday' })
      .set(auth(finance))
      .expect(422);
  });

  it('overview shows what needs attention, including low provider float', async () => {
    await ctx.prisma.serviceProvider.update({
      where: { id: fx.primary.id },
      data: { lowBalanceThresholdKobo: 10_000_000_000n },
    });
    const res = await ctx
      .http()
      .get('/api/v1/admin/reports/overview')
      .set(auth(finance))
      .expect(200);
    expect(res.body.attention.lowFloatProviders).toBeGreaterThanOrEqual(1);
    expect(
      res.body.providerFloats.find((p: { code: string }) => p.code === fx.primary.code),
    ).toMatchObject({ low: true });
    expect(res.body.today.deliveredCount).toBeGreaterThanOrEqual(1);
    expect(typeof res.body.last7Days.grossProfitKobo).toBe('string');
  });

  it('needs reports permissions; exports need the export permission', async () => {
    const support = await createStaff(ctx, ['SUPPORT']);
    const ops = await createStaff(ctx, ['OPERATIONS_ADMIN']);
    const customer = await createCustomer(ctx);
    const http = ctx.http();
    await http.get('/api/v1/admin/reports/overview').set(auth(support)).expect(403);
    await http.get('/api/v1/admin/reports/revenue').set(auth(customer)).expect(403);
    await http.get('/api/v1/admin/reports/revenue').set(auth(ops)).expect(200);
    await http.get('/api/v1/admin/reports/revenue.csv').set(auth(ops)).expect(403);
    const csv = await http.get('/api/v1/admin/reports/revenue.csv').set(auth(finance)).expect(200);
    expect(csv.text.split('\r\n')[0]).toContain('Gross profit (NGN)');
    await http.get('/api/v1/admin/reports/overview').expect(401);
  });
});
