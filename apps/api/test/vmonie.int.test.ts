import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { WalletService } from '../src/modules/wallets/wallet.service.js';
import { idemKey, jobs, setSetting } from './support/commerce.js';
import { FakeVmonie } from './support/fake-vmonie.js';
import {
  PASSWORD,
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
  stepUp,
} from './support/test-app.js';

let ctx: TestContext;
const vmonie = new FakeVmonie();
type Staff = Awaited<ReturnType<typeof createStaff>>;
type Customer = Awaited<ReturnType<typeof createCustomer>>;
let maker: Staff;
let checker: Staff;
const products: Record<string, string> = {};
const LATER = () => new Date(Date.now() + 24 * 3_600_000);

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
}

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

async function paidOrder(customer: Customer, body: Record<string, unknown>) {
  const res = await ctx
    .http()
    .post('/api/v1/orders')
    .set(auth(customer))
    .set('Idempotency-Key', idemKey())
    .send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  await ctx
    .http()
    .post(`/api/v1/orders/${res.body.id}/pay-with-wallet`)
    .set(auth(customer))
    .set('Idempotency-Key', `pay-${res.body.id}`)
    .send({ pin: '2580' })
    .expect(200);
  return res.body as { id: string };
}

function verify(customer: Customer, productId: string, identifier: string) {
  return ctx
    .http()
    .post('/api/v1/services/verify-customer')
    .set(auth(customer))
    .send({ productId, identifier });
}

function deliver(webhook: { body: string; signature: string }) {
  return ctx
    .http()
    .post('/api/v1/webhooks/vtu/vmonie')
    .set('Content-Type', 'application/json')
    .set('Vmonie-Signature', webhook.signature)
    .send(webhook.body);
}

const statusOf = async (id: string) =>
  (await ctx.prisma.order.findUniqueOrThrow({ where: { id } })).status;
const attempt = (orderId: string) =>
  ctx.prisma.providerTransaction.findFirstOrThrow({ where: { orderId } });

beforeAll(async () => {
  await vmonie.start();
  ctx = await createTestContext({ ...vmonie.env(), REQUERY_SCHEDULE_SECONDS: '30,60,120' });
  await setSetting(ctx, 'wallets.customer.enabled', true);
  await ctx.prisma.service.updateMany({
    where: { code: { in: ['AIRTIME', 'DATA', 'ELECTRICITY', 'CABLE_TV'] } },
    data: { isActive: true },
  });
  maker = await createStaff(ctx, ['SUPER_ADMIN']);
  checker = await createStaff(ctx, ['SUPER_ADMIN']);
  const row = await ctx.prisma.serviceProvider.findUniqueOrThrow({ where: { code: 'VMONIE' } });
  // Real money from the first call (VMonie has no sandbox): starts DISABLED.
  expect(row.status).toBe('DISABLED');
  await stepUp(ctx, maker);
  await ctx
    .http()
    .post(`/api/v1/admin/catalogue/providers/${row.id}/status`)
    .set(auth(maker))
    .send({ status: 'ACTIVE', reason: 'Wallet funded' })
    .expect(200);

  const sync = await ctx
    .http()
    .post('/api/v1/admin/providers/catalogue-sync')
    .set(auth(maker))
    .expect(200);
  expect(sync.body.results[0]).toMatchObject({ provider: 'VMONIE', productsCreated: 5 });
  for (const p of await ctx.prisma.serviceProduct.findMany({ select: { id: true, code: true } }))
    products[p.code] = p.id;
  for (const [code, body] of [
    ['AIRTIME', { networkOrBiller: 'MTN', mode: 'DISCOUNT_BPS', bps: 0 }],
    ['DATA', { networkOrBiller: 'MTN', mode: 'MARKUP_BPS', bps: 0 }],
    ['ELECTRICITY', { networkOrBiller: 'IKEDC', mode: 'DISCOUNT_BPS', bps: 0, feeKobo: '10000' }],
  ] as const) {
    const s = await ctx.prisma.service.findUniqueOrThrow({ where: { code } });
    await bulkPrice({ serviceId: s.id, audience: 'CUSTOMER', ...body });
  }
});

afterAll(async () => {
  await ctx.close();
  await vmonie.stop();
});

