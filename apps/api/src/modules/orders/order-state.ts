import { HttpStatus, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import type { PrismaTx } from '../../common/prisma/prisma.service.js';
import type { OrderStatus, Prisma } from '../../generated/prisma/client.js';

/** Allowed transitions (docs/architecture/transactions.md §1). */
export const ORDER_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  PENDING_PAYMENT: ['PAID', 'CANCELLED', 'REQUIRES_REVIEW'],
  PAID: ['PROCESSING', 'REFUND_PENDING', 'REQUIRES_REVIEW'],
  PROCESSING: ['SUCCESS', 'FAILED', 'REQUIRES_REVIEW'],
  FAILED: ['REFUND_PENDING'],
  REFUND_PENDING: ['REFUNDED', 'REQUIRES_REVIEW'],
  REQUIRES_REVIEW: ['SUCCESS', 'FAILED', 'REFUND_PENDING', 'PROCESSING'],
  // REQUIRES_REVIEW: the provider reversed a delivered transaction (FulfilmentService.reverseDelivered).
  SUCCESS: ['REFUND_PENDING', 'REQUIRES_REVIEW'],
  REFUNDED: [],
  CANCELLED: [],
};

export interface TransitionContext {
  reason?: string;
  actorId?: string | null;
  data?: Omit<Prisma.OrderUpdateManyMutationInput, 'status'>;
}

/**
 * Compare-and-set order transitions: the UPDATE only succeeds if the order is still in one of the
 * expected states, so concurrent workers (webhook vs. verify vs. sweeper) cannot double-apply.
 * Every transition is written to the append-only status history.
 */
@Injectable()
export class OrderStateMachine {
  async tryTransition(
    tx: PrismaTx,
    orderId: string,
    from: readonly OrderStatus[],
    to: OrderStatus,
    ctx: TransitionContext = {},
  ): Promise<OrderStatus | null> {
    for (const f of from) {
      if (!ORDER_TRANSITIONS[f].includes(to))
        throw new Error(`Illegal order transition ${f} -> ${to}`);
    }
    const current = await tx.order.findUnique({ where: { id: orderId }, select: { status: true } });
    if (!current || !from.includes(current.status)) return null;
    const updated = await tx.order.updateMany({
      where: { id: orderId, status: current.status },
      data: { ...ctx.data, status: to },
    });
    if (updated.count !== 1) return null;
    await tx.orderStatusHistory.create({
      data: {
        orderId,
        fromStatus: current.status,
        toStatus: to,
        reason: ctx.reason?.slice(0, 500) ?? null,
        actorId: ctx.actorId ?? null,
      },
    });
    return current.status;
  }

  async transition(
    tx: PrismaTx,
    orderId: string,
    from: readonly OrderStatus[],
    to: OrderStatus,
    ctx: TransitionContext = {},
  ): Promise<OrderStatus> {
    const prev = await this.tryTransition(tx, orderId, from, to, ctx);
    if (prev === null) {
      throw new AppError(
        'ORDER_STATE_CONFLICT',
        'This order cannot be changed in its current state.',
        HttpStatus.CONFLICT,
      );
    }
    return prev;
  }
}
