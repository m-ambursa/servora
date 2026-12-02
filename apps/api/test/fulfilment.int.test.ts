import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { FulfilmentService } from '../src/modules/orders/fulfilment.service.js';
import { ReconciliationService } from '../src/modules/ledger/reconciliation.service.js';
import {
  BACKUP_COST_KOBO,
  PRICE_KOBO,
  PRIMARY_COST_KOBO,
  balance,
  jobs,
  placeOrder,
  setSetting,
  setupAirtime,
} from './support/commerce.js';
import {
  PASSWORD,
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
  stepUp,
} from './support/test-app.js';

let ctx: TestContext;
let fx: Awaited<ReturnType<typeof setupAirtime>>;
type Customer = Awaited<ReturnType<typeof createCustomer>>;
const LATER = () => new Date(Date.now() + 24 * 3_600_000);

beforeAll(async () => {
  // Short requery schedule so tests can exhaust it.
  ctx = await createTestContext({ REQUERY_SCHEDULE_SECONDS: '30,60,120' });
  fx = await setupAirtime(ctx);
  await setSetting(ctx, 'wallets.customer.enabled', true);
});

afterAll(async () => {
  await ctx.close();
});

beforeEach(() => {
  for (const p of [fx.providerA, fx.providerB]) {
    p.purchaseScript.length = 0;
    p.requeryScript.length = 0;
    p.purchases.length = 0;
    p.requeries.length = 0;
  }
});

const auth = (c: { accessToken: string; ip: string }) => ({
  Authorization: `Bearer ${c.accessToken}`,
  'X-Forwarded-For': c.ip,
});

/** A paid order (wallet credited directly through an approved-style ledger posting helper). */
async function paidOrder(c?: Customer) {
  const customer = c ?? (await createCustomer(ctx));
  await ctx
    .http()
    .post('/api/v1/wallet/pin')
    .set(auth(customer))
    .send({ pin: '2580', password: PASSWORD })
    .expect(204);
  const wallet = await ctx.prisma.$transaction(async (tx) => {
    const { WalletService } = await import('../src/modules/wallets/wallet.service.js');
    const { LedgerService } = await import('../src/modules/ledger/ledger.service.js');
    const w = await ctx.app.get(WalletService).getOrCreate(tx, customer.userId, 'CUSTOMER');
    await ctx.app.get(LedgerService).post(tx, {
      kind: 'test.funding',
      idempotencyKey: `test-funding-${w.id}-${Date.now()}`,
      description: 'test funding',
      entries: [
        { accountCode: 'EQUITY:OWNER_CAPITAL', direction: 'DEBIT', amountKobo: PRICE_KOBO },
        { accountId: w.ledgerAccountId, direction: 'CREDIT', amountKobo: PRICE_KOBO },
      ],
    });
    return w;
  });
  const order = await placeOrder(ctx, customer, fx.product.id);
  await ctx
    .http()
    .post(`/api/v1/orders/${order.id}/pay-with-wallet`)
    .set(auth(customer))
    .set('Idempotency-Key', `pay-${order.id}`)
    .send({ pin: '2580' })
    .expect(200);
  return { customer, order, wallet };
}

const status = async (id: string) =>
  (await ctx.prisma.order.findUniqueOrThrow({ where: { id } })).status;
const attempts = (id: string) =>
  ctx.prisma.providerTransaction.findMany({
    where: { orderId: id },
    orderBy: { attemptNo: 'asc' },
  });

