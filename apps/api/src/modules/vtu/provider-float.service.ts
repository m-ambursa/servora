import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { PERMISSIONS } from '@servora/shared';
import { AppConfig } from '../../common/config/app-config.js';
import { AppError } from '../../common/errors/app-error.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  LOW_BALANCE_ALERT_WINDOW_MS,
  VTU_PROVIDERS,
  type VtuProviderAdapter,
} from '../../integrations/vtu/vtu-provider.port.js';
import { ApprovalService } from '../approvals/approval.service.js';
import { AuditService } from '../audit/audit.service.js';
import { ACCOUNTS, LedgerService } from '../ledger/ledger.service.js';
import { NotificationService } from '../notifications/notification.service.js';

/**
 * Prepaid float held with VTU providers.
 *
 * - The provider-reported balance is polled on a schedule and stored on the provider row; falling
 *   below the configured threshold raises `provider.low_balance` (at most hourly per provider).
 *   A purchase declined for insufficient float raises the same alert.
 * - Money sent to a provider is recorded through maker–checker (`provider.float_topup`):
 *   Dr ASSET:PROVIDER_FLOAT:<code> / Cr ASSET:BANK:OPERATING.
 * - The ledger float balance can be compared with the provider-reported balance; the difference
 *   should be zero when every top-up is recorded (settlement books the provider's actual charge).
 */
@Injectable()
export class ProviderFloatService implements OnModuleInit {
  private readonly logger = new Logger(ProviderFloatService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobRegistry,
    private readonly scheduler: JobsService,
    private readonly outbox: OutboxService,
    private readonly approvals: ApprovalService,
    private readonly ledger: LedgerService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
    private readonly notifications: NotificationService,
    @Inject(VTU_PROVIDERS) private readonly adapters: VtuProviderAdapter[],
  ) {}

  onModuleInit(): void {
    this.jobs.register({
      topic: 'provider.balance_check',
      queue: 'maintenance',
      attempts: 1,
      handler: () => this.checkBalances().then(() => undefined),
    });
    this.scheduler.registerSchedule({
      id: 'provider-balance-check',
      topic: 'provider.balance_check',
      everyMs: this.config.get('PROVIDER_BALANCE_CHECK_SECONDS') * 1000,
    });
    this.jobs.register<{ providerId: string; source: string; balanceKobo?: string }>({
      topic: 'provider.low_balance',
      queue: 'maintenance',
      handler: (p) => this.onLowBalance(p),
    });
    this.approvals.register({
      action: 'provider.float_topup',
      requestPermission: PERMISSIONS.PROVIDERS_MANAGE,
      approvePermission: PERMISSIONS.RECONCILIATION_MANAGE,
      execute: async (tx, approval, approver) => {
        const p = approval.payload as {
          providerCode: string;
          amountKobo: string;
          bankReference: string;
        };
        const account = ACCOUNTS.providerFloat(p.providerCode);
        await this.ledger.ensureAccount(
          tx,
          account,
          `Provider float — ${p.providerCode}`,
          'ASSET',
          true,
        );
        const { transaction } = await this.ledger.post(tx, {
          kind: 'provider.float_topup',
          idempotencyKey: `approval:${approval.id}`,
          description: `Float top-up to ${p.providerCode} (bank ref ${p.bankReference})`,
          createdById: approver.userId,
          entries: [
            { accountCode: account, direction: 'DEBIT', amountKobo: BigInt(p.amountKobo) },
            {
              accountCode: ACCOUNTS.BANK_OPERATING,
              direction: 'CREDIT',
              amountKobo: BigInt(p.amountKobo),
            },
          ],
        });
        return {
          ledgerTransactionId: transaction.id,
          providerCode: p.providerCode,
          amountKobo: p.amountKobo,
        };
      },
    });
  }

  /** Polls every adapter that reports a balance. Provider errors are logged, never fatal. */
  async checkBalances(): Promise<
    Array<{ provider: string; balanceKobo: string | null; low: boolean }>
  > {
    const out: Array<{ provider: string; balanceKobo: string | null; low: boolean }> = [];
    for (const adapter of this.adapters) {
      if (!adapter.balance) continue;
      const row = await this.prisma.serviceProvider.findUnique({ where: { code: adapter.code } });
      if (!row) continue;
      let balance: bigint;
      try {
        balance = await adapter.balance();
      } catch (err) {
        this.logger.warn({ err, provider: adapter.code }, 'Provider balance check failed');
        out.push({ provider: adapter.code, balanceKobo: null, low: false });
        continue;
      }
      const low = row.lowBalanceThresholdKobo !== null && balance < row.lowBalanceThresholdKobo;
      await this.prisma.$transaction(async (tx) => {
        await tx.serviceProvider.update({
          where: { id: row.id },
          data: { lastBalanceKobo: balance, balanceCheckedAt: new Date() },
        });
        if (low) {
          await this.outbox.add(tx, {
            topic: 'provider.low_balance',
            dedupeKey: `provider.low_balance:${row.id}:${Math.floor(Date.now() / LOW_BALANCE_ALERT_WINDOW_MS)}`,
            payload: {
              providerId: row.id,
              source: 'balance_check',
              balanceKobo: balance.toString(),
            },
          });
        }
      });
      out.push({ provider: adapter.code, balanceKobo: balance.toString(), low });
    }
    return out;
  }

  /** Alerts staff who manage providers (in-app + email), logs a warning and audits it. */
  private async onLowBalance(p: {
    providerId: string;
    source: string;
    balanceKobo?: string;
  }): Promise<void> {
    const provider = await this.prisma.serviceProvider.findUnique({ where: { id: p.providerId } });
    if (!provider) return;
    this.logger.warn(
      {
        provider: provider.code,
        source: p.source,
        balanceKobo: p.balanceKobo ?? provider.lastBalanceKobo?.toString() ?? null,
        thresholdKobo: provider.lowBalanceThresholdKobo?.toString() ?? null,
      },
      'PROVIDER FLOAT LOW — top up required',
    );
    await this.notifications.notifyStaff(
      PERMISSIONS.PROVIDERS_MANAGE,
      'provider.low_balance',
      { providerId: provider.id, ...(p.balanceKobo ? { balanceKobo: p.balanceKobo } : {}) },
      `provider.low_balance:${provider.id}:${Math.floor(Date.now() / LOW_BALANCE_ALERT_WINDOW_MS)}`,
    );
    await this.audit.recordSafely({
      action: 'provider.low_balance',
      actorType: 'SYSTEM',
      actorId: null,
      entityType: 'service_provider',
      entityId: provider.id,
      metadata: { source: p.source, balanceKobo: p.balanceKobo ?? null },
    });
  }

  async report(providerId: string) {
    const provider = await this.prisma.serviceProvider.findUnique({ where: { id: providerId } });
    if (!provider) throw AppError.notFound('PROVIDER_NOT_FOUND', 'Provider not found');
    const ledgerKobo = await this.ledger.balanceOf(
      this.prisma,
      ACCOUNTS.providerFloat(provider.code),
    );
    return {
      providerId: provider.id,
      code: provider.code,
      reportedBalanceKobo: provider.lastBalanceKobo?.toString() ?? null,
      balanceCheckedAt: provider.balanceCheckedAt?.toISOString() ?? null,
      lowBalanceThresholdKobo: provider.lowBalanceThresholdKobo?.toString() ?? null,
      ledgerBalanceKobo: ledgerKobo.toString(),
      differenceKobo:
        provider.lastBalanceKobo === null
          ? null
          : (provider.lastBalanceKobo - ledgerKobo).toString(),
    };
  }
}
