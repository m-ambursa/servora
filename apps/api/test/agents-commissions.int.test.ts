import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AgentsService } from '../src/modules/agents/agents.service.js';
import {
  CommissionService,
  agentReceivable,
} from '../src/modules/commissions/commission.service.js';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { WalletService } from '../src/modules/wallets/wallet.service.js';
import {
  PRICE_KOBO,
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
  lastOtp,
  stepUp,
  uniqueIp,
  uniquePhone,
} from './support/test-app.js';

let ctx: TestContext;
let fx: Awaited<ReturnType<typeof setupAirtime>>;
let admin: Awaited<ReturnType<typeof createStaff>>;
let finance: Awaited<ReturnType<typeof createStaff>>;
let finance2: Awaited<ReturnType<typeof createStaff>>;

const AGENT_PRICE_KOBO = 98_000n;
type Who = { accessToken: string; ip: string };
const auth = (c: Who) => ({ Authorization: `Bearer ${c.accessToken}`, 'X-Forwarded-For': c.ip });
const HOUR = 3_600_000;

beforeAll(async () => {
  ctx = await createTestContext();
  fx = await setupAirtime(ctx);
  await setSetting(ctx, 'wallets.customer.enabled', true);
  await setSetting(ctx, 'commissions.hold_hours', 24);
  await ctx.prisma.servicePricing.create({
    data: {
      productId: fx.product.id,
      audience: 'AGENT',
      mode: 'FIXED',
      priceKobo: AGENT_PRICE_KOBO,
      effectiveFrom: new Date(Date.now() - 60_000),
    },
  });
  // Seeded directly: the maker-checker path is covered in its own test below.
  await ctx.prisma.commissionRule.createMany({
    data: [
      // 1% on sales, ₦5 flat for GOLD agents on this product, ₦2 referral.
      {
        serviceId: fx.service.id,
        kind: 'SALE',
        bps: 100,
        effectiveFrom: new Date(Date.now() - 60_000),
      },
      {
        serviceId: fx.service.id,
        productId: fx.product.id,
        agentTier: 'GOLD',
        kind: 'SALE',
        flatKobo: 500n,
        effectiveFrom: new Date(Date.now() - 60_000),
      },
      {
        serviceId: fx.service.id,
        kind: 'REFERRAL',
        flatKobo: 200n,
        effectiveFrom: new Date(Date.now() - 60_000),
      },
    ],
  });
  admin = await createStaff(ctx, ['SUPER_ADMIN']);
  finance = await createStaff(ctx, ['FINANCE_ADMIN']);
  finance2 = await createStaff(ctx, ['FINANCE_ADMIN']);
});

afterAll(async () => {
  await ctx.close();
});

let approvedOverHttp = false;
const address = { line: '12 Allen Avenue', city: 'Ikeja', state: 'Lagos' };

async function approvedAgent(opts: { referralCode?: string; tier?: string } = {}) {
  const user = await createCustomer(ctx);
  const applied = await ctx
    .http()
    .post('/api/v1/agents/application')
    .set(auth(user))
    .send({
      businessName: 'Ada Phones',
      businessAddress: address,
      acceptAgentTerms: true,
      ...(opts.referralCode ? { referralCode: opts.referralCode } : {}),
    })
    .expect(201);
  expect(applied.body.status).toBe('PENDING');
  if (!approvedOverHttp) {
    // The HTTP path (permission + step-up) once; afterwards the service directly, to stay under
    // the step-up rate limit.
    await stepUp(ctx, admin);
    await ctx
      .http()
      .post(`/api/v1/admin/agents/${applied.body.id}/approve`)
      .set(auth(admin))
      .send(opts.tier ? { tier: opts.tier } : {})
      .expect(200);
    approvedOverHttp = true;
  } else {
    await ctx.app
      .get(AgentsService)
      .approve(admin.userId, applied.body.id, opts.tier ? { tier: opts.tier as 'GOLD' } : {});
  }
  const me = await ctx.http().get('/api/v1/agents/me').set(auth(user)).expect(200);
  expect(me.body.status).toBe('APPROVED');
  return {
    ...user,
    agentId: applied.body.id as string,
    referralCode: me.body.referralCode as string,
  };
}

