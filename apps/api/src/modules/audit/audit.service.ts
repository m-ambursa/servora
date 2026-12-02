import { Injectable, Logger } from '@nestjs/common';
import { RequestContext } from '../../common/context/request-context.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';

export type AuditOutcome = 'SUCCESS' | 'FAILURE' | 'DENIED';

export interface AuditEntry {
  action: string;
  actorId?: string | null;
  actorType?: 'USER' | 'STAFF' | 'SYSTEM' | 'ANONYMOUS';
  entityType?: string;
  entityId?: string;
  outcome?: AuditOutcome;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  metadata?: Prisma.InputJsonObject;
}

/**
 * Append-only audit trail (UPDATE/DELETE blocked by DB trigger). Pass `tx` to write the audit
 * record atomically with the change it describes. Callers must not pass secrets or raw PII.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private readonly prisma: PrismaService) {}

  async record(entry: AuditEntry, tx?: PrismaTx): Promise<void> {
    const ctx = RequestContext.get();
    const actorId = entry.actorId === undefined ? (ctx?.actorId ?? null) : entry.actorId;
    await (tx ?? this.prisma).auditLog.create({
      data: {
        action: entry.action,
        actorId,
        actorType: entry.actorType ?? (actorId ? 'USER' : 'ANONYMOUS'),
        entityType: entry.entityType ?? null,
        entityId: entry.entityId ?? null,
        outcome: entry.outcome ?? 'SUCCESS',
        before: entry.before,
        after: entry.after,
        metadata: entry.metadata ?? {},
        ip: ctx?.ip ?? null,
        userAgent: ctx?.userAgent ?? null,
        correlationId: ctx?.correlationId ?? null,
      },
    });
  }

  /** For security events outside a business transaction: never let audit failure mask the original outcome. */
  async recordSafely(entry: AuditEntry): Promise<void> {
    try {
      await this.record(entry);
    } catch (err) {
      this.logger.error({ err, action: entry.action }, 'Failed to write audit log');
    }
  }
}
