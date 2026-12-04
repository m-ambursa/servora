import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PaymentsService } from '../src/modules/payments/payments.service.js';
import { ReconciliationService } from '../src/modules/ledger/reconciliation.service.js';
import { FakePaystack } from './support/fake-paystack.js';
import {
  PRICE_KOBO,
  balance,
  idemKey,
  jobs,
  placeOrder,
  setupAirtime,
} from './support/commerce.js';
import { type TestContext, createCustomer, createTestContext } from './support/test-app.js';

let ctx: TestContext;
let paystack: FakePaystack;
let fx: Awaited<ReturnType<typeof setupAirtime>>;

beforeAll(async () => {
  paystack = new FakePaystack();
  await paystack.start();
  ctx = await createTestContext({
    PAYSTACK_SECRET_KEY: paystack.secret,
    PAYSTACK_BASE_URL: paystack.url,
  });
  fx = await setupAirtime(ctx);
});

afterAll(async () => {
  await ctx.close();
  await paystack.stop();
});

type Customer = Awaited<ReturnType<typeof createCustomer>>;

async function startPayment(c: Customer, orderId: string) {
  const res = await ctx
    .http()
    .post(`/api/v1/orders/${orderId}/pay`)
    .set('X-Forwarded-For', c.ip)
    .set('Idempotency-Key', idemKey())
    .auth(c.accessToken, { type: 'bearer' })
    .send({});
  expect(res.status).toBe(201);
  return res.body as { reference: string; checkoutUrl: string; status: string };
}

function postWebhook(body: string, signature?: string) {
  const req = ctx.http().post('/api/v1/webhooks/paystack').set('Content-Type', 'application/json');
  if (signature !== undefined) req.set('x-paystack-signature', signature);
  return req.send(body);
}

async function verifyAsCustomer(c: Customer, reference: string) {
  return ctx
    .http()
    .get(`/api/v1/payments/${reference}/verify`)
    .set('X-Forwarded-For', c.ip)
    .auth(c.accessToken, { type: 'bearer' });
}

describe('catalogue and order creation', () => {
  it('lists active services publicly and prices server-side', async () => {
    const services = await ctx.http().get('/api/v1/services').expect(200);
    expect(JSON.stringify(services.body)).toContain('AIRTIME');
    const products = await ctx.http().get(`/api/v1/services/${fx.service.id}/products`).expect(200);
    const fixed = (
      products.body.products as Array<{ id: string; price: { unitPriceKobo: string } | null }>
    ).find((p) => p.id === fx.product.id);
    expect(fixed?.price?.unitPriceKobo).toBe(PRICE_KOBO.toString());
  });

  it('creates an order with a server-computed total and ignores client price fields', async () => {
    const c = await createCustomer(ctx);
    const res = await ctx
      .http()
      .post('/api/v1/orders')
      .set('X-Forwarded-For', c.ip)
      .set('Idempotency-Key', idemKey())
      .auth(c.accessToken, { type: 'bearer' })
      .send({ productId: fx.product.id, attributes: { phone: '08031234567' }, totalKobo: '1' });
    expect(res.status).toBe(422); // unknown field rejected outright
    const order = await placeOrder(ctx, c, fx.product.id);
    expect(order.status).toBe('PENDING_PAYMENT');
    expect(order.totalKobo).toBe(PRICE_KOBO.toString());
  });

  it('prices variable-amount products from the amount and enforces min/max', async () => {
    const c = await createCustomer(ctx);
    const ok = await placeOrder(ctx, c, fx.variable.id, { amountKobo: '50000' });
    expect(ok.totalKobo).toBe('49500'); // 1% discount
    const tooSmall = await ctx
      .http()
      .post('/api/v1/orders')
      .set('X-Forwarded-For', c.ip)
      .set('Idempotency-Key', idemKey())
      .auth(c.accessToken, { type: 'bearer' })
      .send({ productId: fx.variable.id, amountKobo: '100', attributes: { phone: '08031234567' } });
    expect(tooSmall.status).toBe(422);
  });

  it('refuses services without a registered fulfilment provider', async () => {
    const c = await createCustomer(ctx);
    const data = await ctx.prisma.service.update({
      where: { code: 'DATA' },
      data: { isActive: true },
    });
    const p = await ctx.prisma.serviceProduct.create({
      data: { serviceId: data.id, code: 'DATA_NO_PROVIDER', name: 'x', faceValueKobo: 10_000n },
    });
    await ctx.prisma.servicePricing.create({
      data: {
        productId: p.id,
        audience: 'CUSTOMER',
        mode: 'FIXED',
        priceKobo: 10_000n,
        effectiveFrom: new Date(Date.now() - 1000),
      },
    });
    const res = await ctx
      .http()
      .post('/api/v1/orders')
      .set('X-Forwarded-For', c.ip)
      .set('Idempotency-Key', idemKey())
      .auth(c.accessToken, { type: 'bearer' })
      .send({ productId: p.id, attributes: {} });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('SERVICE_UNAVAILABLE');
  });
});