/** Registers a customer through the real sign-up with an agent's referral code. */
async function referredCustomer(referralCode: string) {
  const phone = uniquePhone();
  const ip = uniqueIp();
  await ctx
    .http()
    .post('/api/v1/auth/register')
    .set('X-Forwarded-For', ip)
    .send({
      phone,
      password: PASSWORD,
      firstName: 'Bola',
      lastName: 'Ade',
      acceptTerms: true,
      referralCode,
    })
    .expect(201);
  const res = await ctx
    .http()
    .post('/api/v1/auth/verify-phone')
    .set('X-Forwarded-For', ip)
    .set('X-Auth-Mode', 'bearer')
    .send({ phone, code: lastOtp(ctx, phone) })
    .expect(200);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { phone } });
  return { phone, ip, userId: user.id, accessToken: res.body.accessToken as string };
}

async function fund(userId: string, type: 'CUSTOMER' | 'AGENT', amount: bigint) {
  return ctx.prisma.$transaction(async (tx) => {
    const w = await ctx.app.get(WalletService).getOrCreate(tx, userId, type);
    await ctx.app.get(LedgerService).post(tx, {
      kind: 'test.funding',
      idempotencyKey: `test-funding-${w.id}-${Date.now()}-${Math.random()}`,
      description: 'test funding',
      entries: [
        { accountCode: 'EQUITY:OWNER_CAPITAL', direction: 'DEBIT', amountKobo: amount },
        { accountId: w.ledgerAccountId, direction: 'CREDIT', amountKobo: amount },
      ],
    });
    return w;
  });
}

/** Funds the buyer's wallet, places a ₦1,000 airtime order, pays from the wallet, delivers it. */
async function deliveredOrder(buyer: Who & { userId: string }, type: 'CUSTOMER' | 'AGENT') {
  await ctx
    .http()
    .post('/api/v1/wallet/pin')
    .set(auth(buyer))
    .send({ pin: '2580', password: PASSWORD })
    .expect((r) => expect([204, 409]).toContain(r.status));
  await fund(buyer.userId, type, type === 'AGENT' ? AGENT_PRICE_KOBO : PRICE_KOBO);
  const order = await placeOrder(ctx, buyer, fx.product.id);
  await ctx
    .http()
    .post(`/api/v1/orders/${order.id}/pay-with-wallet`)
    .set(auth(buyer))
    .set('Idempotency-Key', `pay-${order.id}`)
    .send({ pin: '2580' })
    .expect(200);
  await jobs(ctx).drainInline();
  const o = await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } });
  expect(o.status).toBe('SUCCESS');
  return o;
}

const walletBalance = async (userId: string) => {
  const w = await ctx.prisma.wallet.findFirstOrThrow({
    where: { userId, type: 'AGENT' },
    include: { ledgerAccount: true },
  });
  return w.ledgerAccount.balanceKobo;
};
const commissionsFor = (orderId: string) =>
  ctx.prisma.agentCommission.findMany({ where: { orderId }, orderBy: { kind: 'asc' } });

describe('agent onboarding', () => {
  it('approval grants the agent role, an agent wallet and agent prices', async () => {
    const agent = await approvedAgent();
    const roles = await ctx.prisma.userRole.findMany({
      where: { userId: agent.userId },
      include: { role: true },
    });
    expect(roles.map((r) => r.role.code)).toContain('AGENT');
    expect(agent.referralCode).toMatch(/^[A-Z0-9]{8}$/);
    const order = await deliveredOrder(agent, 'AGENT');
    expect(order.agentId).toBe(agent.agentId);
    expect(order.subtotalKobo ?? order.totalKobo).toBeDefined();
    expect(order.totalKobo).toBe(AGENT_PRICE_KOBO + order.feeKobo);
  });

  it('refuses unverified, duplicate and staff applications, and non-agents in the portal', async () => {
    const user = await createCustomer(ctx);
    const body = { businessName: 'Shop', businessAddress: address, acceptAgentTerms: true };
    await ctx.http().post('/api/v1/agents/application').set(auth(user)).send(body).expect(201);
    const again = await ctx.http().post('/api/v1/agents/application').set(auth(user)).send(body);
    expect(again.status).toBe(409);
    await ctx.http().post('/api/v1/agents/application').set(auth(admin)).send(body).expect(403);
    const other = await createCustomer(ctx);
    const portal = await ctx.http().get('/api/v1/agents/me/dashboard').set(auth(other));
    expect([403, 404]).toContain(portal.status);
    expect(portal.body.error?.code ?? portal.body.code).toBe('NOT_AN_AGENT');
    // A pending applicant cannot use the portal either.
    const pending = await ctx.http().get('/api/v1/agents/me/commissions').set(auth(user));
    expect([403, 404]).toContain(pending.status);
  });

  it('only staff with the agent permission can approve, with step-up', async () => {
    const user = await createCustomer(ctx);
    const applied = await ctx
      .http()
      .post('/api/v1/agents/application')
      .set(auth(user))
      .send({ businessName: 'Shop', businessAddress: address, acceptAgentTerms: true })
      .expect(201);
    const support = await createStaff(ctx, ['SUPPORT']);
    await stepUp(ctx, support);
    await ctx
      .http()
      .post(`/api/v1/admin/agents/${applied.body.id}/approve`)
      .set(auth(support))
      .send({})
      .expect(403);
    await ctx
      .http()
      .post(`/api/v1/admin/agents/${applied.body.id}/approve`)
      .set(auth(user))
      .send({})
      .expect(403);
  });
});

