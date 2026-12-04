import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';

const DAY = 86_400_000;
const BATCH = 5_000;

/**
 * Automated part of the retention schedule (docs/compliance/retention-schedule.md): operational
 * records that have served their purpose are deleted every night, in small batches so the sweep
 * never holds long locks. Financial records, the ledger, audit logs, orders and documents are NOT
 * touched here: they have statutory retention periods and are handled by the documented
 * procedure, never by an automatic delete.
 */
export const RETENTION_RULES = [
  {
    table: 'otp_codes',
    keepDays: 30,
    // One-time codes live minutes; a month covers abuse investigations.
    where: `created_at < $1`,
  },
  {
    table: 'sessions',
    keepDays: 90,
    // Ended sessions (expired or revoked) are kept 90 days for security investigations.
    where: `(expires_at < $1 OR revoked_at < $1)`,
  },
  {
    table: 'idempotency_keys',
    keepDays: 1,
    where: `expires_at < $1`,
  },
  {
    table: 'outbox_events',
    keepDays: 30,
    where: `published_at < $1`,
  },
  {
    table: 'notifications',
    keepDays: 180,
    where: `created_at < $1 AND status <> 'QUEUED'`,
  },
  {
    table: 'messages',
    keepDays: 365,
    // WhatsApp message bodies are stored redacted; a year covers disputes about the bot.
    where: `created_at < $1`,
  },
  {
    table: 'webhook_events',
    keepDays: 400,
    // Processed provider callbacks: 13 months covers chargebacks and provider reconciliation.
    // The payment records and ledger postings they produced are kept separately.
    where: `processed_at < $1`,
  },
] as const;

@Injectable()
export class RetentionService implements OnModuleInit {
  private readonly logger = new Logger(RetentionService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: JobRegistry,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.registry.register({
      topic: 'ops.retention',
      queue: 'maintenance',
      attempts: 2,
      handler: async () => {
        await this.sweep();
      },
    });
    this.jobs.registerSchedule({ id: 'retention-daily', topic: 'ops.retention', everyMs: DAY });
  }

  /** Deletes expired operational records; returns how many rows each rule removed. */
  async sweep(now = new Date()): Promise<Record<string, number>> {
    const removed: Record<string, number> = {};
    for (const rule of RETENTION_RULES) {
      const cutoff = new Date(now.getTime() - rule.keepDays * DAY);
      let total = 0;
      for (;;) {
        // Table names and conditions are constants above; only the cutoff is a parameter.
        const n = await this.prisma.$executeRawUnsafe(
          `DELETE FROM "${rule.table}" WHERE id IN (SELECT id FROM "${rule.table}" WHERE ${rule.where} LIMIT ${BATCH})`,
          cutoff,
        );
        total += n;
        if (n < BATCH) break;
      }
      removed[rule.table] = total;
    }
    const sum = Object.values(removed).reduce((a, b) => a + b, 0);
    this.logger.log({ removed }, `Retention sweep removed ${sum} rows`);
    await this.audit.recordSafely({
      action: 'retention.sweep',
      actorType: 'SYSTEM',
      outcome: 'SUCCESS',
      metadata: { removed },
    });
    return removed;
  }
}
