import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { WalletService } from '../src/modules/wallets/wallet.service.js';
import { jobs, idemKey, placeOrder, setSetting, setupAirtime } from './support/commerce.js';
import { FakePaystack } from './support/fake-paystack.js';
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
let staff: Awaited<ReturnType<typeof createStaff>>;
type Customer = Awaited<ReturnType<typeof createCustomer>>;
const auth = (c: { accessToken: string; ip: string }) => ({
  Authorization: `Bearer ${c.accessToken}`,
  'X-Forwarded-For': c.ip,
});
let rcSeq = Math.floor(Math.random() * 1_000_000);

beforeAll(async () => {
  paystack = new FakePaystack();
  await paystack.start();
  ctx = await createTestContext({
    PAYSTACK_SECRET_KEY: paystack.secret,
    PAYSTACK_BASE_URL: paystack.url,
  });
  fx = await setupAirtime(ctx);
  await setSetting(ctx, 'wallets.customer.enabled', true);
  await setSetting(ctx, 'wallets.organization.enabled', true);
  staff = await createStaff(ctx, ['SUPER_ADMIN']);
  await stepUp(ctx, staff);
});

afterAll(async () => {
  await ctx.close();
  await paystack.stop();
});

async function withPin(c: Customer) {
  await ctx
    .http()
    .post('/api/v1/wallet/pin')
    .set(auth(c))
    .send({ pin: '2580', password: PASSWORD })
    .expect(204);
  return c;
}

/** An organisation verified by staff, with its owner. */
async function activeOrg(name = 'Kola Logistics Ltd') {
  const owner = await withPin(await createCustomer(ctx));
  rcSeq += 1;
  const created = await ctx
    .http()
    .post('/api/v1/organizations')
    .set(auth(owner))
    .send({ name, rcNumber: `RC ${rcSeq}`, billingEmail: 'accounts@kola.example' })
    .expect(201);
  expect(created.body).toMatchObject({ status: 'PENDING_VERIFICATION', role: 'OWNER' });
  await ctx
    .http()
    .post(`/api/v1/admin/organizations/${created.body.id}/verify`)
    .set(auth(staff))
    .expect(200);
  return { owner, orgId: created.body.id as string };
}

async function fundOrg(orgId: string, amount: bigint) {
  await ctx.prisma.$transaction(async (tx) => {
    const w = await ctx.app.get(WalletService).getOrCreateForOrganization(tx, orgId);
    await ctx.app.get(LedgerService).post(tx, {
      kind: 'test.funding',
      idempotencyKey: `test-org-funding-${w.id}-${Date.now()}-${Math.random()}`,
      description: 'Wallet funding (test)',
      entries: [
        { accountCode: 'EQUITY:OWNER_CAPITAL', direction: 'DEBIT', amountKobo: amount },
        { accountId: w.ledgerAccountId, direction: 'CREDIT', amountKobo: amount },
      ],
    });
  });
}

const orgBalance = async (orgId: string) =>
  (await ctx.app.get(WalletService).findForOrganization(orgId))!.ledgerAccount.balanceKobo;

async function addMember(
  orgId: string,
  by: Customer,
  role: string,
  extra: Record<string, unknown> = {},
) {
  const m = await withPin(await createCustomer(ctx));
  await ctx
    .http()
    .post(`/api/v1/organizations/${orgId}/members`)
    .set(auth(by))
    .send({ identifier: m.phone, role, ...extra })
    .expect(201);
  return m;
}

const payFromOrg = (orgId: string, who: Customer, orderId: string) =>
  ctx
    .http()
    .post(`/api/v1/organizations/${orgId}/orders/${orderId}/pay`)
    .set(auth(who))
    .set('Idempotency-Key', idemKey())
    .send({ pin: '2580' });