describe('referrals', () => {
  it('attributes sign-ups to the referring agent and rejects unknown codes', async () => {
    const agent = await approvedAgent();
    const customer = await referredCustomer(agent.referralCode.toLowerCase());
    const user = await ctx.prisma.user.findUniqueOrThrow({ where: { id: customer.userId } });
    expect(user.referredByAgentId).toBe(agent.agentId);
    expect(user.referredAt).not.toBeNull();

    const bad = await ctx
      .http()
      .post('/api/v1/auth/register')
      .set('X-Forwarded-For', uniqueIp())
      .send({
        phone: uniquePhone(),
        password: PASSWORD,
        firstName: 'X',
        lastName: 'Y',
        acceptTerms: true,
        referralCode: 'NOSUCH99',
      });
    expect(bad.status).toBe(422);

    const list = await ctx.http().get('/api/v1/agents/me/referrals').set(auth(agent)).expect(200);
    expect(JSON.stringify(list.body)).toContain('Bola A.');
    expect(JSON.stringify(list.body)).not.toContain(customer.phone);
  });

  it("pays the referrer on a referred customer's purchase, within the window only", async () => {
    const agent = await approvedAgent();
    const customer = await referredCustomer(agent.referralCode);
    const order = await deliveredOrder(customer, 'CUSTOMER');
    const [c] = await commissionsFor(order.id);
    expect(c).toMatchObject({
      agentId: agent.agentId,
      kind: 'REFERRAL',
      status: 'PENDING',
      amountKobo: 200n,
      baseKobo: PRICE_KOBO,
    });

    // Outside the window: no commission.
    const late = await referredCustomer(agent.referralCode);
    await ctx.prisma.user.update({
      where: { id: late.userId },
      data: { referredAt: new Date(Date.now() - 400 * 24 * HOUR) },
    });
    const lateOrder = await deliveredOrder(late, 'CUSTOMER');
    expect(await commissionsFor(lateOrder.id)).toHaveLength(0);
  });

  it("pays the recruiting agent on a recruited agent's sale, not on the recruiter's own", async () => {
    const recruiter = await approvedAgent();
    const recruit = await approvedAgent({ referralCode: recruiter.referralCode, tier: 'GOLD' });
    const order = await deliveredOrder(recruit, 'AGENT');
    const rows = await commissionsFor(order.id);
    expect(rows.map((r) => [r.kind, r.agentId, r.amountKobo])).toEqual([
      // GOLD product rule (₦5 flat) beats the 1% service rule.
      ['SALE', recruit.agentId, 500n],
      ['REFERRAL', recruiter.agentId, 200n],
    ]);
    const own = await deliveredOrder(recruiter, 'AGENT');
    expect((await commissionsFor(own.id)).map((r) => r.kind)).toEqual(['SALE']);
  });
});

