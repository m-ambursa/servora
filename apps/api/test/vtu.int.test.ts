import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { ReconciliationService } from '../src/modules/ledger/reconciliation.service.js';
import { WalletService } from '../src/modules/wallets/wallet.service.js';
import { balance, idemKey, jobs, setSetting } from './support/commerce.js';
import { FakeVtpass } from './support/fake-vtpass.js';
import {
  PASSWORD,
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
  stepUp,
} from './support/test-app.js';

let ctx: TestContext;
const vtpass = new FakeVtpass();
type Staff = Awaited<ReturnType<typeof createStaff>>;
type Customer = Awaited<ReturnType<typeof createCustomer>>;
let maker: Staff;
let checker: Staff;
let providerId: string;
const products: Record<string, string> = {};
const LATER = () => new Date(Date.now() + 24 * 3_600_000);
const FLOAT = 'ASSET:PROVIDER_FLOAT:VTPASS';

const auth = (u: { accessToken: string; ip: string }) => ({
  Authorization: `Bearer ${u.accessToken}`,
  'X-Forwarded-For': u.ip,
});

async function approve(approvalId: string) {
  await stepUp(ctx, checker);
  await ctx
    .http()
    .post(`/api/v1/admin/approvals/${approvalId}/approve`)
    .set(auth(checker))
    .send({ note: 'checked' })
    .expect(200);
}

async function bulkPrice(body: Record<string, unknown>) {
  const res = await ctx
    .http()
    .post('/api/v1/admin/catalogue/pricing/bulk')
    .set(auth(maker))
    .send({ reason: 'Launch pricing', ...body });
  expect(res.status).toBe(202);
  await approve(res.body.approvalId);
  return res.body as { matchingProducts: number };
}

/** A customer with a PIN and ₦100,000 in their wallet. */
async function fundedCustomer(): Promise<Customer> {
  const customer = await createCustomer(ctx);
  await ctx
    .http()
    .post('/api/v1/wallet/pin')
    .set(auth(customer))
    .send({ pin: '2580', password: PASSWORD })
    .expect(204);
  await ctx.prisma.$transaction(async (tx) => {
    const w = await ctx.app.get(WalletService).getOrCreate(tx, customer.userId, 'CUSTOMER');
    await ctx.app.get(LedgerService).post(tx, {
      kind: 'test.funding',
      idempotencyKey: `test-funding-${w.id}`,
      description: 'test funding',
      entries: [
        { accountCode: 'EQUITY:OWNER_CAPITAL', direction: 'DEBIT', amountKobo: 10_000_000n },
        { accountId: w.ledgerAccountId, direction: 'CREDIT', amountKobo: 10_000_000n },
      ],
    });
  });
  return customer;
}

function order(customer: Customer, body: Record<string, unknown>) {
  return ctx
    .http()
    .post('/api/v1/orders')
    .set(auth(customer))
    .set('Idempotency-Key', idemKey())
    .send(body);
}