describe('scenario 1: successful payment', () => {
  it('verifies with the gateway, posts escrow, marks PAID and enqueues fulfilment exactly once', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    expect(pay.checkoutUrl).toContain(pay.reference);

    // Starting payment again returns the same open payment (no duplicate checkout).
    const again = await startPayment(c, order.id);
    expect(again.reference).toBe(pay.reference);

    const escrowBefore = await balance(ctx, 'LIABILITY:ORDER_ESCROW');
    paystack.pay(pay.reference);
    // Webhook and customer redirect race; both trigger verification.
    const body = paystack.chargeSuccessEvent(pay.reference);
    await postWebhook(body, paystack.sign(body)).expect(200);
    const [v1, v2] = await Promise.all([
      verifyAsCustomer(c, pay.reference),
      verifyAsCustomer(c, pay.reference),
    ]);
    expect(v1.body.status).toBe('SUCCESS');
    expect(v2.body.status).toBe('SUCCESS');
    await jobs(ctx).drainInline({ maxRounds: 1 });

    const fulfilmentJobs = await ctx.prisma.outboxEvent.count({
      where: { topic: 'order.paid', payload: { path: ['orderId'], equals: order.id } },
    });
    expect(fulfilmentJobs).toBe(1);
    const postings = await ctx.prisma.ledgerTransaction.count({
      where: { orderId: order.id, kind: 'order.paid' },
    });
    expect(postings).toBe(1);
    expect((await balance(ctx, 'LIABILITY:ORDER_ESCROW')) - escrowBefore).toBe(0n); // fulfilled in the same drain → escrow released
    const final = await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(final.status).toBe('SUCCESS');
    expect(
      fx.providerA.purchases.filter(
        (p) =>
          /^\d{12}S/.test(p.requestId) &&
          p.requestId.includes(order.orderNumber.replace('SVR-', 'S')),
      ),
    ).toHaveLength(1);
  });
});

describe('scenario 2: failed or abandoned payment', () => {
  it('keeps the order PENDING_PAYMENT, posts nothing, and the sweeper cancels it on expiry', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    paystack.pay(pay.reference, { status: 'failed' });
    const v = await verifyAsCustomer(c, pay.reference);
    expect(v.body.status).toBe('FAILED');
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PENDING_PAYMENT',
    );
    expect(await ctx.prisma.ledgerTransaction.count({ where: { orderId: order.id } })).toBe(0);

    await ctx.prisma.order.update({
      where: { id: order.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const result = await ctx.app.get(PaymentsService).sweep();
    expect(result.cancelled).toBeGreaterThanOrEqual(1);
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'CANCELLED',
    );
    expect(await ctx.prisma.ledgerTransaction.count({ where: { orderId: order.id } })).toBe(0);
  });

  it('an unpaid checkout verifies as ABANDONED and can still succeed later', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    expect((await verifyAsCustomer(c, pay.reference)).body.status).toBe('ABANDONED');
    paystack.pay(pay.reference);
    expect((await verifyAsCustomer(c, pay.reference)).body.status).toBe('SUCCESS');
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PAID',
    );
  });
});

describe('scenario 3: duplicate webhooks', () => {
  it('applies a payment once for redelivered and differently-identified events', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    paystack.pay(pay.reference);
    const body = paystack.chargeSuccessEvent(pay.reference);
    const first = await postWebhook(body, paystack.sign(body)).expect(200);
    expect(first.body.duplicate).toBeUndefined();
    const dup = await postWebhook(body, paystack.sign(body)).expect(200);
    expect(dup.body.duplicate).toBe(true);
    // Same reference, different event id (e.g. a different event type for the same charge).
    const other = JSON.stringify({
      event: 'charge.dispute.create',
      data: { id: 42, reference: pay.reference },
    });
    await postWebhook(other, paystack.sign(other)).expect(200);

    await jobs(ctx).drainInline({ maxRounds: 1 });
    expect(
      await ctx.prisma.webhookEvent.count({
        where: {
          source: 'PAYSTACK',
          payload: { path: ['data', 'reference'], equals: pay.reference },
        },
      }),
    ).toBe(2);
    expect(
      await ctx.prisma.ledgerTransaction.count({
        where: { orderId: order.id, kind: 'order.paid' },
      }),
    ).toBe(1);
    expect(
      await ctx.prisma.paymentRecord.count({ where: { orderId: order.id, status: 'SUCCESS' } }),
    ).toBe(1);
  });
});