describe('commissions', () => {
  it('accrues once, holds, then credits the agent wallet', async () => {
    const agent = await approvedAgent();
    const before = await walletBalance(agent.userId);
    const order = await deliveredOrder(agent, 'AGENT');
    const svc = ctx.app.get(CommissionService);
    await svc.accrue(order.id); // replay: no duplicate
    const [c] = await commissionsFor(order.id);
    expect(c).toMatchObject({ kind: 'SALE', status: 'PENDING', amountKobo: 980n }); // 1% of ₦980
    expect(await svc.releaseDue()).toBe(0); // still held
    expect(await svc.releaseDue(new Date(Date.now() + 25 * HOUR))).toBeGreaterThanOrEqual(1);
    const credited = await ctx.prisma.agentCommission.findUniqueOrThrow({ where: { id: c!.id } });
    expect(credited.status).toBe('CREDITED');
    expect(credited.ledgerTransactionId).not.toBeNull();
    expect(await walletBalance(agent.userId)).toBe(before + 980n);
    const mine = await ctx.http().get('/api/v1/agents/me/commissions').set(auth(agent)).expect(200);
    expect(mine.body.items ?? mine.body.data).toHaveLength(1);
    expect(mine.body.owedKobo).toBe('0');
  });

  it('reversing a delivered order refunds the buyer and claws back a credited commission', async () => {
    await setSetting(ctx, 'commissions.hold_hours', 0);
    try {
      const agent = await approvedAgent();
      const order = await deliveredOrder(agent, 'AGENT');
      const [c] = await commissionsFor(order.id);
      expect(c!.status).toBe('CREDITED');
      const walletAfterSale = await walletBalance(agent.userId);
      const fees = await balance(ctx, 'REVENUE:SERVICE_FEES');

      const ops = await createStaff(ctx, ['OPERATIONS_ADMIN']);
      await stepUp(ctx, ops);
      const res = await ctx
        .http()
        .post(`/api/v1/admin/orders/${order.id}/reverse-delivery`)
        .set(auth(ops))
        .send({
          providerReversalConfirmed: true,
          reason: 'Provider reversed the top-up (ticket 123)',
        })
        .expect(200);
      // Failed, then the automatic full refund moves it on.
      expect(['FAILED', 'REFUND_PENDING', 'REFUNDED']).toContain(res.body.status);
      const history = res.body.history.map((h: { to: string }) => h.to);
      expect(history).toEqual(expect.arrayContaining(['SUCCESS', 'REQUIRES_REVIEW', 'FAILED']));
      const after = await ctx.prisma.agentCommission.findUniqueOrThrow({ where: { id: c!.id } });
      expect(after.status).toBe('REVERSED');
      expect(after.reversalLedgerTxId).not.toBeNull();
      expect(await balance(ctx, 'REVENUE:SERVICE_FEES')).toBe(fees - order.feeKobo);
      // Commission taken back from the wallet; the refund of the order then lands in it.
      await jobs(ctx).drainInline();
      const refund = await ctx.prisma.refund.findFirstOrThrow({ where: { orderId: order.id } });
      expect(refund.amountKobo).toBe(order.totalKobo);
      if (refund.status === 'COMPLETED')
        expect(await walletBalance(agent.userId)).toBe(walletAfterSale - 980n + order.totalKobo);

      // Twice is refused.
      await ctx
        .http()
        .post(`/api/v1/admin/orders/${order.id}/reverse-delivery`)
        .set(auth(ops))
        .send({ providerReversalConfirmed: true, reason: 'Provider reversed the top-up again' })
        .expect(409);
    } finally {
      await setSetting(ctx, 'commissions.hold_hours', 24);
    }
  });

  it('a clawback the wallet cannot cover is owed and recovered from the next commission', async () => {
    await setSetting(ctx, 'commissions.hold_hours', 0);
    try {
      const agent = await approvedAgent();
      const first = await deliveredOrder(agent, 'AGENT');
      // Agent spends everything in the wallet.
      const w = await ctx.prisma.wallet.findFirstOrThrow({
        where: { userId: agent.userId, type: 'AGENT' },
        include: { ledgerAccount: true },
      });
      await ctx.prisma.$transaction((tx) =>
        ctx.app.get(LedgerService).post(tx, {
          kind: 'test.drain',
          idempotencyKey: `test-drain-${w.id}`,
          description: 'spend',
          entries: [
            {
              accountId: w.ledgerAccountId,
              direction: 'DEBIT',
              amountKobo: w.ledgerAccount.balanceKobo,
            },
            {
              accountCode: 'EQUITY:OWNER_CAPITAL',
              direction: 'CREDIT',
              amountKobo: w.ledgerAccount.balanceKobo,
            },
          ],
        }),
      );
      const [c] = await commissionsFor(first.id);
      await ctx.app
        .get(CommissionService)
        .reverseManually({ userId: finance.userId } as never, c!.id, 'Fraudulent sale');
      expect(await walletBalance(agent.userId)).toBe(0n);
      expect(await balance(ctx, agentReceivable(agent.agentId))).toBe(980n);

      const second = await deliveredOrder(agent, 'AGENT');
      const [c2] = await commissionsFor(second.id);
      expect(c2!.status).toBe('CREDITED');
      // The 980 commission paid the debt instead of the wallet.
      expect(await balance(ctx, agentReceivable(agent.agentId))).toBe(0n);
      expect(await walletBalance(agent.userId)).toBe(0n);
    } finally {
      await setSetting(ctx, 'commissions.hold_hours', 24);
    }
  });

  it('a PENDING commission on a reversed order is cancelled without a ledger posting', async () => {
    const agent = await approvedAgent();
    const order = await deliveredOrder(agent, 'AGENT');
    const [c] = await commissionsFor(order.id);
    await ctx.app
      .get(CommissionService)
      .reverseManually({ userId: finance.userId } as never, c!.id, 'Sale disputed');
    const r = await ctx.prisma.agentCommission.findUniqueOrThrow({ where: { id: c!.id } });
    expect(r).toMatchObject({
      status: 'REVERSED',
      reversalLedgerTxId: null,
      ledgerTransactionId: null,
    });
    expect(await ctx.app.get(CommissionService).releaseDue(new Date(Date.now() + 48 * HOUR))).toBe(
      0,
    );
  });
});

