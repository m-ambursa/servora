import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ReservedAccountsService } from '../src/modules/payments/reserved-accounts.service.js';
import { approvedAgent } from './support/agents.js';
import { jobs } from './support/commerce.js';
import { FakeMonnify } from './support/fake-monnify.js';
import {
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
} from './support/test-app.js';

let ctx: TestContext;
let monnify: FakeMonnify;
let admin: Awaited<ReturnType<typeof createStaff>>;
type Who = { accessToken: string; ip: string };
const auth = (c: Who) => ({ Authorization: `Bearer ${c.accessToken}`, 'X-Forwarded-For': c.ip });
const BVN = '22345678901';

beforeAll(async () => {
  monnify = new FakeMonnify();
  await monnify.start();
  ctx = await createTestContext({
    MONNIFY_API_KEY: monnify.apiKey,
    MONNIFY_SECRET_KEY: monnify.secretKey,
    MONNIFY_CONTRACT_CODE: monnify.contractCode,
    MONNIFY_BASE_URL: monnify.url,
  });
  admin = await createStaff(ctx, ['SUPER_ADMIN']);
});

afterAll(async () => {
  await ctx.close();
  await monnify.stop();
});

const open = (who: Who, body: Record<string, unknown>) =>
  ctx.http().post('/api/v1/wallet/reserved-account').set(auth(who)).send(body);

const postWebhook = (body: string, signature?: string) => {
  const req = ctx.http().post('/api/v1/webhooks/monnify').set('Content-Type', 'application/json');
  if (signature !== undefined) req.set('monnify-signature', signature);
  return req.send(body);
};

async function agentWallet(userId: string) {
  return ctx.prisma.wallet.findFirstOrThrow({
    where: { userId, type: 'AGENT' },
    include: { ledgerAccount: true },
  });
}

async function agentWithAccount() {
  const agent = await approvedAgent(ctx, admin.userId);
  const res = await open(agent, { idType: 'BVN', idNumber: BVN, email: 'ada@example.com' });
  expect(res.status).toBe(200);
  const w = await agentWallet(agent.userId);
  const row = await ctx.prisma.reservedAccount.findUniqueOrThrow({
    where: { walletId_gateway: { walletId: w.id, gateway: 'MONNIFY' } },
  });
  return { agent, wallet: w, row, res };
}

describe('opening a dedicated account', () => {
  it('is for agents only', async () => {
    const customer = await createCustomer(ctx);
    const res = await open(customer, { idType: 'BVN', idNumber: BVN, email: 'a@example.com' });
    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body)).toContain('AGENTS_ONLY');
  });

  it('needs an email when the account has none', async () => {
    const agent = await approvedAgent(ctx, admin.userId);
    const res = await open(agent, { idType: 'NIN', idNumber: '12345678901' });
    expect(res.status).toBe(422);
  });

  it('opens once, returns bank details, and never stores the BVN', async () => {
    const { agent, res } = await agentWithAccount();
    expect(res.body.accounts).toHaveLength(2);
    expect(res.body.accounts[0].accountNumber).toMatch(/^\d{10}$/);
    // The BVN went to Monnify, and nowhere in our database.
    expect(monnify.bodies.some((b) => b.includes(BVN))).toBe(true);
    const leaks = await ctx.prisma.$queryRawUnsafe<Array<{ n: bigint }>>(
      `SELECT (SELECT count(*) FROM reserved_accounts WHERE accounts::text LIKE $1)
            + (SELECT count(*) FROM audit_logs WHERE coalesce(metadata::text,'') LIKE $1) AS n`,
      `%${BVN}%`,
    );
    expect(leaks[0]!.n).toBe(0n);

    const creates = monnify.calls.filter(
      (c) => c === 'POST /api/v2/bank-transfer/reserved-accounts',
    ).length;
    const again = await open(agent, { idType: 'BVN', idNumber: BVN });
    expect(again.status).toBe(200);
    expect(again.body.accounts).toEqual(res.body.accounts);
    expect(
      monnify.calls.filter((c) => c === 'POST /api/v2/bank-transfer/reserved-accounts').length,
    ).toBe(creates);
    const got = await ctx
      .http()
      .get('/api/v1/wallet/reserved-account')
      .set(auth(agent))
      .expect(200);
    expect(got.body.accounts).toHaveLength(1);
  });

  it('reports a refused BVN without creating anything', async () => {
    const agent = await approvedAgent(ctx, admin.userId);
    const res = await open(agent, {
      idType: 'BVN',
      idNumber: '00000000000',
      email: 'x@example.com',
    });
    expect(res.status).toBe(422);
    expect(JSON.stringify(res.body)).toContain('RESERVED_ACCOUNT_REFUSED');
    const w = await agentWallet(agent.userId);
    expect(await ctx.prisma.reservedAccount.count({ where: { walletId: w.id } })).toBe(0);
  });

  it('recovers an account whose create response was lost by looking it up', async () => {
    monnify.loseNextCreateResponse = true;
    const agent = await approvedAgent(ctx, admin.userId);
    const res = await open(agent, { idType: 'BVN', idNumber: BVN, email: 'y@example.com' });
    expect(res.status).toBe(200);
    expect(res.body.accounts).toHaveLength(2);
  });
});

