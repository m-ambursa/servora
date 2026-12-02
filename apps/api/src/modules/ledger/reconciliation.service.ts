import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { ACCOUNTS } from './ledger.service.js';

interface Issue {
  entityType: string;
  entityId?: string;
  issue: string;
  details: Prisma.InputJsonObject;
}

/**
 * Read-only consistency checks over the ledger and the order/payment tables. Findings are stored
 * as reconciliation items for finance to investigate; nothing is auto-corrected.
 */
@Injectable()
export class ReconciliationService implements OnModuleInit {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: JobRegistry,
    private readonly jobs: JobsService,
  ) {}

  onModuleInit(): void {
    this.registry.register({
      topic: 'ledger.invariants',
      queue: 'maintenance',
      attempts: 1,
      handler: async () => {
        await this.runLedgerInvariants();
      },
    });
    this.jobs.registerSchedule({
      id: 'ledger-invariants-daily',
      topic: 'ledger.invariants',
      everyMs: 24 * 3_600_000,
    });
  }

  async runLedgerInvariants() {
    const startedAt = new Date();
    const issues: Issue[] = [];

    // 1. Cached balance equals the sum of entries for every account.
    const drift = await this.prisma.$queryRaw<
      Array<{ id: string; code: string; cached: bigint; computed: bigint }>
    >`
      SELECT a.id, a.code, a.balance_kobo AS cached,
             COALESCE(SUM(CASE WHEN e.direction = a.normal_side THEN e.amount_kobo ELSE -e.amount_kobo END), 0)::bigint AS computed
      FROM ledger_accounts a LEFT JOIN ledger_entries e ON e.account_id = a.id
      GROUP BY a.id HAVING a.balance_kobo <> COALESCE(SUM(CASE WHEN e.direction = a.normal_side THEN e.amount_kobo ELSE -e.amount_kobo END), 0)`;
    for (const d of drift) {
      issues.push({
        entityType: 'ledger_account',
        entityId: d.id,
        issue: 'BALANCE_DRIFT',
        details: { code: d.code, cached: String(d.cached), computed: String(d.computed) },
      });
    }

    // 2. Trial balance: total debits equal total credits.
    const [totals] = await this.prisma.$queryRaw<Array<{ debits: bigint; credits: bigint }>>`
      SELECT COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'DEBIT'), 0)::bigint AS debits,
             COALESCE(SUM(amount_kobo) FILTER (WHERE direction = 'CREDIT'), 0)::bigint AS credits
      FROM ledger_entries`;
    if (totals && totals.debits !== totals.credits) {
      issues.push({
        entityType: 'ledger',
        issue: 'TRIAL_BALANCE_MISMATCH',
        details: { debits: String(totals.debits), credits: String(totals.credits) },
      });
    }

    // 3. Escrow per order matches its state: fully held while in flight, zero once closed.
    const escrow = await this.prisma.$queryRaw<
      Array<{ id: string; status: string; total_kobo: bigint; held: bigint }>
    >`
      SELECT o.id, o.status::text AS status, o.total_kobo,
             COALESCE(SUM(CASE WHEN e.direction = 'CREDIT' THEN e.amount_kobo ELSE -e.amount_kobo END), 0)::bigint AS held
      FROM orders o
      JOIN ledger_transactions t ON t.order_id = o.id
      JOIN ledger_entries e ON e.ledger_transaction_id = t.id
      JOIN ledger_accounts a ON a.id = e.account_id AND a.code = ${ACCOUNTS.ORDER_ESCROW}
      GROUP BY o.id`;
    for (const o of escrow) {
      const expectHeld = ['PAID', 'PROCESSING'].includes(o.status);
      const expectZero = ['SUCCESS', 'REFUNDED', 'CANCELLED'].includes(o.status);
      if ((expectHeld && o.held !== o.total_kobo) || (expectZero && o.held !== 0n) || o.held < 0n) {
        issues.push({
          entityType: 'order',
          entityId: o.id,
          issue: 'ESCROW_MISMATCH',
          details: { status: o.status, total: String(o.total_kobo), held: String(o.held) },
        });
      }
    }

    // 4. Every successful gateway payment is posted.
    const unposted = await this.prisma.$queryRaw<Array<{ id: string; reference: string }>>`
      SELECT p.id, p.reference FROM payment_records p
      WHERE p.status = 'SUCCESS' AND p.gateway <> 'WALLET'
        AND NOT EXISTS (SELECT 1 FROM ledger_transactions t WHERE t.payment_record_id = p.id)`;
    for (const p of unposted) {
      issues.push({
        entityType: 'payment_record',
        entityId: p.id,
        issue: 'PAYMENT_NOT_POSTED',
        details: { reference: p.reference },
      });
    }

    const run = await this.prisma.reconciliationRun.create({
      data: {
        kind: 'LEDGER_INVARIANTS',
        periodFrom: new Date(0),
        periodTo: startedAt,
        status: issues.length === 0 ? 'PASSED' : 'ISSUES_FOUND',
        summary: { issues: issues.length, accountsChecked: true },
        startedAt,
        finishedAt: new Date(),
        items: { create: issues },
      },
    });
    if (issues.length > 0)
      this.logger.error(
        { runId: run.id, issues: issues.length },
        'Ledger invariant check found issues',
      );
    return { runId: run.id, status: run.status, issues: issues.length };
  }
}