describe('business account lifecycle', () => {
  it('waits for staff verification before the wallet can be used', async () => {
    const owner = await withPin(await createCustomer(ctx));
    rcSeq += 1;
    const created = await ctx
      .http()
      .post('/api/v1/organizations')
      .set(auth(owner))
      .send({ name: 'Pending Co', rcNumber: `RC${rcSeq}` })
      .expect(201);
    const order = await placeOrder(ctx, owner, fx.product.id);
    const early = await payFromOrg(created.body.id, owner, order.id);
    expect(early.status).toBe(409);
    expect(JSON.stringify(early.body)).toContain('ORGANIZATION_NOT_ACTIVE');

    // Same registration number again is refused.
    const dup = await ctx
      .http()
      .post('/api/v1/organizations')
      .set(auth(await createCustomer(ctx)))
      .send({ name: 'Copycat', rcNumber: `RC ${rcSeq}` });
    expect(dup.status).toBe(409);

    // Staff without the permission cannot verify; staff with it can.
    const support = await createStaff(ctx, ['SUPPORT']);
    await stepUp(ctx, support);
    await ctx
      .http()
      .post(`/api/v1/admin/organizations/${created.body.id}/verify`)
      .set(auth(support))
      .expect(403);
    await ctx
      .http()
      .post(`/api/v1/admin/organizations/${created.body.id}/verify`)
      .set(auth(staff))
      .expect(200);
    const mine = await ctx.http().get('/api/v1/organizations').set(auth(owner)).expect(200);
    expect(mine.body.find((o: { id: string }) => o.id === created.body.id).status).toBe('ACTIVE');
  });

  it('is invisible to people who are not members', async () => {
    const { orgId } = await activeOrg();
    const outsider = await createCustomer(ctx);
    for (const path of ['', '/members', '/statement', '/orders'])
      await ctx.http().get(`/api/v1/organizations/${orgId}${path}`).set(auth(outsider)).expect(404);
  });
});

describe('members and roles', () => {
  it('enforces who may manage members and owners', async () => {
    const { owner, orgId } = await activeOrg();
    const admin = await addMember(orgId, owner, 'ADMIN');
    const buyer = await addMember(orgId, admin, 'BUYER');

    // Unknown people and staff accounts cannot be added (same message: no enumeration).
    const unknown = await ctx
      .http()
      .post(`/api/v1/organizations/${orgId}/members`)
      .set(auth(owner))
      .send({ identifier: '+2348039999999', role: 'BUYER' });
    expect(unknown.status).toBe(422);
    const staffAdd = await ctx
      .http()
      .post(`/api/v1/organizations/${orgId}/members`)
      .set(auth(owner))
      .send({ identifier: staff.email, role: 'BUYER' });
    expect(staffAdd.status).toBe(422);
    expect(JSON.stringify(staffAdd.body.error ?? staffAdd.body)).toContain('No customer account');

    // An admin cannot create owners; a buyer cannot manage anyone; duplicates are refused.
    const c = await createCustomer(ctx);
    await ctx
      .http()
      .post(`/api/v1/organizations/${orgId}/members`)
      .set(auth(admin))
      .send({ identifier: c.phone, role: 'OWNER' })
      .expect(403);
    await ctx
      .http()
      .post(`/api/v1/organizations/${orgId}/members`)
      .set(auth(buyer))
      .send({ identifier: c.phone, role: 'BUYER' })
      .expect(403);
    await ctx
      .http()
      .post(`/api/v1/organizations/${orgId}/members`)
      .set(auth(owner))
      .send({ identifier: buyer.phone, role: 'VIEWER' })
      .expect(409);

    // The last owner can be neither demoted nor removed.
    await ctx
      .http()
      .patch(`/api/v1/organizations/${orgId}/members/${owner.userId}`)
      .set(auth(owner))
      .send({ role: 'ADMIN' })
      .expect(409);
    await ctx
      .http()
      .delete(`/api/v1/organizations/${orgId}/members/${owner.userId}`)
      .set(auth(owner))
      .expect(409);
    await ctx
      .http()
      .delete(`/api/v1/organizations/${orgId}/members/${owner.userId}`)
      .set(auth(admin))
      .expect(403);

    // Members list masks phone numbers.
    const list = await ctx.http().get(`/api/v1/organizations/${orgId}/members`).set(auth(admin));
    expect(list.status).toBe(200);
    expect(JSON.stringify(list.body)).not.toContain(buyer.phone);

    // A member can leave on their own.
    await ctx
      .http()
      .delete(`/api/v1/organizations/${orgId}/members/${buyer.userId}`)
      .set(auth(buyer))
      .expect(200);
    await ctx.http().get(`/api/v1/organizations/${orgId}`).set(auth(buyer)).expect(404);
  });
});