describe('transfers into the account', () => {
  it('credits the wallet once, after verifying with Monnify', async () => {
    const { wallet, row } = await agentWithAccount();
    const before = wallet.ledgerAccount.balanceKobo;
    const t = monnify.transfer(row.accountReference, 2_500_050n);
    await postWebhook(t.body, monnify.sign(t.body)).expect(200);
    const dup = await postWebhook(t.body, monnify.sign(t.body)).expect(200);
    expect(dup.body.duplicate).toBe(true);
    await jobs(ctx).drainInline();
    // A replay of the job itself does not double-credit either.
    await ctx.app.get(ReservedAccountsService).processTransfer('MONNIFY', t.transactionReference);

    const after = await agentWallet(wallet.userId!);
    expect(after.ledgerAccount.balanceKobo).toBe(before + 2_500_050n);
    const payment = await ctx.prisma.paymentRecord.findFirstOrThrow({
      where: { gatewayReference: t.transactionReference },
    });
    expect(payment).toMatchObject({
      status: 'SUCCESS',
      purpose: 'WALLET_FUNDING',
      paidKobo: 2_500_050n,
    });
    expect(JSON.stringify(payment.verificationPayload)).not.toContain('PAYER PERSON');
    expect(monnify.calls).toContain(
      `GET /api/v2/transactions/${encodeURIComponent(t.transactionReference)}`,
    );
  });

  it('rejects forged webhooks and never credits what Monnify does not confirm', async () => {
    const { wallet, row } = await agentWithAccount();
    const before = wallet.ledgerAccount.balanceKobo;
    const t = monnify.transfer(row.accountReference, 1_000_000n);
    await postWebhook(t.body, 'ab'.repeat(64)).expect(401);
    await postWebhook(t.body).expect(401);

    // Correctly signed, but Monnify has no such transaction (or it is not paid).
    monnify.transfers.delete(t.transactionReference);
    await postWebhook(t.body, monnify.sign(t.body)).expect(200);
    const failed = monnify.transfer(row.accountReference, 700_000n, { status: 'FAILED' });
    await postWebhook(failed.body, monnify.sign(failed.body)).expect(200);
    const foreign = monnify.transfer('SVRWNOTOURS', 900_000n, { currencyCode: 'NGN' });
    await postWebhook(foreign.body, monnify.sign(foreign.body)).expect(200);
    await jobs(ctx).drainInline();

    expect((await agentWallet(wallet.userId!)).ledgerAccount.balanceKobo).toBe(before);
    const unknown = await ctx.prisma.auditLog.count({
      where: { action: 'payment.reserved_unknown_account' },
    });
    expect(unknown).toBeGreaterThanOrEqual(1);
  });

  it('a non-naira transfer is held for review, not credited', async () => {
    const { wallet, row } = await agentWithAccount();
    const t = monnify.transfer(row.accountReference, 500_000n, { currencyCode: 'USD' });
    await postWebhook(t.body, monnify.sign(t.body)).expect(200);
    await jobs(ctx).drainInline();
    expect((await agentWallet(wallet.userId!)).ledgerAccount.balanceKobo).toBe(
      wallet.ledgerAccount.balanceKobo,
    );
    const p = await ctx.prisma.paymentRecord.findFirstOrThrow({
      where: { gatewayReference: t.transactionReference },
    });
    expect(p.status).toBe('REQUIRES_REVIEW');
  });
});
