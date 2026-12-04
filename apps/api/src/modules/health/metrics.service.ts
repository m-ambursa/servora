import { Injectable } from '@nestjs/common';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';

type Labels = Record<string, string>;
interface Sample {
  name: string;
  help: string;
  type: 'gauge';
  values: Array<{ labels?: Labels; value: number }>;
}

/** Orders that should move on by themselves within minutes; old ones need a look. */
const IN_FLIGHT = ['PAID', 'PROCESSING'] as const;
const WATCHED_ORDER_STATUSES = ['PAID', 'PROCESSING', 'REQUIRES_REVIEW', 'REFUND_PENDING'] as const;
const WATCHED_REFUND_STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'PROCESSING', 'FAILED'] as const;
const STUCK_AFTER_MS = 30 * 60_000;

/**
 * Operational gauges in the Prometheus text format, built from the database and the queues on
 * each scrape (no client library, no in-process counters to lose on restart). Counts only: no
 * customer data, references or amounts of individual transactions.
 */
@Injectable()
export class MetricsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobsService,
  ) {}

  async render(): Promise<string> {
    const now = Date.now();
    const secondsSince = (d: Date | null | undefined) =>
      d ? Math.max(0, Math.floor((now - d.getTime()) / 1000)) : 0;

    const [queues, outboxOldest, webhookStats, orders, stuck, refunds, providers, ledgerRun] =
      await Promise.all([
        this.jobs.queueStats(),
        this.prisma.outboxEvent.findFirst({
          where: { publishedAt: null, availableAt: { lte: new Date(now) } },
          orderBy: { availableAt: 'asc' },
          select: { availableAt: true },
        }),
        this.prisma.webhookEvent.aggregate({
          where: { processedAt: null, signatureValid: true },
          _count: { _all: true },
          _min: { receivedAt: true },
        }),
        this.prisma.order.groupBy({
          by: ['status'],
          where: { status: { in: [...WATCHED_ORDER_STATUSES] } },
          _count: { _all: true },
        }),
        this.prisma.order.count({
          where: {
            status: { in: [...IN_FLIGHT] },
            createdAt: { lt: new Date(now - STUCK_AFTER_MS) },
          },
        }),
        this.prisma.refund.groupBy({
          by: ['status'],
          where: { status: { in: [...WATCHED_REFUND_STATUSES] } },
          _count: { _all: true },
        }),
        this.prisma.serviceProvider.findMany({
          where: { status: 'ACTIVE' },
          select: {
            code: true,
            lastBalanceKobo: true,
            balanceCheckedAt: true,
            lowBalanceThresholdKobo: true,
          },
          orderBy: { code: 'asc' },
        }),
        this.prisma.reconciliationRun.findFirst({
          where: { kind: 'LEDGER_INVARIANTS', finishedAt: { not: null } },
          orderBy: { startedAt: 'desc' },
          select: { status: true, finishedAt: true },
        }),
      ]);

    const orderCount = new Map(orders.map((o) => [o.status as string, o._count._all]));
    const refundCount = new Map(refunds.map((r) => [r.status as string, r._count._all]));
    // Balances become floats here for the time series only; nothing computes money from them.
    const kobo = (v: bigint | null) => (v === null ? null : Number(v));

    const samples: Sample[] = [
      gauge('servora_up', 'The API answered this scrape.', [{ value: 1 }]),
      gauge(
        'servora_queue_jobs',
        'BullMQ jobs by queue and state (dead-letter included).',
        queues.queues.flatMap((q) =>
          Object.entries(q.counts).map(([state, value]) => ({
            labels: { queue: q.name, state },
            value,
          })),
        ),
      ),
      gauge('servora_outbox_pending', 'Outbox events not yet published to the queues.', [
        { value: queues.outboxPending },
      ]),
      gauge(
        'servora_outbox_oldest_due_seconds',
        'Age of the oldest outbox event that is due but unpublished (0 when none).',
        [{ value: secondsSince(outboxOldest?.availableAt) }],
      ),
      gauge('servora_webhooks_unprocessed', 'Signed webhook events stored but not yet processed.', [
        { value: webhookStats._count._all },
      ]),
      gauge(
        'servora_webhook_oldest_unprocessed_seconds',
        'Age of the oldest signed, unprocessed webhook event (0 when none).',
        [{ value: secondsSince(webhookStats._min.receivedAt) }],
      ),
      gauge(
        'servora_orders',
        'Orders in states that need the system or staff to act.',
        WATCHED_ORDER_STATUSES.map((status) => ({
          labels: { status },
          value: orderCount.get(status) ?? 0,
        })),
      ),
      gauge(
        'servora_orders_in_flight_over_30m',
        'Paid or processing orders created more than 30 minutes ago.',
        [{ value: stuck }],
      ),
      gauge(
        'servora_refunds',
        'Refunds waiting on approval, in progress or failed.',
        WATCHED_REFUND_STATUSES.map((status) => ({
          labels: { status },
          value: refundCount.get(status) ?? 0,
        })),
      ),
      gauge(
        'servora_provider_balance_kobo',
        'Float balance last reported by each active provider.',
        providers.flatMap((p) => {
          const v = kobo(p.lastBalanceKobo);
          return v === null ? [] : [{ labels: { provider: p.code }, value: v }];
        }),
      ),
      gauge(
        'servora_provider_low_balance_threshold_kobo',
        'Alert level set for each active provider.',
        providers.flatMap((p) => {
          const v = kobo(p.lowBalanceThresholdKobo);
          return v === null ? [] : [{ labels: { provider: p.code }, value: v }];
        }),
      ),
      gauge(
        'servora_provider_balance_age_seconds',
        'Seconds since each active provider balance was last checked.',
        providers.flatMap((p) =>
          p.balanceCheckedAt
            ? [{ labels: { provider: p.code }, value: secondsSince(p.balanceCheckedAt) }]
            : [],
        ),
      ),
      gauge(
        'servora_ledger_check_passed',
        '1 when the latest ledger invariant check passed, 0 when it found issues or never ran.',
        [{ value: ledgerRun?.status === 'PASSED' ? 1 : 0 }],
      ),
      gauge(
        'servora_ledger_check_age_seconds',
        'Seconds since the latest ledger invariant check finished (-1 when it never ran).',
        [{ value: ledgerRun?.finishedAt ? secondsSince(ledgerRun.finishedAt) : -1 }],
      ),
    ];
    return samples.map(format).join('');
  }
}

function gauge(name: string, help: string, values: Sample['values']): Sample {
  return { name, help, type: 'gauge', values };
}

function format(s: Sample): string {
  const lines = [`# HELP ${s.name} ${s.help}`, `# TYPE ${s.name} ${s.type}`];
  for (const v of s.values) {
    const labels = v.labels
      ? `{${Object.entries(v.labels)
          .map(
            ([k, val]) =>
              `${k}="${val.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n')}"`,
          )
          .join(',')}}`
      : '';
    lines.push(`${s.name}${labels} ${v.value}`);
  }
  return `${lines.join('\n')}\n`;
}
