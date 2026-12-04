import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupAirtime } from './support/commerce.js';
import { type TestContext, createStaff, createTestContext } from './support/test-app.js';

/** API behaviour the admin console relies on (Phase 7). */
let ctx: TestContext;
let fx: Awaited<ReturnType<typeof setupAirtime>>;
const auth = (c: { accessToken: string; ip: string }) => ({
  Authorization: `Bearer ${c.accessToken}`,
  'X-Forwarded-For': c.ip,
});

beforeAll(async () => {
  ctx = await createTestContext();
  fx = await setupAirtime(ctx);
});

afterAll(async () => {
  await ctx.close();
});

describe('admin console API', () => {
  it('approvals list who asked and marks the viewer’s own requests', async () => {
    const maker = await createStaff(ctx, ['SUPER_ADMIN']);
    const other = await createStaff(ctx, ['SUPER_ADMIN']);
    const proposal = await ctx
      .http()
      .post(`/api/v1/admin/catalogue/products/${fx.product.id}/pricing`)
      .set(auth(maker))
      .send({
        audience: 'CUSTOMER',
        mode: 'FIXED',
        priceKobo: '120000',
        reason: 'Console list check',
      })
      .expect(202);

    const asMaker = await ctx
      .http()
      .get('/api/v1/admin/approvals')
      .query({ status: 'PENDING', pageSize: 100 })
      .set(auth(maker))
      .expect(200);
    const mine = asMaker.body.data.find((a: { id: string }) => a.id === proposal.body.approvalId);
    expect(mine).toMatchObject({
      mine: true,
      requestedBy: { firstName: 'Staff', lastName: 'SUPER_ADMIN', email: expect.any(String) },
      approvedBy: null,
    });

    const asOther = await ctx
      .http()
      .get('/api/v1/admin/approvals')
      .query({ status: 'PENDING', pageSize: 100 })
      .set(auth(other))
      .expect(200);
    expect(
      asOther.body.data.find((a: { id: string }) => a.id === proposal.body.approvalId).mine,
    ).toBe(false);
  });

  it('provider list carries balances as kobo strings', async () => {
    const ops = await createStaff(ctx, ['SUPER_ADMIN']);
    await ctx.prisma.serviceProvider.update({
      where: { id: fx.primary.id },
      data: {
        lastBalanceKobo: 12_345_678n,
        lowBalanceThresholdKobo: 50_000_000n,
        balanceCheckedAt: new Date(),
      },
    });
    const res = await ctx
      .http()
      .get('/api/v1/admin/catalogue/providers')
      .set(auth(ops))
      .expect(200);
    const row = res.body.providers.find((p: { id: string }) => p.id === fx.primary.id);
    expect(row).toMatchObject({
      lastBalanceKobo: '12345678',
      lowBalanceThresholdKobo: '50000000',
      status: 'ACTIVE',
    });
  });

  it('audit search uses Lagos days, names the actor and is bounded', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    const res = await ctx
      .http()
      .get('/api/v1/admin/audit-logs')
      .query({ action: 'auth.', actorId: admin.userId, pageSize: 5 })
      .set(auth(admin))
      .expect(200);
    expect(res.body.total).toBeGreaterThan(0);
    expect(res.body.range.to).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.body.data[0]).toMatchObject({
      actorId: admin.userId,
      actor: { name: 'Staff SUPER_ADMIN', email: expect.any(String) },
    });

    // A day that has not happened yet holds nothing; ranges over 92 days are refused.
    const future = await ctx
      .http()
      .get('/api/v1/admin/audit-logs')
      .query({ from: '2099-01-01', to: '2099-01-01' })
      .set(auth(admin))
      .expect(200);
    expect(future.body.total).toBe(0);
    await ctx
      .http()
      .get('/api/v1/admin/audit-logs')
      .query({ from: '2026-01-01', to: '2026-12-31' })
      .set(auth(admin))
      .expect(422);
  });
});
