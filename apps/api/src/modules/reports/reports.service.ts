import { Injectable } from '@nestjs/common';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { toCsv } from '../../common/reporting/csv.js';
import { lagosDayStart, lagosRange, lagosToday } from '../../common/reporting/date-range.js';
import { Prisma } from '../../generated/prisma/client.js';
import { ACCOUNTS } from '../ledger/ledger.service.js';
import { COMMISSION_EXPENSE } from '../commissions/commission.service.js';

interface Range {
  from?: string | undefined;
  to?: string | undefined;
}

/** Success rate as a percentage with one decimal; null when nothing settled. */
const pct = (ok: number, failed: number) =>
  ok + failed === 0 ? null : Number(((ok / (ok + failed)) * 100).toFixed(1));

/** Report figures in naira for CSV (kobo stays exact in JSON). */
const naira = (k: bigint) => {
  const neg = k < 0n;
  const a = neg ? -k : k;
  return `${neg ? '-' : ''}${a / 100n}.${(a % 100n).toString().padStart(2, '0')}`;
};

/**
 * Read-only figures for the back office (ADR-0018).
 *
 * Money comes from the ledger, not from order totals: margin, fees and commission are the net
 * of the revenue and expense accounts over the range, so reversals and refunds are already
 * netted in. Days are Lagos calendar days.
 */