describe('webhook security and amount checks', () => {
  it('rejects missing, invalid and tampered signatures without storing them', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    paystack.pay(pay.reference);
    const body = paystack.chargeSuccessEvent(pay.reference);
    const before = await ctx.prisma.webhookEvent.count();
    await postWebhook(body).expect(401);
    await postWebhook(body, 'f'.repeat(128)).expect(401);
    const tampered = body.replace(`"amount":${PRICE_KOBO}`, '"amount":1');
    await postWebhook(tampered, paystack.sign(body)).expect(401);
    expect(await ctx.prisma.webhookEvent.count()).toBe(before);
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PENDING_PAYMENT',
    );
  });

  it('records a signed webhook for a reference we never issued once, without retrying', async () => {
    const reference = `UNKNOWN-${Date.now()}`;
    const body = JSON.stringify({
      event: 'charge.success',
      data: { id: 990001, reference, amount: 50_000, currency: 'NGN', status: 'success' },
    });
    await postWebhook(body, paystack.sign(body)).expect(200);
    await jobs(ctx).drainInline({ maxRounds: 2 });
    const event = await ctx.prisma.webhookEvent.findFirstOrThrow({
      where: { externalEventId: { contains: reference } },
    });
    expect(event.processedAt).not.toBeNull();
    expect(event.error).toBe('unknown payment reference');
    expect(await ctx.prisma.paymentRecord.count({ where: { reference } })).toBe(0);
  });

  it('a frontend "success" redirect alone never marks an order paid', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    // Customer lands on the callback page claiming success, but the gateway says otherwise.
    const v = await verifyAsCustomer(c, pay.reference);
    expect(v.body.status).not.toBe('SUCCESS');
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PENDING_PAYMENT',
    );
  });

  it('flags underpayment for review and raises a refund instead of fulfilling', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    paystack.pay(pay.reference, { amountKobo: PRICE_KOBO - 1n });
    const v = await verifyAsCustomer(c, pay.reference);
    expect(v.body.status).toBe('REQUIRES_REVIEW');
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PENDING_PAYMENT',
    );
    const refund = await ctx.prisma.refund.findFirstOrThrow({ where: { orderId: order.id } });
    expect(refund.source).toBe('REFUNDS_PAYABLE');
    expect(refund.amountKobo).toBe(PRICE_KOBO - 1n);
  });

  it('accepts overpayment and refunds the excess', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    paystack.pay(pay.reference, { amountKobo: PRICE_KOBO + 5_000n });
    expect((await verifyAsCustomer(c, pay.reference)).body.status).toBe('SUCCESS');
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'PAID',
    );
    const refund = await ctx.prisma.refund.findFirstOrThrow({ where: { orderId: order.id } });
    expect(refund.amountKobo).toBe(5_000n);
    expect(refund.status).toBe('APPROVED'); // system refund under the auto-approve limit
  });

  it('never posts a payment in an unexpected currency', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    paystack.pay(pay.reference, { currency: 'USD' });
    expect((await verifyAsCustomer(c, pay.reference)).body.status).toBe('REQUIRES_REVIEW');
    expect(await ctx.prisma.ledgerTransaction.count({ where: { orderId: order.id } })).toBe(0);
  });

  it('refunds a payment that arrives after the order was cancelled', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    await ctx
      .http()
      .post(`/api/v1/orders/${order.id}/cancel`)
      .set('X-Forwarded-For', c.ip)
      .auth(c.accessToken, { type: 'bearer' })
      .expect(200);
    paystack.pay(pay.reference);
    expect((await verifyAsCustomer(c, pay.reference)).body.status).toBe('REQUIRES_REVIEW');
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'CANCELLED',
    );
    expect(
      (await ctx.prisma.refund.findFirstOrThrow({ where: { orderId: order.id } })).amountKobo,
    ).toBe(PRICE_KOBO);
  });

  it('does not change anything when the gateway is unreachable', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const pay = await startPayment(c, order.id);
    paystack.pay(pay.reference);
    paystack.verifyDown = true;
    try {
      const v = await verifyAsCustomer(c, pay.reference);
      expect(v.status).toBe(202);
      expect(v.body.code).toBe('PAYMENT_VERIFICATION_UNAVAILABLE');
      expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
        'PENDING_PAYMENT',
      );
    } finally {
      paystack.verifyDown = false;
    }
  });

  it('other customers cannot verify or pay my order', async () => {
    const a = await createCustomer(ctx);
    const b = await createCustomer(ctx);
    const order = await placeOrder(ctx, a, fx.product.id);
    const pay = await startPayment(a, order.id);
    expect((await verifyAsCustomer(b, pay.reference)).status).toBe(404);
    const res = await ctx
      .http()
      .post(`/api/v1/orders/${order.id}/pay`)
      .set('X-Forwarded-For', b.ip)
      .set('Idempotency-Key', idemKey())
      .auth(b.accessToken, { type: 'bearer' })
      .send({});
    expect(res.status).toBe(404);
  });

  it('ledger invariants hold after all payment scenarios', async () => {
    await jobs(ctx).drainInline();
    const result = await ctx.app.get(ReconciliationService).runLedgerInvariants();
    const items = await ctx.prisma.reconciliationItem.findMany({ where: { runId: result.runId } });
    expect(items).toEqual([]);
    expect(result.status).toBe('PASSED');
  });
});

describe('unconfigured gateway', () => {
  it('returns 503 instead of pretending to take payment', async () => {
    const c = await createCustomer(ctx);
    const order = await placeOrder(ctx, c, fx.product.id);
    const res = await ctx
      .http()
      .post(`/api/v1/orders/${order.id}/pay`)
      .set('X-Forwarded-For', c.ip)
      .set('Idempotency-Key', idemKey())
      .auth(c.accessToken, { type: 'bearer' })
      .send({ gateway: 'MONNIFY' });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('PAYMENT_GATEWAY_NOT_CONFIGURED');
  });
});