describe('buying from the business wallet', () => {
  it('debits the business wallet, not the member, and delivers', async () => {
    const { owner, orgId } = await activeOrg();
    const buyer = await addMember(orgId, owner, 'BUYER');
    await fundOrg(orgId, 1_000_000n);
    const order = await placeOrder(ctx, buyer, fx.product.id);
    const res = await payFromOrg(orgId, buyer, order.id);
    expect(res.status).toBe(200);
    await jobs(ctx).drainInline();
    const o = await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(o).toMatchObject({ status: 'SUCCESS', organizationId: orgId });
    expect(await orgBalance(orgId)).toBe(1_000_000n - o.totalKobo);
    const personal = await ctx.app.get(WalletService).find(buyer.userId, 'CUSTOMER');
    expect(personal?.ledgerAccount.balanceKobo ?? 0n).toBe(0n);

    // Viewers cannot buy; someone else's order cannot be paid; a second payment is refused.
    const viewer = await addMember(orgId, owner, 'VIEWER');
    const vOrder = await placeOrder(ctx, viewer, fx.product.id);
    expect((await payFromOrg(orgId, viewer, vOrder.id)).status).toBe(403);
    expect((await payFromOrg(orgId, owner, vOrder.id)).status).toBe(404);
    expect((await payFromOrg(orgId, buyer, order.id)).status).toBe(409);
  });

  it('enforces the monthly spend limit and the wallet balance', async () => {
    const { owner, orgId } = await activeOrg();
    await fundOrg(orgId, 1_000_000n);
    const first = await placeOrder(ctx, owner, fx.product.id);
    const total = BigInt(first.totalKobo);
    const buyer = await addMember(orgId, owner, 'BUYER', {
      monthlySpendLimitKobo: (total + total / 2n).toString(),
    });
    const a = await placeOrder(ctx, buyer, fx.product.id);
    expect((await payFromOrg(orgId, buyer, a.id)).status).toBe(200);
    const b = await placeOrder(ctx, buyer, fx.product.id);
    const over = await payFromOrg(orgId, buyer, b.id);
    expect(over.status).toBe(422);
    expect(JSON.stringify(over.body)).toContain('SPEND_LIMIT_EXCEEDED');
    const me = await ctx.http().get(`/api/v1/organizations/${orgId}`).set(auth(buyer)).expect(200);
    expect(me.body.myLimit.spentThisMonthKobo).toBe(total.toString());
    expect(me.body.wallet.balanceKobo).toBeNull(); // buyers do not see the balance

    // Raising the limit lets it through.
    await ctx
      .http()
      .patch(`/api/v1/organizations/${orgId}/members/${buyer.userId}`)
      .set(auth(owner))
      .send({ monthlySpendLimitKobo: null })
      .expect(200);
    expect((await payFromOrg(orgId, buyer, b.id)).status).toBe(200);

    // Not enough money in the business wallet.
    const { owner: o2, orgId: poor } = await activeOrg('Empty Ltd');
    const c = await placeOrder(ctx, o2, fx.product.id);
    const broke = await payFromOrg(poor, o2, c.id);
    expect(broke.status).toBe(422);
    expect(JSON.stringify(broke.body)).toContain('INSUFFICIENT_BALANCE');
  });

  it('refunds a failed order to the business wallet', async () => {
    const { owner, orgId } = await activeOrg();
    await fundOrg(orgId, 500_000n);
    await jobs(ctx).drainInline(); // earlier tests' orders must not take the scripted failures
    fx.providerA.purchaseScript.push({ outcome: 'FAILED', message: 'declined' });
    fx.providerB.purchaseScript.push({ outcome: 'FAILED', message: 'declined' });
    const order = await placeOrder(ctx, owner, fx.product.id);
    expect((await payFromOrg(orgId, owner, order.id)).status).toBe(200);
    await jobs(ctx).drainInline();
    await jobs(ctx).drainInline();
    const o = await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(['REFUNDED', 'REFUND_PENDING']).toContain(o.status);
    if (o.status === 'REFUNDED') expect(await orgBalance(orgId)).toBe(500_000n);
  });

  it('is switched off by the setting', async () => {
    const { owner, orgId } = await activeOrg();
    await setSetting(ctx, 'wallets.organization.enabled', false);
    try {
      const order = await placeOrder(ctx, owner, fx.product.id);
      expect((await payFromOrg(orgId, owner, order.id)).status).toBe(403);
    } finally {
      await setSetting(ctx, 'wallets.organization.enabled', true);
    }
  });
});