@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Today (Lagos), the last 7 days, and what needs someone's attention now. */
  async overview(now = new Date()) {
    const today = lagosToday(now);
    const todayStart = lagosDayStart(today);
    const weekStart = new Date(todayStart.getTime() - 6 * 86_400_000);
    const sales = (gte: Date) =>
      this.prisma.order.aggregate({
        where: { status: 'SUCCESS', completedAt: { gte } },
        _count: true,
        _sum: { totalKobo: true },
      });
    const [
      todaySales,
      weekSales,
      todayFailed,
      weekFailed,
      review,
      stuck,
      refundsPending,
      approvalsPending,
      ticketsOpen,
      agentsPending,
      orgsPending,
      requestsOpen,
      reconOpen,
      newCustomers,
      providers,
      weekMargin,
    ] = await Promise.all([
      sales(todayStart),
      sales(weekStart),
      this.prisma.order.count({ where: { status: 'FAILED', updatedAt: { gte: todayStart } } }),
      this.prisma.order.count({ where: { status: 'FAILED', updatedAt: { gte: weekStart } } }),
      this.prisma.order.count({ where: { status: 'REQUIRES_REVIEW' } }),
      this.prisma.order.count({
        where: {
          status: { in: ['PAID', 'PROCESSING'] },
          updatedAt: { lt: new Date(now.getTime() - 15 * 60_000) },
        },
      }),
      this.prisma.refund.count({ where: { status: { in: ['PENDING_APPROVAL', 'FAILED'] } } }),
      this.prisma.approvalRequest.count({ where: { status: 'PENDING' } }),
      this.prisma.supportTicket.count({ where: { status: { in: ['OPEN', 'ESCALATED'] } } }),
      this.prisma.agent.count({ where: { status: 'PENDING' } }),
      this.prisma.organization.count({ where: { status: 'PENDING_VERIFICATION' } }),
      this.prisma.serviceRequest.count({
        where: { status: { in: ['SUBMITTED', 'UNDER_REVIEW'] } },
      }),
      this.prisma.reconciliationItem.count({ where: { resolvedAt: null } }),
      this.prisma.user.count({
        where: { createdAt: { gte: weekStart }, customerProfile: { isNot: null } },
      }),
      this.providerFloats(),
      this.ledgerNet([ACCOUNTS.SERVICE_MARGIN, ACCOUNTS.SERVICE_FEES], weekStart, now),
    ]);
    return {
      asOf: now.toISOString(),
      today: {
        deliveredCount: todaySales._count,
        deliveredValueKobo: kobo(todaySales._sum.totalKobo ?? 0n),
        failedCount: todayFailed,
        successRatePct: pct(todaySales._count, todayFailed),
      },
      last7Days: {
        deliveredCount: weekSales._count,
        deliveredValueKobo: kobo(weekSales._sum.totalKobo ?? 0n),
        failedCount: weekFailed,
        successRatePct: pct(weekSales._count, weekFailed),
        grossProfitKobo: kobo(weekMargin),
        newCustomers,
      },
      attention: {
        ordersInReview: review,
        ordersStuck: stuck,
        refunds: refundsPending,
        approvals: approvalsPending,
        supportTickets: ticketsOpen,
        agentApplications: agentsPending,
        businessVerifications: orgsPending,
        serviceRequests: requestsOpen,
        reconciliationItems: reconOpen,
        lowFloatProviders: providers.filter((p) => p.low).length,
      },
      providerFloats: providers,
    };
  }

  private async providerFloats() {
    const providers = await this.prisma.serviceProvider.findMany({
      where: { status: { not: 'DISABLED' } },
      select: { code: true, name: true, status: true, lowBalanceThresholdKobo: true },
      orderBy: { name: 'asc' },
    });
    const accounts = await this.prisma.ledgerAccount.findMany({
      where: { code: { in: providers.map((p) => ACCOUNTS.providerFloat(p.code)) } },
      select: { code: true, balanceKobo: true },
    });
    const bal = new Map(accounts.map((a) => [a.code, a.balanceKobo]));
    return providers.map((p) => {
      const b = bal.get(ACCOUNTS.providerFloat(p.code)) ?? 0n;
      return {
        code: p.code,
        name: p.name,
        status: p.status,
        floatKobo: kobo(b),
        thresholdKobo: p.lowBalanceThresholdKobo === null ? null : kobo(p.lowBalanceThresholdKobo),
        low: p.lowBalanceThresholdKobo !== null && b < p.lowBalanceThresholdKobo,
      };
    });
  }

  /** Net movement on the accounts in their normal direction (credit for revenue). */
  private async ledgerNet(codes: string[], gte: Date, lt: Date): Promise<bigint> {
    const rows = await this.prisma.$queryRaw<Array<{ net: bigint | null }>>`
      SELECT COALESCE(SUM(CASE WHEN e.direction = a.normal_side THEN e.amount_kobo
                               ELSE -e.amount_kobo END), 0)::bigint AS net
        FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
       WHERE a.code IN (${Prisma.join(codes)}) AND e.created_at >= ${gte} AND e.created_at < ${lt}`;
    return rows[0]?.net ?? 0n;
  }

  /**
   * Revenue and margin by Lagos day and by service. Sales are delivered orders by completion
   * date; margin, fees and commission are ledger movements in the range (so a later reversal
   * reduces the day it happened, as in the accounts).
   */
  async revenue(q: Range) {
    const r = lagosRange(q.from, q.to, { defaultDays: 30, maxDays: 366 });
    const codes = [ACCOUNTS.SERVICE_MARGIN, ACCOUNTS.SERVICE_FEES, COMMISSION_EXPENSE];
    const [salesByDay, ledgerByDay, salesBySvc, ledgerBySvc, refunds] = await Promise.all([
      this.prisma.$queryRaw<Array<{ day: string; count: number; value: bigint }>>`
        SELECT to_char(o.completed_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') AS day,
               COUNT(*)::int AS count, SUM(o.total_kobo)::bigint AS value
          FROM orders o
         WHERE o.status = 'SUCCESS' AND o.completed_at >= ${r.gte} AND o.completed_at < ${r.lt}
         GROUP BY 1`,
      this.prisma.$queryRaw<Array<{ day: string; code: string; net: bigint }>>`
        SELECT to_char(e.created_at AT TIME ZONE 'Africa/Lagos', 'YYYY-MM-DD') AS day, a.code,
               SUM(CASE WHEN e.direction = a.normal_side THEN e.amount_kobo
                        ELSE -e.amount_kobo END)::bigint AS net
          FROM ledger_entries e JOIN ledger_accounts a ON a.id = e.account_id
         WHERE a.code IN (${Prisma.join(codes)})
           AND e.created_at >= ${r.gte} AND e.created_at < ${r.lt}
         GROUP BY 1, 2`,
      this.prisma.$queryRaw<Array<{ service: string; count: number; value: bigint }>>`
        SELECT s.name AS service, COUNT(*)::int AS count, SUM(o.total_kobo)::bigint AS value
          FROM orders o JOIN services s ON s.id = o.service_id
         WHERE o.status = 'SUCCESS' AND o.completed_at >= ${r.gte} AND o.completed_at < ${r.lt}
         GROUP BY 1`,
      this.prisma.$queryRaw<Array<{ service: string; code: string; net: bigint }>>`
        SELECT s.name AS service, a.code,
               SUM(CASE WHEN e.direction = a.normal_side THEN e.amount_kobo
                        ELSE -e.amount_kobo END)::bigint AS net
          FROM ledger_entries e
          JOIN ledger_accounts a ON a.id = e.account_id
          JOIN ledger_transactions t ON t.id = e.ledger_transaction_id
          JOIN orders o ON o.id = t.order_id
          JOIN services s ON s.id = o.service_id
         WHERE a.code IN (${Prisma.join(codes)})
           AND e.created_at >= ${r.gte} AND e.created_at < ${r.lt}
         GROUP BY 1, 2`,
      this.prisma.refund.aggregate({
        where: { status: 'COMPLETED', completedAt: { gte: r.gte, lt: r.lt } },
        _count: true,
        _sum: { amountKobo: true },
      }),
    ]);

    const blank = () => ({ count: 0, value: 0n, margin: 0n, fees: 0n, commission: 0n });
    const add = (
      m: Map<string, ReturnType<typeof blank>>,
      key: string,
      f: (x: ReturnType<typeof blank>) => void,
    ) => {
      const x = m.get(key) ?? blank();
      f(x);
      m.set(key, x);
    };
    const book = (x: ReturnType<typeof blank>, code: string, net: bigint) => {
      if (code === ACCOUNTS.SERVICE_MARGIN) x.margin += net;
      else if (code === ACCOUNTS.SERVICE_FEES) x.fees += net;
      else x.commission += net;
    };
    const days = new Map<string, ReturnType<typeof blank>>();
    for (let d = r.gte.getTime(); d < r.lt.getTime(); d += 86_400_000)
      days.set(lagosToday(new Date(d)), blank());
    for (const s of salesByDay)
      add(days, s.day, (x) => {
        x.count += s.count;
        x.value += s.value;
      });
    for (const l of ledgerByDay) add(days, l.day, (x) => book(x, l.code, l.net));
    const svcs = new Map<string, ReturnType<typeof blank>>();
    for (const s of salesBySvc)
      add(svcs, s.service, (x) => {
        x.count += s.count;
        x.value += s.value;
      });
    for (const l of ledgerBySvc) add(svcs, l.service, (x) => book(x, l.code, l.net));

    const out = (x: ReturnType<typeof blank>) => ({
      deliveredCount: x.count,
      salesKobo: kobo(x.value),
      marginKobo: kobo(x.margin),
      feesKobo: kobo(x.fees),
      commissionKobo: kobo(x.commission),
      grossProfitKobo: kobo(x.margin + x.fees - x.commission),
    });
    const total = blank();
    for (const x of days.values()) {
      total.count += x.count;
      total.value += x.value;
      total.margin += x.margin;
      total.fees += x.fees;
      total.commission += x.commission;
    }
    return {
      range: { from: r.from, to: r.to },
      totals: {
        ...out(total),
        refundsCompletedCount: refunds._count,
        refundsCompletedKobo: kobo(refunds._sum.amountKobo ?? 0n),
      },
      byDay: [...days.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, x]) => ({ day, ...out(x) })),
      byService: [...svcs.entries()]
        .sort(([, a], [, b]) => (b.value > a.value ? 1 : b.value < a.value ? -1 : 0))
        .map(([service, x]) => ({ service, ...out(x) })),
    };
  }

  async revenueCsv(q: Range) {
    const r = await this.revenue(q);
    const n = (s: string) => naira(BigInt(s));
    return {
      filename: `servora-revenue-${r.range.from}-to-${r.range.to}.csv`,
      csv: toCsv(
        [
          'Day',
          'Delivered orders',
          'Sales (NGN)',
          'Margin (NGN)',
          'Fees (NGN)',
          'Commission (NGN)',
          'Gross profit (NGN)',
        ],
        r.byDay.map((d) => [
          d.day,
          d.deliveredCount,
          n(d.salesKobo),
          n(d.marginKobo),
          n(d.feesKobo),
          n(d.commissionKobo),
          n(d.grossProfitKobo),
        ]),
      ),
    };
  }

  /**
   * Provider performance: attempts started in the range. Success rate counts only settled
   * attempts (SUCCESS / FAILED); PENDING and UNKNOWN are shown separately.
   */
  async providers(q: Range) {
    const r = lagosRange(q.from, q.to, { defaultDays: 30, maxDays: 366 });
    const rows = await this.prisma.$queryRaw<
      Array<{
        code: string;
        name: string;
        attempts: number;
        success: number;
        failed: number;
        pending: number;
        unknown: number;
        requeries: number;
        avg_ms: number | null;
        p95_ms: number | null;
        cost: bigint;
      }>
    >`
      SELECT p.code, p.name,
             COUNT(*)::int AS attempts,
             COUNT(*) FILTER (WHERE t.status = 'SUCCESS')::int AS success,
             COUNT(*) FILTER (WHERE t.status = 'FAILED')::int AS failed,
             COUNT(*) FILTER (WHERE t.status = 'PENDING')::int AS pending,
             COUNT(*) FILTER (WHERE t.status = 'UNKNOWN')::int AS unknown,
             COALESCE(SUM(t.requery_count), 0)::int AS requeries,
             ROUND(AVG(t.latency_ms))::int AS avg_ms,
             (percentile_cont(0.95) WITHIN GROUP (ORDER BY t.latency_ms))::int AS p95_ms,
             COALESCE(SUM(t.cost_kobo) FILTER (WHERE t.status = 'SUCCESS'), 0)::bigint AS cost
        FROM provider_transactions t JOIN service_providers p ON p.id = t.provider_id
       WHERE t.created_at >= ${r.gte} AND t.created_at < ${r.lt}
       GROUP BY p.code, p.name
       ORDER BY attempts DESC, p.code`;
    return {
      range: { from: r.from, to: r.to },
      providers: rows.map((x) => ({
        code: x.code,
        name: x.name,
        attempts: x.attempts,
        success: x.success,
        failed: x.failed,
        pending: x.pending,
        unknown: x.unknown,
        successRatePct: pct(x.success, x.failed),
        requeries: x.requeries,
        avgLatencyMs: x.avg_ms,
        p95LatencyMs: x.p95_ms,
        reportedCostKobo: kobo(x.cost),
      })),
    };
  }

  async providersCsv(q: Range) {
    const r = await this.providers(q);
    return {
      filename: `servora-providers-${r.range.from}-to-${r.range.to}.csv`,
      csv: toCsv(
        [
          'Provider',
          'Attempts',
          'Delivered',
          'Failed',
          'Pending',
          'Unknown',
          'Success rate (%)',
          'Requeries',
          'Average latency (ms)',
          'p95 latency (ms)',
        ],
        r.providers.map((p) => [
          p.name,
          p.attempts,
          p.success,
          p.failed,
          p.pending,
          p.unknown,
          p.successRatePct,
          p.requeries,
          p.avgLatencyMs,
          p.p95LatencyMs,
        ]),
      ),
    };
  }

  /** Agent performance: delivered sales and commission earned in the range, top first. */
  async agents(q: Range & { limit?: number | undefined }) {
    const r = lagosRange(q.from, q.to, { defaultDays: 30, maxDays: 366 });
    const limit = Math.min(q.limit ?? 50, 500);
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        business_name: string;
        referral_code: string;
        tier: string;
        status: string;
        sales: number;
        value: bigint;
        sale_comm: bigint;
        ref_comm: bigint;
        reversed: bigint;
        referred: number;
      }>
    >`
      WITH s AS (
        SELECT o.agent_id, COUNT(*)::int AS sales, SUM(o.total_kobo)::bigint AS value
          FROM orders o
         WHERE o.status = 'SUCCESS' AND o.agent_id IS NOT NULL
           AND o.completed_at >= ${r.gte} AND o.completed_at < ${r.lt}
         GROUP BY o.agent_id),
      c AS (
        SELECT c.agent_id,
               COALESCE(SUM(c.amount_kobo) FILTER (WHERE c.kind = 'SALE' AND c.status <> 'REVERSED'), 0)::bigint AS sale_comm,
               COALESCE(SUM(c.amount_kobo) FILTER (WHERE c.kind = 'REFERRAL' AND c.status <> 'REVERSED'), 0)::bigint AS ref_comm,
               COALESCE(SUM(c.amount_kobo) FILTER (WHERE c.status = 'REVERSED'), 0)::bigint AS reversed
          FROM agent_commissions c
         WHERE c.created_at >= ${r.gte} AND c.created_at < ${r.lt}
         GROUP BY c.agent_id),
      u AS (
        SELECT referred_by_agent_id AS agent_id, COUNT(*)::int AS referred
          FROM users
         WHERE referred_by_agent_id IS NOT NULL
           AND referred_at >= ${r.gte} AND referred_at < ${r.lt}
         GROUP BY 1)
      SELECT a.id, a.business_name, a.referral_code, a.tier, a.status::text AS status,
             COALESCE(s.sales, 0) AS sales, COALESCE(s.value, 0)::bigint AS value,
             COALESCE(c.sale_comm, 0)::bigint AS sale_comm,
             COALESCE(c.ref_comm, 0)::bigint AS ref_comm,
             COALESCE(c.reversed, 0)::bigint AS reversed,
             COALESCE(u.referred, 0) AS referred
        FROM agents a
        LEFT JOIN s ON s.agent_id = a.id
        LEFT JOIN c ON c.agent_id = a.id
        LEFT JOIN u ON u.agent_id = a.id
       WHERE s.agent_id IS NOT NULL OR c.agent_id IS NOT NULL OR u.agent_id IS NOT NULL
       ORDER BY value DESC, sales DESC, a.business_name
       LIMIT ${limit}`;
    return {
      range: { from: r.from, to: r.to },
      agents: rows.map((x) => ({
        id: x.id,
        businessName: x.business_name,
        referralCode: x.referral_code,
        tier: x.tier,
        status: x.status,
        deliveredCount: x.sales,
        salesKobo: kobo(x.value),
        saleCommissionKobo: kobo(x.sale_comm),
        referralCommissionKobo: kobo(x.ref_comm),
        reversedCommissionKobo: kobo(x.reversed),
        customersReferred: x.referred,
      })),
    };
  }

  async agentsCsv(q: Range) {
    const r = await this.agents({ ...q, limit: 500 });
    return {
      filename: `servora-agents-${r.range.from}-to-${r.range.to}.csv`,
      csv: toCsv(
        [
          'Agent',
          'Code',
          'Tier',
          'Status',
          'Delivered orders',
          'Sales (NGN)',
          'Sale commission (NGN)',
          'Referral commission (NGN)',
          'Reversed (NGN)',
          'Customers referred',
        ],
        r.agents.map((a) => [
          a.businessName,
          a.referralCode,
          a.tier,
          a.status,
          a.deliveredCount,
          naira(BigInt(a.salesKobo)),
          naira(BigInt(a.saleCommissionKobo)),
          naira(BigInt(a.referralCommissionKobo)),
          naira(BigInt(a.reversedCommissionKobo)),
          a.customersReferred,
        ]),
      ),
    };
  }
}
