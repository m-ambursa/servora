import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient } from '../src/generated/prisma/client.js';

/**
 * Database-level guarantees (docs/architecture/transactions.md §4.2). These hold even if
 * application code is buggy or bypassed.
 */
let prisma: PrismaClient;
let walletAcct: { id: string };
let clearing: { id: string };
let escrow: { id: string };

async function post(
  entries: Array<{ accountId: string; direction: 'DEBIT' | 'CREDIT'; amountKobo: bigint }>,
  key: string,
) {
  return prisma.ledgerTransaction.create({
    data: { kind: 'TEST', idempotencyKey: key, description: 'test', entries: { create: entries } },
    include: { entries: true },
  });
}

beforeAll(async () => {
  prisma = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL! }),
  });
  clearing = await prisma.ledgerAccount.findUniqueOrThrow({
    where: { code: 'ASSET:PSP_CLEARING:PAYSTACK' },
  });
  escrow = await prisma.ledgerAccount.findUniqueOrThrow({
    where: { code: 'LIABILITY:ORDER_ESCROW' },
  });
  walletAcct = await prisma.ledgerAccount.create({
    data: {
      code: 'LIABILITY:WALLET:test',
      name: 'Test wallet',
      type: 'LIABILITY',
      normalSide: 'CREDIT',
    },
  });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('double-entry ledger', () => {
  it('posts a balanced transaction and maintains balances via trigger', async () => {
    const txn = await post(
      [
        { accountId: clearing.id, direction: 'DEBIT', amountKobo: 100_000n },
        { accountId: walletAcct.id, direction: 'CREDIT', amountKobo: 100_000n },
      ],
      'fund-1',
    );
    const wallet = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: walletAcct.id } });
    const psp = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: clearing.id } });
    expect(wallet.balanceKobo).toBe(100_000n);
    expect(psp.balanceKobo).toBe(100_000n);
    expect(txn.entries.find((e) => e.accountId === walletAcct.id)?.balanceAfterKobo).toBe(100_000n);
  });

  it('rejects an unbalanced transaction at commit', async () => {
    await expect(
      post(
        [
          { accountId: clearing.id, direction: 'DEBIT', amountKobo: 500n },
          { accountId: walletAcct.id, direction: 'CREDIT', amountKobo: 400n },
        ],
        'unbalanced',
      ),
    ).rejects.toThrow(/unbalanced/);
    expect(await prisma.ledgerTransaction.count({ where: { idempotencyKey: 'unbalanced' } })).toBe(
      0,
    );
    // Balances unchanged because the whole transaction rolled back.
    expect(
      (await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: walletAcct.id } })).balanceKobo,
    ).toBe(100_000n);
  });

  it('rejects a transaction with a single entry or no entries', async () => {
    await expect(
      post([{ accountId: clearing.id, direction: 'DEBIT', amountKobo: 1n }], 'single'),
    ).rejects.toThrow(/at least two entries/);
    await expect(post([], 'empty')).rejects.toThrow(/at least two entries/);
  });

  it('rejects zero or negative entry amounts', async () => {
    await expect(
      post(
        [
          { accountId: clearing.id, direction: 'DEBIT', amountKobo: 0n },
          { accountId: walletAcct.id, direction: 'CREDIT', amountKobo: 0n },
        ],
        'zero',
      ),
    ).rejects.toThrow(/ledger_entries_amount_positive/);
  });

  it('prevents a wallet from going negative (insufficient balance at the database level)', async () => {
    await expect(
      post(
        [
          { accountId: walletAcct.id, direction: 'DEBIT', amountKobo: 100_001n },
          { accountId: escrow.id, direction: 'CREDIT', amountKobo: 100_001n },
        ],
        'overdraw',
      ),
    ).rejects.toThrow(/ledger_accounts_non_negative/);
    expect(
      (await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: walletAcct.id } })).balanceKobo,
    ).toBe(100_000n);
  });

  it('serialises concurrent debits so the balance is exact and never negative', async () => {
    // 100,000 kobo available; 30 concurrent debits of 5,000 → exactly 20 succeed.
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        post(
          [
            { accountId: walletAcct.id, direction: 'DEBIT', amountKobo: 5_000n },
            { accountId: escrow.id, direction: 'CREDIT', amountKobo: 5_000n },
          ],
          `concurrent-${i}`,
        ),
      ),
    );
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    expect(ok).toBe(20);
    const wallet = await prisma.ledgerAccount.findUniqueOrThrow({ where: { id: walletAcct.id } });
    expect(wallet.balanceKobo).toBe(0n);
    const sum = await prisma.ledgerEntry.aggregate({
      where: { accountId: walletAcct.id, direction: 'CREDIT' },
      _sum: { amountKobo: true },
    });
    const debits = await prisma.ledgerEntry.aggregate({
      where: { accountId: walletAcct.id, direction: 'DEBIT' },
      _sum: { amountKobo: true },
    });
    expect((sum._sum.amountKobo ?? 0n) - (debits._sum.amountKobo ?? 0n)).toBe(wallet.balanceKobo);
  });

  it('rejects duplicate postings with the same idempotency key', async () => {
    const entries = [
      { accountId: clearing.id, direction: 'DEBIT' as const, amountKobo: 1n },
      { accountId: escrow.id, direction: 'CREDIT' as const, amountKobo: 1n },
    ];
    await post(entries, 'idem-1');
    await expect(post(entries, 'idem-1')).rejects.toMatchObject({ code: 'P2002' });
  });

  it('makes ledger entries and transactions append-only', async () => {
    const entry = await prisma.ledgerEntry.findFirstOrThrow();
    await expect(
      prisma.ledgerEntry.update({ where: { id: entry.id }, data: { amountKobo: 999n } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.ledgerEntry.delete({ where: { id: entry.id } })).rejects.toThrow(
      /append-only/,
    );
    await expect(prisma.ledgerTransaction.deleteMany({})).rejects.toThrow(/append-only/);
    await expect(prisma.$executeRawUnsafe('TRUNCATE ledger_entries CASCADE')).rejects.toThrow(
      /append-only/,
    );
  });

  it('rejects direct balance edits that bypass ledger entries', async () => {
    await expect(
      prisma.ledgerAccount.update({
        where: { id: walletAcct.id },
        data: { balanceKobo: 1_000_000n },
      }),
    ).rejects.toThrow(/only change through ledger entries/);
    // Non-balance edits are allowed.
    await prisma.ledgerAccount.update({ where: { id: walletAcct.id }, data: { name: 'Renamed' } });
  });

  it('rejects accounts created with a non-zero balance', async () => {
    await expect(
      prisma.ledgerAccount.create({
        data: { code: 'X:BAD', name: 'bad', type: 'ASSET', normalSide: 'DEBIT', balanceKobo: 5n },
      }),
    ).rejects.toThrow(/zero balance/);
  });
});