describe('statements', () => {
  it('reconciles opening, movements and closing, and exports CSV', async () => {
    const { owner, orgId } = await activeOrg('=HYPERLINK("x") Ltd');
    await fundOrg(orgId, 300_000n);
    const order = await placeOrder(ctx, owner, fx.product.id);
    await payFromOrg(orgId, owner, order.id).expect(200);
    const viewer = await addMember(orgId, owner, 'VIEWER');
    const buyer = await addMember(orgId, owner, 'BUYER');

    const s = await ctx
      .http()
      .get(`/api/v1/organizations/${orgId}/statement`)
      .set(auth(viewer))
      .expect(200);
    expect(
      BigInt(s.body.openingBalanceKobo) + BigInt(s.body.totalInKobo) - BigInt(s.body.totalOutKobo),
    ).toBe(BigInt(s.body.closingBalanceKobo));
    expect(s.body.closingBalanceKobo).toBe((await orgBalance(orgId)).toString());
    expect(
      s.body.entries.some((e: { orderNumber: string }) => e.orderNumber === order.orderNumber),
    ).toBe(true);

    await ctx.http().get(`/api/v1/organizations/${orgId}/statement`).set(auth(buyer)).expect(403);

    const csv = await ctx
      .http()
      .get(`/api/v1/organizations/${orgId}/statement.csv`)
      .set(auth(owner))
      .expect(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain(order.orderNumber);
    expect(csv.text).toContain('Opening balance');

    const orders = await ctx
      .http()
      .get(`/api/v1/organizations/${orgId}/orders`)
      .set(auth(viewer))
      .expect(200);
    expect(JSON.stringify(orders.body)).toContain(order.orderNumber);
  });
});

describe('funding the business wallet by card', () => {
  it('credits the business wallet; owners can confirm, buyers cannot see it', async () => {
    const { owner, orgId } = await activeOrg();
    const buyer = await addMember(orgId, owner, 'BUYER');
    const denied = await ctx
      .http()
      .post(`/api/v1/organizations/${orgId}/wallet/fund`)
      .set(auth(buyer))
      .send({ amountKobo: '2000000' });
    expect(denied.status).toBe(403);

    const init = await ctx
      .http()
      .post(`/api/v1/organizations/${orgId}/wallet/fund`)
      .set(auth(owner))
      .send({ amountKobo: '2000000' })
      .expect(200);
    paystack.pay(init.body.reference as string);
    await ctx
      .http()
      .get(`/api/v1/payments/${init.body.reference}/verify`)
      .set(auth(buyer))
      .expect(404);
    const v = await ctx
      .http()
      .get(`/api/v1/payments/${init.body.reference}/verify`)
      .set(auth(owner))
      .expect(200);
    expect(v.body).toMatchObject({ status: 'SUCCESS', organizationId: orgId, order: null });
    expect(await orgBalance(orgId)).toBe(2_000_000n);
    // The owner's personal wallet is untouched.
    const personal = await ctx.app.get(WalletService).find(owner.userId, 'CUSTOMER');
    expect(personal?.ledgerAccount.balanceKobo ?? 0n).toBe(0n);
  });
});
