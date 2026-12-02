import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReconciliationService } from '../src/modules/ledger/reconciliation.service.js';
import { FakePaystack } from './support/fake-paystack.js';
import {
  PRICE_KOBO,
  balance,
  idemKey,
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
let paystack: FakePaystack;
let fx: Awaited<ReturnType<typeof setupAirtime>>;
type Customer = Awaited<ReturnType<typeof createCustomer>>;
type Staff = Awaited<ReturnType<typeof createStaff>>;

beforeAll(async () => {
  paystack = new FakePaystack();
  await paystack.start();
  ctx = await createTestContext({
    PAYSTACK_SECRET_KEY: paystack.secret,
    PAYSTACK_BASE_URL: paystack.url,
  });
  fx = await setupAirtime(ctx);
  await setSetting(ctx, 'wallets.customer.enabled', true);
});

afterAll(async () => {
  await ctx.close();
  await paystack.stop();
});

const auth = (c: { accessToken: string; ip: string }) => ({
  Authorization: `Bearer ${c.accessToken}`,
  'X-Forwarded-For': c.ip,
});

async function setPin(c: Customer, pin = '2580') {
  await ctx
    .http()
    .post('/api/v1/wallet/pin')
    .set(auth(c))
    .send({ pin, password: PASSWORD })
    .expect(204);
}

/** Funds a wallet through the real flow: gateway checkout → fake Paystack success → verify. */
async function fundWallet(c: Customer, amountKobo: bigint) {
  const init = await ctx
    .http()
    .post('/api/v1/wallet/fund')
    .set(auth(c))
    .set('Idempotency-Key', idemKey())
    .send({ amountKobo: amountKobo.toString() });
  expect(init.status).toBe(201);
  paystack.pay(init.body.reference);
  const v = await ctx.http().get(`/api/v1/payments/${init.body.reference}/verify`).set(auth(c));
  expect(v.body.status).toBe('SUCCESS');
}

async function walletBalance(c: Customer): Promise<bigint> {
  const res = await ctx.http().get('/api/v1/wallet').set(auth(c)).expect(200);
  return BigInt(res.body.balanceKobo);
}

function payWithWallet(c: Customer, orderId: string, pin = '2580', key = idemKey()) {
  return ctx
    .http()
    .post(`/api/v1/orders/${orderId}/pay-with-wallet`)
    .set(auth(c))
    .set('Idempotency-Key', key)
    .send({ pin });
}

describe('scenario 4: idempotent order creation', () => {
  it('sequential retries with the same key return the same order', async () => {
    const c = await createCustomer(ctx);
    const key = idemKey();
    const send = () =>
      ctx
        .http()
        .post('/api/v1/orders')
        .set(auth(c))
        .set('Idempotency-Key', key)
        .send({ productId: fx.product.id, attributes: { phone: '08031234567' } });
    const a = await send();
    const b = await send();
    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(b.headers['idempotent-replayed']).toBe('true');
    expect(b.body.id).toBe(a.body.id);
    expect(await ctx.prisma.order.count({ where: { userId: c.userId } })).toBe(1);
  });

  it('concurrent submissions with the same key create exactly one order', async () => {
    const c = await createCustomer(ctx);
    const key = idemKey();
    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        ctx
          .http()
          .post('/api/v1/orders')
          .set(auth(c))
          .set('Idempotency-Key', key)
          .send({ productId: fx.product.id, attributes: { phone: '08031234567' } }),
      ),
    );
    for (const r of results) expect([201, 409]).toContain(r.status);
    expect(results.some((r) => r.status === 201)).toBe(true);
    expect(await ctx.prisma.order.count({ where: { userId: c.userId } })).toBe(1);
  });

  it('rejects reuse of a key with a different body, and requests without a key', async () => {
    const c = await createCustomer(ctx);
    const key = idemKey();
    await ctx
      .http()
      .post('/api/v1/orders')
      .set(auth(c))
      .set('Idempotency-Key', key)
      .send({ productId: fx.product.id, attributes: { phone: '08031234567' } })
      .expect(201);
    const reused = await ctx
      .http()
      .post('/api/v1/orders')
      .set(auth(c))
      .set('Idempotency-Key', key)
      .send({ productId: fx.product.id, attributes: { phone: '08039999999' } });
    expect(reused.status).toBe(422);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    const missing = await ctx
      .http()
      .post('/api/v1/orders')
      .set(auth(c))
      .send({ productId: fx.product.id, attributes: { phone: '08031234567' } });
    expect(missing.status).toBe(400);
    expect(missing.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('keys are scoped per user', async () => {
    const a = await createCustomer(ctx);
    const b = await createCustomer(ctx);
    const key = idemKey();
    const ra = await ctx
      .http()
      .post('/api/v1/orders')
      .set(auth(a))
      .set('Idempotency-Key', key)
      .send({ productId: fx.product.id, attributes: { phone: '08031234567' } });
    const rb = await ctx
      .http()
      .post('/api/v1/orders')
      .set(auth(b))
      .set('Idempotency-Key', key)
      .send({ productId: fx.product.id, attributes: { phone: '08031234567' } });
    expect(ra.body.id).not.toBe(rb.body.id);
  });
});

describe('wallet funding and PIN', () => {
  it('is unavailable while customer wallets are disabled', async () => {
    await setSetting(ctx, 'wallets.customer.enabled', false);
    try {
      const c = await createCustomer(ctx);
      const res = await ctx
        .http()
        .post('/api/v1/wallet/fund')
        .set(auth(c))
        .set('Idempotency-Key', idemKey())
        .send({ amountKobo: '100000' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('WALLET_DISABLED');
    } finally {
      await setSetting(ctx, 'wallets.customer.enabled', true);
    }
  });

  it('credits the wallet only after gateway verification', async () => {
    const c = await createCustomer(ctx);
    const init = await ctx
      .http()
      .post('/api/v1/wallet/fund')
      .set(auth(c))
      .set('Idempotency-Key', idemKey())
      .send({ amountKobo: '250000' });
    expect(await walletBalance(c)).toBe(0n);
    paystack.pay(init.body.reference);
    await ctx.http().get(`/api/v1/payments/${init.body.reference}/verify`).set(auth(c)).expect(200);
    await ctx.http().get(`/api/v1/payments/${init.body.reference}/verify`).set(auth(c)).expect(200);
    expect(await walletBalance(c)).toBe(250_000n);
    const history = await ctx.http().get('/api/v1/wallet/transactions').set(auth(c)).expect(200);
    expect(history.body.data).toHaveLength(1);
    expect(history.body.data[0].direction).toBe('IN');
  });

  it('requires the account password to set a PIN and rejects trivial PINs', async () => {
    const c = await createCustomer(ctx);
    await ctx
      .http()
      .post('/api/v1/wallet/pin')
      .set(auth(c))
      .send({ pin: '2580', password: 'wrong-password-1' })
      .expect(401);
    await ctx
      .http()
      .post('/api/v1/wallet/pin')
      .set(auth(c))
      .send({ pin: '1111', password: PASSWORD })
      .expect(422);
    await setPin(c);
    expect((await ctx.http().get('/api/v1/wallet').set(auth(c))).body.hasPin).toBe(true);
  });

  it('locks wallet payments after repeated wrong PINs', async () => {
    const c = await createCustomer(ctx);
    await setPin(c);
    await fundWallet(c, 500_000n);
    const order = await placeOrder(ctx, c, fx.product.id);
    for (let i = 0; i < 4; i += 1)
      expect((await payWithWallet(c, order.id, '9999')).status).toBe(401);
    const fifth = await payWithWallet(c, order.id, '9999');
    expect(fifth.status).toBe(423);
    const correctButLocked = await payWithWallet(c, order.id, '2580');
    expect(correctButLocked.body.code).toBe('PIN_LOCKED');
    expect(await walletBalance(c)).toBe(500_000n);
  });
});

describe('scenario 7: insufficient wallet balance', () => {
  it('returns 422 and posts nothing', async () => {
    const c = await createCustomer(ctx);
    await setPin(c);
    await fundWallet(c, PRICE_KOBO - 1n);
    const order = await placeOrder(ctx, c, fx.product.id);
    const entriesBefore = await ctx.prisma.ledgerEntry.count();
    const res = await payWithWallet(c, order.id);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('INSUFFICIENT_BALANCE');
    expect(await ctx.prisma.ledgerEntry.count()).toBe(entriesBefore);
    expect(await ctx.prisma.paymentRecord.count({ where: { orderId: order.id } })).toBe(0);
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PENDING_PAYMENT',
    );
    expect(await walletBalance(c)).toBe(PRICE_KOBO - 1n);
  });
});

describe('scenario 8: concurrent wallet debits', () => {
  it('50 concurrent purchases settle to an exact, never-negative balance', async () => {
    const c = await createCustomer(ctx);
    await setPin(c);
    const affordable = 30;
    await fundWallet(c, PRICE_KOBO * BigInt(affordable) + 12_345n);
    const orders = [];
    for (let i = 0; i < 50; i += 1) orders.push(await placeOrder(ctx, c, fx.product.id));

    const results = await Promise.all(orders.map((o) => payWithWallet(c, o.id)));
    const ok = results.filter((r) => r.status === 200).length;
    const insufficient = results.filter((r) => r.body.code === 'INSUFFICIENT_BALANCE').length;
    expect(ok).toBe(affordable);
    expect(insufficient).toBe(50 - affordable);

    expect(await walletBalance(c)).toBe(12_345n);
    const wallet = await ctx.prisma.wallet.findFirstOrThrow({ where: { userId: c.userId } });
    const negative = await ctx.prisma.ledgerEntry.count({
      where: { accountId: wallet.ledgerAccountId, balanceAfterKobo: { lt: 0n } },
    });
    expect(negative).toBe(0);
    expect(await ctx.prisma.order.count({ where: { userId: c.userId, status: 'PAID' } })).toBe(
      affordable,
    );
  });
});

describe('scenario 6: refunds', () => {
  let finance: Staff;
  let finance2: Staff;
  let support: Staff;

  beforeAll(async () => {
    finance = await createStaff(ctx, ['FINANCE_ADMIN']);
    finance2 = await createStaff(ctx, ['FINANCE_ADMIN']);
    support = await createStaff(ctx, ['SUPPORT']);
  });

  it('failed fulfilment of a wallet-paid order refunds to the wallet automatically', async () => {
    await jobs(ctx).drainInline(); // settle earlier scenarios' queued fulfilment first
    const c = await createCustomer(ctx);
    await setPin(c);
    await fundWallet(c, PRICE_KOBO);
    const order = await placeOrder(ctx, c, fx.product.id);
    await payWithWallet(c, order.id).expect(200);
    expect(await walletBalance(c)).toBe(0n);
    fx.providerA.purchaseScript.push({ outcome: 'FAILED', message: 'Invalid number' });
    fx.providerB.purchaseScript.push({ outcome: 'FAILED', message: 'Invalid number' });
    await jobs(ctx).drainInline();

    const final = await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(final.status).toBe('REFUNDED');
    expect(await walletBalance(c)).toBe(PRICE_KOBO);
    const refunds = await ctx.prisma.refund.findMany({ where: { orderId: order.id } });
    expect(refunds).toHaveLength(1);
    expect(refunds[0]!.destination).toBe('WALLET');
  });

  it('staff refund to original method needs a second approver and settles via the gateway', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const init = await ctx
      .http()
      .post(`/api/v1/orders/${order.id}/pay`)
      .set(auth(c))
      .set('Idempotency-Key', idemKey())
      .send({});
    paystack.pay(init.body.reference);
    await ctx.http().get(`/api/v1/payments/${init.body.reference}/verify`).set(auth(c)).expect(200);
    // Not yet fulfilled (job not run): an operator decides to refund instead.
    // Support may request; finance approves (not the same person).
    const req = await ctx.http().post('/api/v1/admin/refunds').set(auth(support)).send({
      orderId: order.id,
      destination: 'ORIGINAL_METHOD',
      reason: 'Customer did not receive airtime',
    });
    expect(req.status).toBe(201);
    expect(req.body.status).toBe('PENDING_APPROVAL');

    // Over-refund attempt is blocked by the cumulative cap.
    const second = await ctx
      .http()
      .post('/api/v1/admin/refunds')
      .set(auth(finance))
      .send({ orderId: order.id, reason: 'Duplicate refund attempt here' });
    expect(second.status).toBe(422);
    expect(second.body.code).toBe('REFUND_EXCEEDS_PAID');

    // Approval requires step-up.
    await ctx
      .http()
      .post(`/api/v1/admin/refunds/${req.body.id}/approve`)
      .set(auth(finance))
      .send({})
      .expect(403);
    await stepUp(ctx, finance);
    await ctx
      .http()
      .post(`/api/v1/admin/refunds/${req.body.id}/approve`)
      .set(auth(finance))
      .send({})
      .expect(200);

    paystack.refundMode = 'pending';
    await jobs(ctx).drainInline();
    let refund = await ctx.prisma.refund.findUniqueOrThrow({ where: { id: req.body.id } });
    expect(refund.status).toBe('PROCESSING');
    expect(await balance(ctx, 'LIABILITY:REFUNDS_PAYABLE')).toBeGreaterThanOrEqual(PRICE_KOBO);

    // Gateway completes the refund; the status check (scheduled) picks it up.
    paystack.refunds.at(-1)!.status = 'processed';
    await jobs(ctx).drainInline({ asOf: new Date(Date.now() + 3_600_000) });
    refund = await ctx.prisma.refund.findUniqueOrThrow({ where: { id: req.body.id } });
    expect(refund.status).toBe('COMPLETED');
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'REFUNDED',
    );
    paystack.refundMode = 'processed';
  });

  it('a requester cannot approve their own refund', async () => {
    const c = await createCustomer(ctx);
    await setPin(c);
    await fundWallet(c, PRICE_KOBO);
    const order = await placeOrder(ctx, c, fx.product.id);
    await payWithWallet(c, order.id).expect(200);
    const req = await ctx
      .http()
      .post('/api/v1/admin/refunds')
      .set(auth(finance2))
      .send({ orderId: order.id, reason: 'Testing self approval guard' });
    expect(req.status).toBe(201);
    await stepUp(ctx, finance2);
    const self = await ctx
      .http()
      .post(`/api/v1/admin/refunds/${req.body.id}/approve`)
      .set(auth(finance2))
      .send({});
    expect(self.status).toBe(403);
    expect(self.body.code).toBe('APPROVAL_SELF_APPROVAL');
    // Support cannot approve at all.
    await ctx
      .http()
      .post(`/api/v1/admin/refunds/${req.body.id}/approve`)
      .set(auth(support))
      .send({})
      .expect(403);
  });

  it('ledger stays balanced and invariants pass', async () => {
    await jobs(ctx).drainInline();
    const result = await ctx.app.get(ReconciliationService).runLedgerInvariants();
    const items = await ctx.prisma.reconciliationItem.findMany({ where: { runId: result.runId } });
    expect(items).toEqual([]);
  });
});

describe('wallet adjustments (maker–checker)', () => {
  it('a credit needs a second approver and is posted against the adjustments account', async () => {
    const c = await createCustomer(ctx);
    await fundWallet(c, 10_000n);
    const wallet = await ctx.prisma.wallet.findFirstOrThrow({ where: { userId: c.userId } });
    const maker = await createStaff(ctx, ['FINANCE_ADMIN']);
    const checker = await createStaff(ctx, ['FINANCE_ADMIN']);
    await stepUp(ctx, maker);
    const req = await ctx
      .http()
      .post(`/api/v1/admin/wallets/${wallet.id}/adjustments`)
      .set(auth(maker))
      .send({ direction: 'CREDIT', amountKobo: '5000', reason: 'Goodwill credit for delay' });
    expect(req.status).toBe(202);
    expect(req.body.status).toBe('PENDING_APPROVAL');
    expect(await walletBalance(c)).toBe(10_000n);

    await ctx
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalId}/approve`)
      .set(auth(maker))
      .send({})
      .expect(403);
    await stepUp(ctx, checker);
    await ctx
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalId}/approve`)
      .set(auth(checker))
      .send({})
      .expect(200);
    expect(await walletBalance(c)).toBe(15_000n);
    // Approving twice is rejected.
    const again = await ctx
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalId}/approve`)
      .set(auth(checker))
      .send({});
    expect(again.body.code).toBe('APPROVAL_NOT_PENDING');

    // A debit beyond the balance fails at approval and leaves the request pending.
    await stepUp(ctx, maker);
    const debit = await ctx
      .http()
      .post(`/api/v1/admin/wallets/${wallet.id}/adjustments`)
      .set(auth(maker))
      .send({ direction: 'DEBIT', amountKobo: '999999', reason: 'Correction beyond balance' });
    const fail = await ctx
      .http()
      .post(`/api/v1/admin/approvals/${debit.body.approvalId}/approve`)
      .set(auth(checker))
      .send({});
    expect(fail.body.code).toBe('INSUFFICIENT_BALANCE');
    expect(await walletBalance(c)).toBe(15_000n);
  });
});
