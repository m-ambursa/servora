import { HttpStatus, Injectable } from '@nestjs/common';
import type { PermissionCode } from '@servora/shared';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type { Principal } from '../../common/security/principal.js';
import type { ApprovalRequest, Prisma } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';

export interface ApprovalHandler {
  action: string;
  /** Permission the requester must hold. */
  requestPermission: PermissionCode;
  /** Permission the (different) approver must hold. */
  approvePermission: PermissionCode;
  /** Executes the approved change inside the approval transaction. Returns a summary for the audit log. */
  execute: (
    tx: PrismaTx,
    approval: ApprovalRequest,
    approver: Principal,
  ) => Promise<Prisma.InputJsonValue>;
}

/**
 * Maker–checker for sensitive changes (pricing publish, wallet adjustments, large refunds).
 * The approver must differ from the requester and hold the action's approve permission;
 * approval and execution are one atomic transaction.
 */
@Injectable()
export class ApprovalService {
  private readonly handlers = new Map<string, ApprovalHandler>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  register(handler: ApprovalHandler): void {
    if (this.handlers.has(handler.action))
      throw new Error(`Approval handler already registered: ${handler.action}`);
    this.handlers.set(handler.action, handler);
  }

  handler(action: string): ApprovalHandler {
    const h = this.handlers.get(action);
    if (!h) throw new Error(`No approval handler for ${action}`);
    return h;
  }

  async request(
    tx: PrismaTx,
    input: {
      action: string;
      entityType?: string;
      entityId?: string;
      payload: Prisma.InputJsonObject;
      reason: string;
      requester: Principal;
      ttlHours?: number;
    },
  ) {
    const h = this.handler(input.action);
    if (!input.requester.permissions.has(h.requestPermission)) throw AppError.forbidden();
    const approval = await tx.approvalRequest.create({
      data: {
        action: input.action,
        entityType: input.entityType ?? null,
        entityId: input.entityId ?? null,
        payload: input.payload,
        reason: input.reason,
        requestedById: input.requester.userId,
        expiresAt: new Date(Date.now() + (input.ttlHours ?? 72) * 3_600_000),
      },
    });
    await this.audit.record(
      {
        action: `approval.request.${input.action}`,
        entityType: 'approval_request',
        entityId: approval.id,
        after: input.payload,
        metadata: { reason: input.reason },
      },
      tx,
    );
    return approval;
  }

  async approve(id: string, approver: Principal, note?: string) {
    return this.prisma.$transaction(async (tx) => {
      const approval = await this.lockPending(tx, id);
      const h = this.handler(approval.action);
      if (approval.requestedById === approver.userId) {
        throw new AppError(
          'APPROVAL_SELF_APPROVAL',
          'You cannot approve your own request.',
          HttpStatus.FORBIDDEN,
        );
      }
      if (!approver.permissions.has(h.approvePermission)) throw AppError.forbidden();
      const result = await h.execute(tx, approval, approver);
      const updated = await tx.approvalRequest.update({
        where: { id },
        data: {
          status: 'EXECUTED',
          approvedById: approver.userId,
          decidedAt: new Date(),
          decisionNote: note ?? null,
        },
      });
      await this.audit.record(
        {
          action: `approval.approve.${approval.action}`,
          entityType: 'approval_request',
          entityId: id,
          after: result,
          metadata: { requestedBy: approval.requestedById },
        },
        tx,
      );
      return { approval: updated, result };
    });
  }

  async reject(id: string, approver: Principal, note: string) {
    return this.prisma.$transaction(async (tx) => {
      const approval = await this.lockPending(tx, id);
      const h = this.handler(approval.action);
      const isRequester = approval.requestedById === approver.userId;
      // Requesters may withdraw their own request; anyone else needs the approve permission.
      if (!isRequester && !approver.permissions.has(h.approvePermission))
        throw AppError.forbidden();
      const updated = await tx.approvalRequest.update({
        where: { id },
        data: {
          status: 'REJECTED',
          approvedById: approver.userId,
          decidedAt: new Date(),
          decisionNote: note,
        },
      });
      await this.audit.record(
        {
          action: `approval.reject.${approval.action}`,
          entityType: 'approval_request',
          entityId: id,
          metadata: { note },
        },
        tx,
      );
      return updated;
    });
  }

  private async lockPending(tx: PrismaTx, id: string) {
    if (!(await lockRow(tx, 'approval_requests', id)))
      throw AppError.notFound('APPROVAL_NOT_FOUND', 'Approval request not found');
    const approval = await tx.approvalRequest.findUniqueOrThrow({ where: { id } });
    if (approval.status !== 'PENDING') {
      throw AppError.conflict(
        'APPROVAL_NOT_PENDING',
        `This request is already ${approval.status.toLowerCase()}.`,
      );
    }
    if (approval.expiresAt < new Date()) {
      await tx.approvalRequest.update({ where: { id }, data: { status: 'EXPIRED' } });
      throw AppError.conflict('APPROVAL_EXPIRED', 'This approval request has expired.');
    }
    return approval;
  }
}
