import { HttpStatus, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import type { PrismaTx } from '../../common/prisma/prisma.service.js';
import {
  Prisma,
  type EntryDirection,
  type LedgerAccountType,
} from '../../generated/prisma/client.js';

export interface PostingLine {
  /** System account code, e.g. `LIABILITY:ORDER_ESCROW`; or pass accountId. */
  accountCode?: string;
  accountId?: string;
  direction: EntryDirection;
  amountKobo: bigint;
}

export interface Posting {
  /** e.g. `order.paid`, `order.settled`, `refund.completed`. */
  kind: string;
  /** Deterministic key (e.g. `order:{id}:settle`): replays return the existing transaction. */
  idempotencyKey: string;
  description: string;
  orderId?: string;
  paymentRecordId?: string;
  refundId?: string;
  createdById?: string | null;
  entries: PostingLine[];
}

export const ACCOUNTS = {
  ORDER_ESCROW: 'LIABILITY:ORDER_ESCROW',
  REFUNDS_PAYABLE: 'LIABILITY:REFUNDS_PAYABLE',
  PARTNER_PAYABLE: 'LIABILITY:PARTNER_PAYABLE',
  SERVICE_MARGIN: 'REVENUE:SERVICE_MARGIN',
  SERVICE_FEES: 'REVENUE:SERVICE_FEES',
  WALLET_ADJUSTMENTS: 'EXPENSE:WALLET_ADJUSTMENTS',
  BANK_OPERATING: 'ASSET:BANK:OPERATING',
  pspClearing: (gateway: string) => `ASSET:PSP_CLEARING:${gateway}`,
  providerFloat: (providerCode: string) => `ASSET:PROVIDER_FLOAT:${providerCode}`,
} as const;

/**
 * The only writer of ledger entries. Balances are maintained by database triggers; this service
 * validates postings up front (clear errors), locks the affected accounts in a fixed order
 * (no deadlocks), and makes every posting idempotent. Must be called inside a transaction.
 */
@Injectable()
export class LedgerService {
  async post(tx: PrismaTx, posting: Posting) {
    const existing = await tx.ledgerTransaction.findUnique({
      where: { idempotencyKey: posting.idempotencyKey },
      include: { entries: true },
    });
    if (existing) return { transaction: existing, replayed: true };

    const lines = posting.entries.filter((e) => e.amountKobo !== 0n);
    if (lines.length < 2)
      throw new Error(`Posting ${posting.idempotencyKey} needs at least two non-zero entries`);
    let debits = 0n;
    let credits = 0n;
    for (const line of lines) {
      if (line.amountKobo < 0n)
        throw new Error(`Negative ledger amount in ${posting.idempotencyKey}`);
      if (line.direction === 'DEBIT') debits += line.amountKobo;
      else credits += line.amountKobo;
    }
    if (debits !== credits) {
      throw new Error(
        `Unbalanced posting ${posting.idempotencyKey}: debits ${debits} != credits ${credits}`,
      );
    }

    // Sequential: queries on one transaction connection must not overlap.
    const resolved: Array<PostingLine & { accountId: string }> = [];
    for (const l of lines) resolved.push({ ...l, accountId: await this.resolve(tx, l) });
    const ids = [...new Set(resolved.map((l) => l.accountId))].sort();
    const accounts = await tx.$queryRaw<
      Array<{
        id: string;
        code: string;
        balance_kobo: bigint;
        normal_side: EntryDirection;
        allow_negative: boolean;
      }>
    >`SELECT id, code, balance_kobo, normal_side, allow_negative FROM ledger_accounts
      WHERE id IN (${Prisma.join(ids.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;

    // Pre-check non-negative accounts so callers get a domain error rather than a CHECK violation.
    for (const acct of accounts) {
      if (acct.allow_negative) continue;
      const delta = resolved
        .filter((l) => l.accountId === acct.id)
        .reduce(
          (sum, l) => sum + (l.direction === acct.normal_side ? l.amountKobo : -l.amountKobo),
          0n,
        );
      if (acct.balance_kobo + delta < 0n) {
        throw new AppError(
          'INSUFFICIENT_BALANCE',
          acct.code.startsWith('LIABILITY:WALLET:')
            ? 'Insufficient wallet balance.'
            : 'Insufficient balance for this operation.',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
    }

    const transaction = await tx.ledgerTransaction.create({
      data: {
        kind: posting.kind,
        idempotencyKey: posting.idempotencyKey,
        description: posting.description.slice(0, 255),
        orderId: posting.orderId ?? null,
        paymentRecordId: posting.paymentRecordId ?? null,
        refundId: posting.refundId ?? null,
        createdById: posting.createdById ?? null,
      },
    });
    // Sequential inserts: the balance trigger stamps balance_after per entry in order.
    const entries = [];
    for (const l of resolved) {
      entries.push(
        await tx.ledgerEntry.create({
          data: {
            ledgerTransactionId: transaction.id,
            accountId: l.accountId,
            direction: l.direction,
            amountKobo: l.amountKobo,
          },
        }),
      );
    }
    return { transaction: { ...transaction, entries }, replayed: false };
  }

  private async resolve(tx: PrismaTx, line: PostingLine): Promise<string> {
    if (line.accountId) return line.accountId;
    if (!line.accountCode) throw new Error('Posting line needs accountCode or accountId');
    const code = line.accountCode;
    if (code.startsWith('ASSET:PROVIDER_FLOAT:')) {
      // Provider floats are created on first use; a float may go negative until topped up and reconciled.
      return (await this.ensureAccount(tx, code, `Provider float ${code.slice(21)}`, 'ASSET', true))
        .id;
    }
    const acct = await tx.ledgerAccount.findUnique({ where: { code }, select: { id: true } });
    if (!acct) throw new Error(`Ledger account not found: ${code}`);
    return acct.id;
  }

  async ensureAccount(
    tx: PrismaTx,
    code: string,
    name: string,
    type: LedgerAccountType,
    allowNegative = false,
  ) {
    const normalSide: EntryDirection = type === 'ASSET' || type === 'EXPENSE' ? 'DEBIT' : 'CREDIT';
    await tx.ledgerAccount.createMany({
      data: [{ code, name, type, normalSide, allowNegative, isSystem: true }],
      skipDuplicates: true,
    });
    return tx.ledgerAccount.findUniqueOrThrow({ where: { code } });
  }

  async balanceOf(tx: PrismaTx, code: string): Promise<bigint> {
    const acct = await tx.ledgerAccount.findUnique({
      where: { code },
      select: { balanceKobo: true },
    });
    return acct?.balanceKobo ?? 0n;
  }
}