async function paidOrder(customer: Customer, body: Record<string, unknown>) {
  const res = await order(customer, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await ctx
    .http()
    .post(`/api/v1/orders/${res.body.id}/pay-with-wallet`)
    .set(auth(customer))
    .set('Idempotency-Key', `pay-${res.body.id}`)
    .send({ pin: '2580' })
    .expect(200);
  return res.body as {
    id: string;
    orderNumber: string;
    totalKobo: string;
    beneficiary: Record<string, string>;
  };
}

function verify(customer: Customer, productId: string, identifier: string) {
  return ctx
    .http()
    .post('/api/v1/services/verify-customer')
    .set(auth(customer))
    .send({ productId, identifier });
}

const statusOf = async (id: string) =>
  (await ctx.prisma.order.findUniqueOrThrow({ where: { id } })).status;
const attempts = (orderId: string) =>
  ctx.prisma.providerTransaction.findMany({ where: { orderId }, orderBy: { attemptNo: 'asc' } });

beforeAll(async () => {
  await vtpass.start();
  ctx = await createTestContext({ ...vtpass.env(), REQUERY_SCHEDULE_SECONDS: '30,60,120' });
  await setSetting(ctx, 'wallets.customer.enabled', true);
  await ctx.prisma.service.updateMany({
    where: { code: { in: ['AIRTIME', 'DATA', 'ELECTRICITY', 'CABLE_TV'] } },
    data: { isActive: true },
  });
  maker = await createStaff(ctx, ['SUPER_ADMIN']);
  checker = await createStaff(ctx, ['SUPER_ADMIN']);
  // Registered at boot from configuration, but DISABLED until staff enable it.
  const row = await ctx.prisma.serviceProvider.findUniqueOrThrow({ where: { code: 'VTPASS' } });
  expect(row.status).toBe('DISABLED');
  providerId = row.id;
  await stepUp(ctx, maker);
  await ctx
    .http()
    .post(`/api/v1/admin/catalogue/providers/${providerId}/status`)
    .set(auth(maker))
    .send({ status: 'ACTIVE', reason: 'Float funded, sandbox checks passed' })
    .expect(200);
});

afterAll(async () => {
  await ctx.close();
  await vtpass.stop();
});

describe('catalogue sync and bulk pricing', () => {
  it('syncs VTpass products; unpriced products stay hidden until pricing is approved', async () => {
    const res = await ctx
      .http()
      .post('/api/v1/admin/providers/catalogue-sync')
      .set(auth(maker))
      .expect(200);
    const [summary] = res.body.results;
    expect(summary.provider).toBe('VTPASS');
    expect(summary.productsCreated).toBeGreaterThan(30);
    for (const p of await ctx.prisma.serviceProduct.findMany({ select: { id: true, code: true } }))
      products[p.code] = p.id;
    expect(products.DATA_MTN_MTN_1GB_500).toBeDefined();
    expect(products.ELECTRICITY_IKEDC_PREPAID).toBeDefined();
    expect(products.CABLE_DSTV_RENEW).toBeDefined();
    expect(products.CABLE_DSTV_DSTV_PADI).toBeDefined();
    const route = await ctx.prisma.productProviderRoute.findFirstOrThrow({
      where: { productId: products.DATA_MTN_MTN_1GB_500 },
    });
    expect(route).toMatchObject({ providerProductCode: 'mtn-data|mtn-1gb-500', costBps: 0 });

    const data = await ctx.prisma.service.findUniqueOrThrow({ where: { code: 'DATA' } });
    const hidden = await ctx.http().get(`/api/v1/services/${data.id}/products`).expect(200);
    expect(hidden.body.products).toHaveLength(0);

    const bulk = await bulkPrice({
      serviceId: data.id,
      networkOrBiller: 'MTN',
      audience: 'CUSTOMER',
      mode: 'MARKUP_BPS',
      bps: 0,
    });
    expect(bulk.matchingProducts).toBe(2);
    const shown = await ctx.http().get(`/api/v1/services/${data.id}/products`).expect(200);
    expect(shown.body.products.map((p: { code: string }) => p.code).sort()).toEqual([
      'DATA_MTN_MTN_10GB_3000',
      'DATA_MTN_MTN_1GB_500',
    ]);

    for (const [code, body] of [
      ['AIRTIME', { networkOrBiller: 'MTN', mode: 'DISCOUNT_BPS', bps: 100 }],
      ['ELECTRICITY', { networkOrBiller: 'IKEDC', mode: 'DISCOUNT_BPS', bps: 0, feeKobo: '10000' }],
      ['CABLE_TV', { networkOrBiller: 'DSTV', mode: 'MARKUP_BPS', bps: 0 }],
    ] as const) {
      const s = await ctx.prisma.service.findUniqueOrThrow({ where: { code } });
      await bulkPrice({ serviceId: s.id, audience: 'CUSTOMER', ...body });
    }
  });

  it('a re-sync keeps admin overrides, applies provider repricing and retires dropped plans', async () => {
    await ctx
      .http()
      .patch(`/api/v1/admin/catalogue/products/${products.DATA_MTN_MTN_10GB_3000}`)
      .set(auth(maker))
      .send({ name: 'MTN 10GB Monthly (promo)' })
      .expect(200);
    vtpass.dataPlans = [
      { variation_code: 'mtn-1gb-500', name: 'MTN 1GB - 1 day', variation_amount: '550.00' },
      { variation_code: 'mtn-10gb-3000', name: 'MTN 10GB - 30 days', variation_amount: '3000.00' },
    ];
    const res = await ctx
      .http()
      .post('/api/v1/admin/providers/catalogue-sync')
      .set(auth(maker))
      .expect(200);
    expect(res.body.results[0].faceValueChanged).toEqual([
      { code: 'DATA_MTN_MTN_1GB_500', fromKobo: '50000', toKobo: '55000' },
    ]);
    const renamed = await ctx.prisma.serviceProduct.findUniqueOrThrow({
      where: { id: products.DATA_MTN_MTN_10GB_3000 },
    });
    expect(renamed.name).toBe('MTN 10GB Monthly (promo)');

    // Restore the original plan list; a plan VTpass stops listing is deactivated.
    vtpass.dataPlans = [
      { variation_code: 'mtn-1gb-500', name: 'MTN 1GB - 1 day', variation_amount: '500.00' },
    ];
    const again = await ctx
      .http()
      .post('/api/v1/admin/providers/catalogue-sync')
      .set(auth(maker))
      .expect(200);
    expect(again.body.results[0]).toMatchObject({ routesDeactivated: 1, productsDeactivated: 1 });
    expect(
      (
        await ctx.prisma.serviceProduct.findUniqueOrThrow({
          where: { id: products.DATA_MTN_MTN_10GB_3000 },
        })
      ).isActive,
    ).toBe(false);
  });
});

describe('buying through VTpass', () => {
  it('data: delivered, settled at the cost VTpass actually charged', async () => {
    const customer = await fundedCustomer();
    const floatBefore = await balance(ctx, FLOAT);
    const marginBefore = await balance(ctx, 'REVENUE:SERVICE_MARGIN');
    const o = await paidOrder(customer, {
      productId: products.DATA_MTN_MTN_1GB_500,
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('SUCCESS');
    const [ptx] = await attempts(o.id);
    // ₦500 plan, 3% commission → VTpass charged ₦485.
    expect(ptx).toMatchObject({ status: 'SUCCESS', costKobo: 48_500n });
    expect(ptx!.requestId).toMatch(/^\d{12}S[A-Z0-9]+A1$/);
    expect(floatBefore - (await balance(ctx, FLOAT))).toBe(48_500n);
    expect((await balance(ctx, 'REVENUE:SERVICE_MARGIN')) - marginBefore).toBe(1_500n);
    const sent = vtpass.payCalls.at(-1)!;
    expect(sent).toMatchObject({
      serviceID: 'mtn-data',
      variation_code: 'mtn-1gb-500',
      billersCode: '08031234567',
      amount: 500,
    });
  });

  it('airtime: whole naira only; a network mismatch is a warning, not an error', async () => {
    const customer = await fundedCustomer();
    const bad = await order(customer, {
      productId: products.AIRTIME_MTN,
      amountKobo: '10050',
      attributes: { phone: '08031234567' },
    });
    expect(bad.status).toBe(422);
    const o = await paidOrder(customer, {
      productId: products.AIRTIME_MTN,
      amountKobo: '20000',
      attributes: { phone: '08051234567' },
    });
    expect(o.beneficiary).toMatchObject({
      network: 'MTN',
      networkWarning: 'Number looks like GLO',
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('SUCCESS');
    const hint = await ctx
      .http()
      .get('/api/v1/services/network-hint?phone=08091234567')
      .expect(200);
    expect(hint.body).toEqual({ network: '9MOBILE', label: '9mobile', isHint: true });
  });

  it('electricity: verification required; token is encrypted and only the owner can read it', async () => {
    const customer = await fundedCustomer();
    const productId = products.ELECTRICITY_IKEDC_PREPAID!;
    const unverified = await order(customer, {
      productId,
      amountKobo: '200000',
      attributes: { meterNumber: '45700112233' },
    });
    expect(unverified.status).toBe(422);
    expect(unverified.body.code).toBe('VERIFICATION_REQUIRED');

    const invalid = await verify(customer, productId, '45700110000');
    expect(invalid.body.code).toBe('CUSTOMER_NOT_FOUND');
    const v = await verify(customer, productId, '457-0011-2233');
    expect(v.status).toBe(200);
    expect(v.body).toMatchObject({
      customerName: 'ADA OBI',
      identifier: '45700112233',
      minimumAmountKobo: '90000',
    });
    const tooSmall = await order(customer, {
      productId,
      amountKobo: '50000',
      attributes: { meterNumber: '45700112233' },
    });
    expect(tooSmall.status).toBe(422);

    const o = await paidOrder(customer, {
      productId,
      amountKobo: '200000',
      attributes: { meterNumber: '45700112233' },
    });
    expect(o.totalKobo).toBe('210000');
    expect(o.beneficiary).toMatchObject({
      meterNumber: '457****2233',
      customerName: 'ADA OBI',
      meterType: 'prepaid',
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('SUCCESS');
    expect(vtpass.payCalls.at(-1)).toMatchObject({
      serviceID: 'ikeja-electric',
      variation_code: 'prepaid',
      billersCode: '45700112233',
      phone: `0${customer.phone.slice(4)}`,
    });

    const [ptx] = await attempts(o.id);
    expect(ptx!.tokenEnc).not.toContain('2045');
    const tok = await ctx
      .http()
      .get(`/api/v1/orders/${o.id}/token`)
      .set(auth(customer))
      .expect(200);
    expect((tok.body.token as string).replaceAll(' ', '')).toMatch(/2045330277124466$/);
    expect(tok.body.units).toBe('64.2 kWh');
    const stranger = await fundedCustomer();
    await ctx.http().get(`/api/v1/orders/${o.id}/token`).set(auth(stranger)).expect(404);

    await stepUp(ctx, maker);
    await ctx.http().get(`/api/v1/admin/orders/${o.id}/token`).set(auth(maker)).expect(200);
    expect(
      await ctx.prisma.auditLog.count({
        where: { action: 'order.token.reveal', entityId: o.id, actorId: maker.userId },
      }),
    ).toBe(1);
  });

  it('cable: renewal must match the amount the operator quoted; bouquet change works', async () => {
    const customer = await fundedCustomer();
    const renew = products.CABLE_DSTV_RENEW!;
    const v = await verify(customer, renew, '7012345678');
    expect(v.body).toMatchObject({ customerName: 'TEST DSTV', renewalAmountKobo: '1050000' });
    const wrong = await order(customer, {
      productId: renew,
      amountKobo: '900000',
      attributes: { smartcardNumber: '7012345678' },
    });
    expect(wrong.status).toBe(422);
    const o = await paidOrder(customer, {
      productId: renew,
      amountKobo: '1050000',
      attributes: { smartcardNumber: '7012345678' },
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('SUCCESS');
    expect(vtpass.payCalls.at(-1)).toMatchObject({
      serviceID: 'dstv',
      subscription_type: 'renew',
      amount: 10500,
    });

    const padi = products.CABLE_DSTV_DSTV_PADI!;
    await verify(customer, padi, '7012345678').expect(200);
    const change = await paidOrder(customer, {
      productId: padi,
      attributes: { smartcardNumber: '7012345678' },
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(change.id)).toBe('SUCCESS');
    expect(vtpass.payCalls.at(-1)).toMatchObject({
      variation_code: 'dstv-padi',
      subscription_type: 'change',
      quantity: 1,
    });
  });
});

describe('unknown outcomes against the real adapter', () => {
  it('a lost response is requeried with the same request id — never re-sent', async () => {
    const customer = await fundedCustomer();
    vtpass.payModes.push('deliver-then-drop');
    const before = vtpass.payCalls.length;
    const o = await paidOrder(customer, {
      productId: products.DATA_MTN_MTN_1GB_500,
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('PROCESSING');
    expect((await attempts(o.id))[0]!.status).toBe('UNKNOWN');
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await statusOf(o.id)).toBe('SUCCESS');
    expect(vtpass.payCalls.length - before).toBe(1);
  });

  it('"request not found" is trusted only after 10 minutes, then the order fails and is refunded', async () => {
    const customer = await fundedCustomer();
    vtpass.payModes.push('drop');
    const o = await paidOrder(customer, {
      productId: products.DATA_MTN_MTN_1GB_500,
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    await jobs(ctx).drainInline({ asOf: LATER(), maxRounds: 1 });
    const [young] = await attempts(o.id);
    expect(young!.status).toBe('UNKNOWN'); // VTpass said 015, but the attempt is too recent to trust it
    expect(await statusOf(o.id)).toBe('PROCESSING');

    await ctx.prisma.providerTransaction.update({
      where: { id: young!.id },
      data: { createdAt: new Date(Date.now() - 11 * 60_000) },
    });
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect((await attempts(o.id)).map((a) => a.status)).toEqual(['FAILED']);
    expect(await statusOf(o.id)).toBe('REFUNDED');
  });

  it('pending purchases complete through requery', async () => {
    const customer = await fundedCustomer();
    vtpass.payModes.push('pending');
    const o = await paidOrder(customer, {
      productId: products.AIRTIME_MTN,
      amountKobo: '10000',
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    const [ptx] = await attempts(o.id);
    expect(ptx!.status).toBe('UNKNOWN');
    vtpass.deliver(ptx!.requestId);
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await statusOf(o.id)).toBe('SUCCESS');
  });
});

describe('provider float', () => {
  it('low wallet balance at VTpass fails the attempt, refunds, and raises one alert', async () => {
    const customer = await fundedCustomer();
    vtpass.payModes.push('low-balance');
    const o = await paidOrder(customer, {
      productId: products.DATA_MTN_MTN_1GB_500,
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('REFUNDED');
    const events = await ctx.prisma.outboxEvent.findMany({
      where: { topic: 'provider.low_balance' },
    });
    expect(events).toHaveLength(1);
    expect(
      await ctx.prisma.auditLog.count({
        where: { action: 'provider.low_balance', entityId: providerId },
      }),
    ).toBe(1);
  });

  it('balance checks store the reported balance; thresholds and top-ups are controlled', async () => {
    await ctx
      .http()
      .patch(`/api/v1/admin/providers/${providerId}/float-threshold`)
      .set(auth(maker))
      .send({ lowBalanceThresholdKobo: '100000000', reason: 'Keep at least ₦1m float' })
      .expect(200);
    const check = await ctx
      .http()
      .post('/api/v1/admin/providers/balance-check')
      .set(auth(maker))
      .expect(200);
    expect(check.body.results).toEqual([
      { provider: 'VTPASS', balanceKobo: String(Math.round(vtpass.balanceNaira * 100)), low: true },
    ]);

    const before = await balance(ctx, FLOAT);
    await stepUp(ctx, maker);
    const req = await ctx
      .http()
      .post(`/api/v1/admin/providers/${providerId}/float-topups`)
      .set(auth(maker))
      .send({
        amountKobo: '50000000',
        bankReference: 'GTB-TRF-0001',
        reason: 'Weekly float top-up',
      })
      .expect(202);
    expect(await balance(ctx, FLOAT)).toBe(before); // nothing posts before approval
    await approve(req.body.approvalId);
    expect((await balance(ctx, FLOAT)) - before).toBe(50_000_000n);

    const report = await ctx
      .http()
      .get(`/api/v1/admin/providers/${providerId}/float`)
      .set(auth(maker))
      .expect(200);
    expect(report.body).toMatchObject({
      code: 'VTPASS',
      ledgerBalanceKobo: (before + 50_000_000n).toString(),
    });
  });

  it('ledger invariants hold after everything above', async () => {
    const result = await ctx.app.get(ReconciliationService).runLedgerInvariants();
    const items = await ctx.prisma.reconciliationItem.findMany({ where: { runId: result.runId } });
    expect(items).toEqual([]);
  });
});
