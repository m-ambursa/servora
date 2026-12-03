import { HttpStatus, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { FulfilmentRegistry } from '../orders/fulfilment.registry.js';
import { FulfilmentService } from '../orders/fulfilment.service.js';

interface StoredEvent {
  requestId: string | null;
  reversal: boolean;
}

/**
 * Bills/VTU provider webhooks (VMonie today). Signed deliveries are stored once per delivery id
 * (providers retry and may deliver out of order). A job then asks the provider for that request
 * and applies its answer through the normal fulfilment path: a webhook body never settles an
 * order by itself.
 */
@Injectable()
export class VtuWebhookService implements OnModuleInit {
  private readonly logger = new Logger(VtuWebhookService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly jobs: JobRegistry,
    private readonly registry: FulfilmentRegistry,
    private readonly fulfilment: FulfilmentService,
    private readonly audit: AuditService,
  ) {}

  onModuleInit(): void {
    this.jobs.register<{ webhookEventId: string }>({
      topic: 'vtu.webhook',
      queue: 'requery',
      handler: (p) => this.process(p.webhookEventId),
    });
  }

  async receive(
    providerParam: string,
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ): Promise<{ received: true; duplicate?: true }> {
    const code = providerParam.toUpperCase();
    const adapter = /^[A-Z0-9_]{2,32}$/.test(code) ? this.registry.provider(code) : undefined;
    const event =
      adapter?.parseWebhook && rawBody ? adapter.parseWebhook(rawBody, headers, body) : null;
    if (!event) {
      // Unknown provider, unsigned, forged or stale: rejected and not stored.
      throw new AppError('INVALID_SIGNATURE', 'Invalid webhook signature', HttpStatus.UNAUTHORIZED);
    }
    const stored: StoredEvent = { requestId: event.requestId, reversal: event.reversal };
    try {
      await this.prisma.$transaction(async (tx) => {
        const row = await tx.webhookEvent.create({
          data: {
            source: code,
            externalEventId: event.eventId.slice(0, 160),
            eventType: event.eventType.slice(0, 96),
            signatureValid: true,
            payload: { ...event.redactedPayload, servora: stored } as never,
          },
        });
        if (event.requestId) {
          await this.outbox.add(tx, {
            topic: 'vtu.webhook',
            dedupeKey: `vtu.webhook:${row.id}`,
            payload: { webhookEventId: row.id },
          });
        } else {
          await tx.webhookEvent.update({
            where: { id: row.id },
            data: { processedAt: new Date(), error: 'ignored event type' },
          });
        }
      });
    } catch (err) {
      if (isUniqueViolation(err)) return { received: true, duplicate: true };
      throw err;
    }
    return { received: true };
  }

  async process(webhookEventId: string): Promise<void> {
    const row = await this.prisma.webhookEvent.findUnique({ where: { id: webhookEventId } });
    if (!row || row.processedAt) return;
    const stored = (row.payload as { servora?: StoredEvent }).servora;
    const requestId = stored?.requestId ?? null;
    const ptx = requestId
      ? await this.prisma.providerTransaction.findUnique({
          where: { requestId },
          include: { provider: true },
        })
      : null;
    let note: string | null = null;
    if (!ptx || ptx.provider.code !== row.source) {
      note = 'no matching provider transaction';
    } else if (ptx.status === 'UNKNOWN' || ptx.status === 'PENDING') {
      await this.fulfilment.requeryOnProviderEvent(ptx.id);
    } else if (ptx.status === 'SUCCESS' && stored?.reversal) {
      // Delivered and settled, then reversed by the biller: the provider refunded our float but
      // the customer may not have received value. A person decides (refund or re-deliver).
      note = 'reversed after success: needs review';
      this.logger.error(
        { requestId, orderId: ptx.orderId, provider: row.source },
        'Provider reversed a settled transaction',
      );
      await this.audit.record({
        action: 'provider.reversed_after_success',
        actorType: 'SYSTEM',
        actorId: null,
        entityType: 'order',
        entityId: ptx.orderId,
        metadata: { requestId, provider: row.source, webhookEventId },
      });
    }
    await this.prisma.webhookEvent.update({
      where: { id: webhookEventId },
      data: { processedAt: new Date(), error: note },
    });
  }
}