describe('VMonie', () => {
  it('syncs billers and plans into the catalogue', async () => {
    expect(Object.keys(products)).toEqual(
      expect.arrayContaining([
        'AIRTIME_MTN',
        'DATA_MTN_VM_MTN_1GB_30D',
        'ELECTRICITY_IKEDC_PREPAID',
        'ELECTRICITY_IKEDC_POSTPAID',
        'CABLE_DSTV_VM_DSTV_PADI',
      ]),
    );
    const route = await ctx.prisma.productProviderRoute.findFirstOrThrow({
      where: { productId: products.ELECTRICITY_IKEDC_PREPAID },
    });
    expect(route.providerProductCode).toBe('power-ikedc|prepaid');
  });

  it('airtime and data: delivered with our request id as the Idempotency-Key', async () => {
    const customer = await fundedCustomer();
    const a = await paidOrder(customer, {
      productId: products.AIRTIME_MTN,
      amountKobo: '20000',
      attributes: { phone: '08031234567' },
    });
    const d = await paidOrder(customer, {
      productId: products.DATA_MTN_VM_MTN_1GB_30D,
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(a.id)).toBe('SUCCESS');
    expect(await statusOf(d.id)).toBe('SUCCESS');
    const ptx = await attempt(d.id);
    expect(ptx).toMatchObject({ status: 'SUCCESS', costKobo: 50_000n });
    expect(ptx.providerReference).toMatch(/^VMB/);
    expect(vmonie.payCalls.at(-1)).toEqual({
      key: ptx.requestId,
      body: {
        type: 'DATA',
        billerId: 'data-mtn',
        customerIdentifier: '08031234567',
        productCode: 'mtn-1gb-30d',
        amountMinor: '50000',
      },
    });
  });

  it('electricity: meter type checked at validation; a pending bill settles on the signed webhook', async () => {
    const customer = await fundedCustomer();
    const wrongType = await verify(customer, products.ELECTRICITY_IKEDC_POSTPAID!, '45700112233');
    expect(wrongType.status).toBe(422);
    expect(wrongType.body.code).toBe('METER_TYPE_MISMATCH');
    const invalid = await verify(customer, products.ELECTRICITY_IKEDC_PREPAID!, '45700110000');
    expect(invalid.body.code).toBe('CUSTOMER_NOT_FOUND');
    const v = await verify(customer, products.ELECTRICITY_IKEDC_PREPAID!, '45700112233');
    expect(v.body).toMatchObject({ customerName: 'ADA OBI', minimumAmountKobo: '90000' });

    vmonie.payModes.push('pending');
    const o = await paidOrder(customer, {
      productId: products.ELECTRICITY_IKEDC_PREPAID,
      amountKobo: '200000',
      attributes: { meterNumber: '45700112233' },
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('PROCESSING');
    const ptx = await attempt(o.id);
    expect(ptx.status).toBe('UNKNOWN');

    // Forged and stale deliveries are refused and not stored.
    const real = vmonie.complete(ptx.requestId);
    await deliver({ ...real, signature: real.signature.replace(/v1=./, 'v1=0') }).expect(401);
    await deliver(
      vmonie.webhook('bill.successful', {}, Math.floor(Date.now() / 1000) - 600),
    ).expect(401);
    expect(await ctx.prisma.webhookEvent.count({ where: { source: 'VMONIE' } })).toBe(0);

    expect((await deliver(real).expect(200)).body).toEqual({ received: true });
    expect((await deliver(real).expect(200)).body).toEqual({ received: true, duplicate: true });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('SUCCESS');

    const stored = await ctx.prisma.webhookEvent.findFirstOrThrow({ where: { source: 'VMONIE' } });
    expect(stored.processedAt).not.toBeNull();
    expect(JSON.stringify(stored.payload)).not.toContain('2045');
    expect(JSON.stringify(stored.payload)).not.toContain('45700112233');
    const tok = await ctx
      .http()
      .get(`/api/v1/orders/${o.id}/token`)
      .set(auth(customer))
      .expect(200);
    expect((tok.body.token as string).replaceAll('-', '')).toBe('20453302771244660011');
  });

  it('a lost pay response is resolved by key, never paid twice', async () => {
    const customer = await fundedCustomer();
    vmonie.payModes.push('create-then-500');
    const before = vmonie.payCalls.length;
    const o = await paidOrder(customer, {
      productId: products.AIRTIME_MTN,
      amountKobo: '30000',
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    expect(await statusOf(o.id)).toBe('PROCESSING');
    await jobs(ctx).drainInline({ asOf: LATER() });
    expect(await statusOf(o.id)).toBe('SUCCESS');
    expect(vmonie.payCalls.length - before).toBe(1);
  });

  it('insufficient VMonie balance fails the attempt (nothing charged) and refunds the customer', async () => {
    const customer = await fundedCustomer();
    vmonie.payModes.push('insufficient-funds');
    const o = await paidOrder(customer, {
      productId: products.AIRTIME_MTN,
      amountKobo: '40000',
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    expect(['FAILED', 'REFUNDED']).toContain(await statusOf(o.id));
    expect((await attempt(o.id)).status).toBe('FAILED');
  });

  it('a reversal after success is flagged for review', async () => {
    const customer = await fundedCustomer();
    const o = await paidOrder(customer, {
      productId: products.AIRTIME_MTN,
      amountKobo: '20000',
      attributes: { phone: '08031234567' },
    });
    await jobs(ctx).drainInline();
    const ptx = await attempt(o.id);
    expect(ptx.status).toBe('SUCCESS');
    await deliver(vmonie.complete(ptx.requestId, 'REVERSED')).expect(200);
    await jobs(ctx).drainInline();
    expect(
      await ctx.prisma.auditLog.count({
        where: { action: 'provider.reversed_after_success', entityId: o.id },
      }),
    ).toBe(1);
  });
});
