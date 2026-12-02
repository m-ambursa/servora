import { Injectable } from '@nestjs/common';
import type { PrismaTx } from '../prisma/prisma.service.js';
import type { Prisma } from '../../generated/prisma/client.js';

export interface OutboxMessage {
  topic: string;
  /** Globally unique; a second add with the same key is a no-op (exactly-once enqueue). */
  dedupeKey: string;
  payload: Prisma.InputJsonObject;
  /** Do not dispatch before this time (used for scheduled requeries). */
  availableAt?: Date;
}

/**
 * Transactional outbox: side effects (fulfilment, notifications, requeries) are recorded in the
 * same database transaction as the state change that causes them, then relayed to BullMQ.
 * A crash between commit and enqueue cannot lose work, and a rolled-back change emits nothing.
 */
@Injectable()
export class OutboxService {
  async add(tx: PrismaTx, ...messages: OutboxMessage[]): Promise<void> {
    if (messages.length === 0) return;
    await tx.outboxEvent.createMany({
      data: messages.map((m) => ({
        topic: m.topic,
        dedupeKey: m.dedupeKey,
        payload: m.payload,
        availableAt: m.availableAt ?? new Date(),
      })),
      skipDuplicates: true,
    });
  }
}