describe('fulfilment pipeline', () => {
  it('success settles escrow into provider float and margin', async () => {
    const { order } = await paidOrder();
    const floatCode = `ASSET:PROVIDER_FLOAT:${fx.primary.code}`;
    const marginBefore = await balance(ctx, 'REVENUE:SERVICE_MARGIN');
    const floatBefore = await balance(ctx, floatCode);
    await jobs(ctx).drainInline();
    expect(await status(order.id)).toBe('SUCCESS');
    expect((await balance(ctx, 'REVENUE:SERVICE_MARGIN')) - marginBefore).toBe(
      PRICE_KOBO - PRIMARY_COST_KOBO,
    );
    // Asset float is debit-normal; a credit (cost consumed) lowers it.
    expect(floatBefore - (await balance(ctx, floatCode))).toBe(PRIMARY_COST_KOBO);
    const [ptx] = await attempts(order.id);
    expect(ptx!.status).toBe('SUCCESS');
    expect(fx.providerA.purchases).toHaveLength(1);
  });

  it('fails over to the backup route only after a definitive failure', async () => {
    const { order } = await paidOrder();
    fx.providerA.purchaseScript.push({ outcome: 'FAILED', message: 'Network down at provider' });
    const marginBefore = await balance(ctx, 'REVENUE:SERVICE_MARGIN');
    await jobs(ctx).drainInline();
    expect(await status(order.id)).toBe('SUCCESS');
    const tx = await attempts(order.id);
    expect(tx.map((t) => t.status)).toEqual(['FAILED', 'SUCCESS']);
    expect(tx[1]!.providerId).toBe(fx.backup.id);
    expect((await balance(ctx, 'REVENUE:SERVICE_MARGIN')) - marginBefore).toBe(
      PRICE_KOBO - BACKUP_COST_KOBO,
    );
  });

  it('a timeout is requeried with the same request id and never re-purchased', async () => {
    const { order } = await paidOrder();
    fx.providerA.purchaseScript.push('throw');
    fx.providerA.requeryScript.push(
      { outcome: 'PENDING' },
      { outcome: 'SUCCESS', providerReference: 'late-ok' },
    );
    await jobs(ctx).drainInline();
    expect(await status(order.id)).toBe('PROCESSING');
    expect((await attempts(order.id))[0]!.status).toBe('UNKNOWN');

    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await status(order.id)).toBe('SUCCESS');
    expect(fx.providerA.purchases).toHaveLength(1);
    expect(fx.providerB.purchases).toHaveLength(0);
    expect(fx.providerA.requeries.map((r) => r.requestId)).toEqual([
      fx.providerA.purchases[0]!.requestId,
      fx.providerA.purchases[0]!.requestId,
    ]);
    const [ptx] = await attempts(order.id);
    expect(ptx!.requeryCount).toBe(2);
    expect(ptx!.providerReference).toBe('late-ok');
  });

  it('requery confirming failure fails over; all routes failing refunds the customer', async () => {
    const { order, wallet } = await paidOrder();
    fx.providerA.purchaseScript.push('throw');
    fx.providerA.requeryScript.push({ outcome: 'FAILED' });
    fx.providerB.purchaseScript.push({ outcome: 'FAILED' });
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await status(order.id)).toBe('REFUNDED');
    const w = await ctx.prisma.ledgerAccount.findUniqueOrThrow({
      where: { id: wallet.ledgerAccountId },
    });
    expect(w.balanceKobo).toBe(PRICE_KOBO);
  });

  it('an outcome that stays unknown goes to REQUIRES_REVIEW after the bounded schedule', async () => {
    const { order } = await paidOrder();
    fx.providerA.purchaseScript.push('throw');
    fx.providerA.requeryScript.push('throw', { outcome: 'PENDING' }, 'throw');
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await status(order.id)).toBe('REQUIRES_REVIEW');
    expect(fx.providerA.requeries).toHaveLength(3);
    expect(fx.providerA.purchases).toHaveLength(1);
    expect(fx.providerB.purchases).toHaveLength(0);
    // Escrow is still held: no money has moved without a confirmed outcome.
    const posted = await ctx.prisma.ledgerTransaction.findMany({
      where: { orderId: order.id },
      select: { kind: true },
    });
    expect(posted.map((p) => p.kind)).toEqual(['order.paid']);
  });

  it('operations can resolve a reviewed order after checking with the provider (step-up required)', async () => {
    const { order } = await paidOrder();
    fx.providerA.purchaseScript.push('throw');
    fx.providerA.requeryScript.push('throw', 'throw', 'throw');
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await status(order.id)).toBe('REQUIRES_REVIEW');

    const ops = await createStaff(ctx, ['OPERATIONS_ADMIN']);
    const support = await createStaff(ctx, ['SUPPORT']);
    await ctx
      .http()
      .post(`/api/v1/admin/orders/${order.id}/resolve`)
      .set(auth(support))
      .send({ outcome: 'SUCCESS', reason: 'Confirmed on provider portal' })
      .expect(403);
    await ctx
      .http()
      .post(`/api/v1/admin/orders/${order.id}/resolve`)
      .set(auth(ops))
      .send({ outcome: 'SUCCESS', reason: 'Confirmed on provider portal' })
      .expect(403);
    await stepUp(ctx, ops);
    const res = await ctx
      .http()
      .post(`/api/v1/admin/orders/${order.id}/resolve`)
      .set(auth(ops))
      .send({ outcome: 'SUCCESS', reason: 'Confirmed on provider portal' });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('SUCCESS');
    expect(
      await ctx.prisma.auditLog.count({ where: { action: 'order.resolve', entityId: order.id } }),
    ).toBe(1);
  });

  it('manual requery from review resumes the pipeline', async () => {
    const { order } = await paidOrder();
    fx.providerA.purchaseScript.push('throw');
    fx.providerA.requeryScript.push('throw', 'throw', 'throw', { outcome: 'SUCCESS' });
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await status(order.id)).toBe('REQUIRES_REVIEW');
    const ops = await createStaff(ctx, ['OPERATIONS_ADMIN']);
    await ctx.http().post(`/api/v1/admin/orders/${order.id}/requery`).set(auth(ops)).expect(200);
    expect(await status(order.id)).toBe('SUCCESS');
  });

  it('a duplicate order.paid job cannot start a second purchase', async () => {
    const { order } = await paidOrder();
    const svc = ctx.app.get(FulfilmentService);
    await Promise.all([svc.start(order.id), svc.start(order.id), svc.start(order.id)]);
    await jobs(ctx).drainInline();
    expect(await ctx.prisma.providerTransaction.count({ where: { orderId: order.id } })).toBe(1);
    expect(await status(order.id)).toBe('SUCCESS');
  });

  it('recovers attempts left PENDING by a crashed worker via requery, not re-purchase', async () => {
    const { order } = await paidOrder();
    // Simulate a crash after the attempt row was written but before the provider answered.
    await ctx.prisma.$transaction(async (tx) => {
      await tx.order.update({ where: { id: order.id }, data: { status: 'PROCESSING' } });
      await tx.orderStatusHistory.create({
        data: { orderId: order.id, fromStatus: 'PAID', toStatus: 'PROCESSING' },
      });
      await tx.providerTransaction.create({
        data: {
          orderId: order.id,
          providerId: fx.primary.id,
          attemptNo: 1,
          requestId: `CRASH${Date.now()}`,
          status: 'PENDING',
          updatedAt: new Date(Date.now() - 10 * 60_000),
        },
      });
    });
    await ctx.prisma
      .$executeRaw`UPDATE provider_transactions SET updated_at = now() - interval '10 minutes' WHERE order_id = ${order.id}::uuid`;
    await ctx.prisma.outboxEvent.updateMany({
      where: { topic: 'order.paid', publishedAt: null },
      data: { publishedAt: new Date() },
    });
    fx.providerA.requeryScript.push({ outcome: 'SUCCESS' });

    await ctx.app.get(FulfilmentService).recoverStalledAttempts();
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await status(order.id)).toBe('SUCCESS');
    expect(fx.providerA.purchases).toHaveLength(0);
    expect(fx.providerA.requeries).toHaveLength(1);
  });

  it('ledger invariants pass after every fulfilment path', async () => {
    const result = await ctx.app.get(ReconciliationService).runLedgerInvariants();
    const items = await ctx.prisma.reconciliationItem.findMany({ where: { runId: result.runId } });
    expect(items).toEqual([]);
  });
});