describe('other integrity constraints', () => {
  it('makes audit logs append-only', async () => {
    const log = await prisma.auditLog.create({ data: { action: 'test', actorType: 'SYSTEM' } });
    await expect(
      prisma.auditLog.update({ where: { id: log.id }, data: { action: 'tampered' } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.delete({ where: { id: log.id } })).rejects.toThrow(/append-only/);
  });

  it('enforces order total consistency and the one-open-payment-per-order rule', async () => {
    const service = await prisma.service.findUniqueOrThrow({ where: { code: 'AIRTIME' } });
    const user = await prisma.user.create({ data: { phone: '+2348030000001', passwordHash: 'x' } });
    await expect(
      prisma.order.create({
        data: {
          orderNumber: 'SVR-BAD',
          userId: user.id,
          serviceId: service.id,
          channel: 'WEB',
          subtotalKobo: 1000n,
          feeKobo: 0n,
          totalKobo: 999n,
          idempotencyKey: 'k1',
        },
      }),
    ).rejects.toThrow(/orders_total_consistent/);

    const order = await prisma.order.create({
      data: {
        orderNumber: 'SVR-OK',
        userId: user.id,
        serviceId: service.id,
        channel: 'WEB',
        subtotalKobo: 1000n,
        feeKobo: 50n,
        totalKobo: 1050n,
        idempotencyKey: 'k2',
      },
    });
    await prisma.paymentRecord.create({
      data: {
        orderId: order.id,
        purpose: 'ORDER',
        gateway: 'PAYSTACK',
        reference: 'ref-1',
        expectedKobo: 1050n,
      },
    });
    await expect(
      prisma.paymentRecord.create({
        data: {
          orderId: order.id,
          purpose: 'ORDER',
          gateway: 'PAYSTACK',
          reference: 'ref-2',
          expectedKobo: 1050n,
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });

    // Same idempotency key for the same user is rejected (duplicate order protection).
    await expect(
      prisma.order.create({
        data: {
          orderNumber: 'SVR-DUP',
          userId: user.id,
          serviceId: service.id,
          channel: 'WEB',
          subtotalKobo: 1000n,
          feeKobo: 50n,
          totalKobo: 1050n,
          idempotencyKey: 'k2',
        },
      }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('enforces four-eyes approval and valid phone/email formats', async () => {
    const user = await prisma.user.create({
      data: { email: 'maker@servora.test', passwordHash: 'x' },
    });
    await expect(
      prisma.approvalRequest.create({
        data: {
          action: 'wallet.adjust',
          payload: {},
          reason: 'test',
          requestedById: user.id,
          approvedById: user.id,
          expiresAt: new Date(Date.now() + 60_000),
        },
      }),
    ).rejects.toThrow(/approval_requests_four_eyes/);
    await expect(
      prisma.user.create({ data: { phone: '08031234567', passwordHash: 'x' } }),
    ).rejects.toThrow(/users_phone_e164/);
    await expect(
      prisma.user.create({ data: { email: 'Upper@Servora.test', passwordHash: 'x' } }),
    ).rejects.toThrow(/users_email_lowercase/);
    await expect(prisma.user.create({ data: { passwordHash: 'x' } })).rejects.toThrow(
      /users_identifier_present/,
    );
  });
});