describe('agent data isolation', () => {
  it('an agent sees only their own sales, commissions and referrals', async () => {
    const a = await approvedAgent();
    const b = await approvedAgent();
    const order = await deliveredOrder(a, 'AGENT');
    const sales = await ctx.http().get('/api/v1/agents/me/sales').set(auth(b)).expect(200);
    expect(JSON.stringify(sales.body)).not.toContain(order.orderNumber);
    const comms = await ctx.http().get('/api/v1/agents/me/commissions').set(auth(b)).expect(200);
    expect(JSON.stringify(comms.body)).not.toContain(order.id);
    const csv = await ctx.http().get('/api/v1/agents/me/sales.csv').set(auth(b)).expect(200);
    expect(csv.text).not.toContain(order.orderNumber);
    const mineCsv = await ctx.http().get('/api/v1/agents/me/sales.csv').set(auth(a)).expect(200);
    expect(mineCsv.text).toContain(order.orderNumber);
    // Admin endpoints are closed to agents.
    await ctx.http().get('/api/v1/admin/commissions').set(auth(a)).expect(403);
    await ctx.http().get(`/api/v1/admin/agents/${b.agentId}`).set(auth(a)).expect(403);
    // Another agent's order is not visible through the orders API either.
    const peek = await ctx.http().get(`/api/v1/orders/${order.id}`).set(auth(b));
    expect(peek.status).toBe(404);
  });
});

describe('commission rules admin', () => {
  it('previews, then needs a second person to approve a new rule', async () => {
    const rule = {
      serviceId: fx.service.id,
      productId: fx.product.id,
      kind: 'SALE',
      bps: 5000, // 50%: far above the margin
      name: 'Too generous',
    };
    const preview = await ctx
      .http()
      .post('/api/v1/admin/commissions/rules/preview')
      .set(auth(finance))
      .send({ rule, sampleAmountsKobo: ['100000'] })
      .expect(200);
    expect(preview.body.samples[0].commissionKobo).toBe('50000');
    expect(preview.body.warnings.length).toBeGreaterThan(0);
    expect(preview.body.products.some((p: { exceedsMargin: boolean }) => p.exceedsMargin)).toBe(
      true,
    );

    await stepUp(ctx, finance);
    const req = await ctx
      .http()
      .post('/api/v1/admin/commissions/rules')
      .set(auth(finance))
      .send({
        rule: { ...rule, bps: 50, name: 'Launch promo' },
        reason: 'Launch promotion for MTN',
      })
      .expect(201);
    expect(req.body.status).toBe('PENDING_APPROVAL');
    expect(await ctx.prisma.commissionRule.count({ where: { name: 'Launch promo' } })).toBe(0);

    // The requester cannot approve their own request.
    await ctx
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalId}/approve`)
      .set(auth(finance))
      .send({})
      .expect((r) => expect(r.status).toBeGreaterThanOrEqual(400));
    await stepUp(ctx, finance2);
    await ctx
      .http()
      .post(`/api/v1/admin/approvals/${req.body.approvalId}/approve`)
      .set(auth(finance2))
      .send({})
      .expect(200);
    const created = await ctx.prisma.commissionRule.findFirstOrThrow({
      where: { name: 'Launch promo' },
    });
    expect(created.bps).toBe(50);

    // Retire: also maker-checker; the rule stops applying from approval.
    await stepUp(ctx, finance);
    const retire = await ctx
      .http()
      .post(`/api/v1/admin/commissions/rules/${created.id}/retire`)
      .set(auth(finance))
      .send({ reason: 'Promotion over' })
      .expect(200);
    await ctx
      .http()
      .post(`/api/v1/admin/approvals/${retire.body.approvalId}/approve`)
      .set(auth(finance2))
      .send({})
      .expect(200);
    const ended = await ctx.prisma.commissionRule.findUniqueOrThrow({ where: { id: created.id } });
    expect(ended.effectiveTo).not.toBeNull();

    const listed = await ctx
      .http()
      .get(`/api/v1/admin/commissions/rules?serviceId=${fx.service.id}`)
      .set(auth(finance))
      .expect(200);
    expect(listed.body.length).toBeGreaterThanOrEqual(4);
  });
});
