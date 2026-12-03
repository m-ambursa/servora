import { HttpStatus, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import type { PrismaTx } from '../../common/prisma/prisma.service.js';
import type { Prisma, ServiceRequestStatus } from '../../generated/prisma/client.js';
import type { Actor } from './actor.js';

type Who = 'customer' | 'staff' | 'partner' | 'system';

/**
 * Allowed transitions and who may make them (docs/architecture/adr/0015). `system` transitions
 * happen as a consequence of another action (payment, assignment, customer reply).
 */
export const SERVICE_REQUEST_TRANSITIONS: Record<
  ServiceRequestStatus,
  Partial<Record<ServiceRequestStatus, readonly Who[]>>
> = {
  DRAFT: { SUBMITTED: ['system'], CANCELLED: ['customer', 'system'] },
  SUBMITTED: {
    UNDER_REVIEW: ['staff'],
    REJECTED: ['staff'],
    CANCELLED: ['customer', 'staff'],
  },
  UNDER_REVIEW: {
    AWAITING_CUSTOMER_INFO: ['staff'],
    ASSIGNED: ['system'],
    REJECTED: ['staff'],
    CANCELLED: ['customer', 'staff'],
  },
  AWAITING_CUSTOMER_INFO: {
    // The customer's reply returns the request to whoever asked.
    UNDER_REVIEW: ['system', 'staff'],
    IN_PROGRESS: ['system'],
    SUBMITTED_TO_AUTHORITY: ['system'],
    REJECTED: ['staff'],
    CANCELLED: ['customer', 'staff'],
  },
  ASSIGNED: {
    IN_PROGRESS: ['system'],
    UNDER_REVIEW: ['system'],
    REJECTED: ['staff'],
    CANCELLED: ['staff'],
  },
  IN_PROGRESS: {
    SUBMITTED_TO_AUTHORITY: ['partner', 'staff'],
    AWAITING_CUSTOMER_INFO: ['partner', 'staff'],
    COMPLETED: ['partner', 'staff'],
    UNDER_REVIEW: ['system'],
    REJECTED: ['staff'],
  },
  SUBMITTED_TO_AUTHORITY: {
    COMPLETED: ['partner', 'staff'],
    AWAITING_CUSTOMER_INFO: ['partner', 'staff'],
    UNDER_REVIEW: ['system'],
    REJECTED: ['staff'],
  },
  COMPLETED: {},
  REJECTED: {},
  CANCELLED: {},
};

export function canTransition(
  from: ServiceRequestStatus,
  to: ServiceRequestStatus,
  who: Who,
): boolean {
  return SERVICE_REQUEST_TRANSITIONS[from][to]?.includes(who) ?? false;
}

export interface RequestTransition {
  note?: string | null;
  visibleToCustomer?: boolean;
  actorId?: string | null;
  data?: Omit<Prisma.ServiceRequestUpdateManyMutationInput, 'status'>;
}

/**
 * Compare-and-set transitions with an append-only timeline, as for orders: the UPDATE only
 * succeeds if the request is still in the state the caller saw.
 */
@Injectable()
export class ServiceRequestStateMachine {
  async transition(
    tx: PrismaTx,
    requestId: string,
    to: ServiceRequestStatus,
    who: Actor['kind'] | 'system',
    ctx: RequestTransition = {},
  ): Promise<ServiceRequestStatus> {
    const current = await tx.serviceRequest.findUniqueOrThrow({
      where: { id: requestId },
      select: { status: true },
    });
    if (!canTransition(current.status, to, who)) {
      throw new AppError(
        'REQUEST_STATE_CONFLICT',
        `This request cannot move from ${humanStatus(current.status)} to ${humanStatus(to)}.`,
        HttpStatus.CONFLICT,
      );
    }
    const updated = await tx.serviceRequest.updateMany({
      where: { id: requestId, status: current.status },
      data: { ...ctx.data, status: to },
    });
    if (updated.count !== 1)
      throw AppError.conflict('REQUEST_STATE_CONFLICT', 'This request changed. Please reload.');
    await tx.serviceRequestEvent.create({
      data: {
        serviceRequestId: requestId,
        kind: 'STATUS',
        fromStatus: current.status,
        toStatus: to,
        note: ctx.note?.slice(0, 2000) ?? null,
        visibleToCustomer: ctx.visibleToCustomer ?? true,
        actorId: ctx.actorId ?? null,
      },
    });
    return current.status;
  }
}

export const STATUS_LABEL: Record<ServiceRequestStatus, string> = {
  DRAFT: 'draft',
  SUBMITTED: 'submitted',
  UNDER_REVIEW: 'under review',
  AWAITING_CUSTOMER_INFO: 'waiting for your information',
  ASSIGNED: 'assigned to a partner',
  IN_PROGRESS: 'in progress',
  SUBMITTED_TO_AUTHORITY: 'submitted to the authority',
  COMPLETED: 'completed',
  REJECTED: 'rejected',
  CANCELLED: 'cancelled',
};

export function humanStatus(s: ServiceRequestStatus): string {
  return STATUS_LABEL[s];
}
