import { HttpStatus, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { AppConfig } from '../../common/config/app-config.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type { Principal } from '../../common/security/principal.js';
import { SettingsService } from '../../common/settings/settings.service.js';
import type {
  Order,
  Refund,
  RefundDestination,
  RefundSource,
} from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';
import { ActivityFeedService } from '../ledger/activity-feed.service.js';
import { ACCOUNTS, LedgerService } from '../ledger/ledger.service.js';
import { OrderStateMachine } from '../orders/order-state.js';
import { GatewayRegistry } from '../payments/gateway.registry.js';
import { WalletService } from '../wallets/wallet.service.js';

const ACTIVE_STATUSES = [
  'PENDING_APPROVAL',
  'APPROVED',
  'PROCESSING',
  'COMPLETED',
  'FAILED',
] as const;

export interface CreateRefundInput {
  orderId: string;
  amountKobo: bigint;
  source: RefundSource;
  /** Payment the money came from (required for REFUNDS_PAYABLE refunds). */
  paymentRecordId?: string;
  destination?: RefundDestination;
  reason: string;
  /** null for system-initiated refunds (failed fulfilment, overpayment). */
  requestedById: string | null;
}

/**
 * Refund lifecycle: PENDING_APPROVAL → APPROVED → PROCESSING → COMPLETED (or FAILED / REJECTED).
 * Escrow refunds return the full order amount; REFUNDS_PAYABLE refunds return money that was
 * received but could not be applied (overpayment, underpayment, payment for a cancelled order).
 */
@Injectable()
export class RefundService implements OnModuleInit {
  private readonly logger = new Logger(RefundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: LedgerService,
    private readonly feed: ActivityFeedService,
    private readonly outbox: OutboxService,
    private readonly registry: JobRegistry,
    private readonly settings: SettingsService,
    private readonly wallets: WalletService,
    private readonly gateways: GatewayRegistry,
    private readonly state: OrderStateMachine,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    this.registry.register<{ refundId: string }>({
      topic: 'refund.process',
      queue: 'refunds',
      handler: (p) => this.process(p.refundId),
    });
    this.registry.register<{ refundId: string; n: number }>({
      topic: 'refund.status',
      queue: 'refunds',
      handler: (p) => this.checkStatus(p.refundId, p.n),
    });
    this.registry.register<{ reference: string; webhookEventId: string }>({
      topic: 'refund.webhook',
      queue: 'refunds',
      handler: async (p) => {
        await this.onGatewayRefundEvent(p.reference);
        await this.prisma.webhookEvent.update({
          where: { id: p.webhookEventId },
          data: { processedAt: new Date() },
        });
      },
    });
  }

  /** Creates a refund inside the caller's transaction (caller holds the order lock). */
  async create(tx: PrismaTx, input: CreateRefundInput): Promise<Refund> {
    if (input.amountKobo <= 0n)
      throw AppError.validation([{ path: 'amountKobo', message: 'Must be positive' }]);
    const order = await tx.order.findUniqueOrThrow({ where: { id: input.orderId } });
    const successfulPayment = await tx.paymentRecord.findFirst({
      where: { orderId: order.id, status: 'SUCCESS' },
    });
    const payment = input.paymentRecordId
      ? await tx.paymentRecord.findUniqueOrThrow({ where: { id: input.paymentRecordId } })
      : successfulPayment;

    // Cumulative cap per source.
    const prior = await tx.refund.aggregate({
      where: {
        orderId: order.id,
        source: input.source,
        status: { in: [...ACTIVE_STATUSES] },
        ...(input.source === 'REFUNDS_PAYABLE' ? { paymentRecordId: payment?.id ?? null } : {}),
      },
      _sum: { amountKobo: true },
    });
    const cap = input.source === 'ORDER_ESCROW' ? order.totalKobo : (payment?.paidKobo ?? 0n);
    if ((prior._sum.amountKobo ?? 0n) + input.amountKobo > cap) {
      throw new AppError(
        'REFUND_EXCEEDS_PAID',
        'Refund exceeds the amount available to refund.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    if (input.source === 'ORDER_ESCROW') {
      const prev = await this.state.tryTransition(
        tx,
        order.id,
        ['FAILED', 'PAID', 'REQUIRES_REVIEW'],
        'REFUND_PENDING',
        { reason: input.reason, actorId: input.requestedById },
      );
      if (prev === null && order.status !== 'REFUND_PENDING') {
        throw AppError.conflict(
          'ORDER_NOT_REFUNDABLE',
          'This order cannot be refunded in its current state.',
        );
      }
    }

    const destination = await this.resolveDestination(
      tx,
      order,
      payment?.gateway ?? null,
      input.destination,
    );
    const autoMax = await this.settings.getKobo('refunds.auto_approve_max_kobo', tx);
    const autoApprove = input.requestedById === null && input.amountKobo <= autoMax;
    const refund = await tx.refund.create({
      data: {
        orderId: order.id,
        paymentRecordId: payment?.id ?? null,
        amountKobo: input.amountKobo,
        destination,
        source: input.source,
        status: autoApprove ? 'APPROVED' : 'PENDING_APPROVAL',
        reason: input.reason,
        requestedById: input.requestedById,
        approvedAt: autoApprove ? new Date() : null,
      },
    });
    await this.audit.record(
      {
        action: 'refund.create',
        actorType: input.requestedById ? 'STAFF' : 'SYSTEM',
        actorId: input.requestedById,
        entityType: 'refund',
        entityId: refund.id,
        after: {
          orderId: order.id,
          amountKobo: refund.amountKobo.toString(),
          destination,
          source: input.source,
          status: refund.status,
        },
      },
      tx,
    );
    if (autoApprove) await this.enqueueProcess(tx, refund.id);
    return refund;
  }

  private async resolveDestination(
    tx: PrismaTx,
    order: Order,
    gateway: string | null,
    requested?: RefundDestination,
  ): Promise<RefundDestination> {
    // Wallet-paid orders are always refunded to the wallet; there is no card to refund to.
    if (gateway === 'WALLET' || order.paymentMethod === 'WALLET') return 'WALLET';
    const walletAllowed = await this.wallets.isEnabled(
      await this.wallets.typeFor(order.userId, tx),
      tx,
    );
    const wanted = requested ?? (await this.settings.get('refunds.default_destination', tx));
    if (wanted === 'WALLET' && walletAllowed) return 'WALLET';
    if (!gateway)
      throw new AppError(
        'REFUND_NO_PAYMENT',
        'No payment found to refund.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    return 'ORIGINAL_METHOD';
  }

  private enqueueProcess(tx: PrismaTx, refundId: string, attempt = 0) {
    return this.outbox.add(tx, {
      topic: 'refund.process',
      dedupeKey: `refund.process:${refundId}:${attempt}`,
      payload: { refundId },
    });
  }

  async approve(id: string, actor: Principal, note?: string) {
    return this.prisma.$transaction(async (tx) => {
      const refund = await this.lock(tx, id);
      if (refund.status !== 'PENDING_APPROVAL')
        throw AppError.conflict('REFUND_NOT_PENDING', 'This refund is not awaiting approval.');
      if (refund.requestedById === actor.userId)
        throw new AppError(
          'APPROVAL_SELF_APPROVAL',
          'You cannot approve your own refund request.',
          HttpStatus.FORBIDDEN,
        );
      const updated = await tx.refund.update({
        where: { id },
        data: { status: 'APPROVED', approvedById: actor.userId, approvedAt: new Date() },
      });
      await this.enqueueProcess(tx, id);
      await this.audit.record(
        {
          action: 'refund.approve',
          entityType: 'refund',
          entityId: id,
          metadata: { note: note ?? null },
        },
        tx,
      );
      return updated;
    });
  }

  async reject(id: string, actor: Principal, note: string) {
    return this.prisma.$transaction(async (tx) => {
      const refund = await this.lock(tx, id);
      if (refund.status !== 'PENDING_APPROVAL')
        throw AppError.conflict('REFUND_NOT_PENDING', 'This refund is not awaiting approval.');
      const updated = await tx.refund.update({
        where: { id },
        data: { status: 'REJECTED', approvedById: actor.userId },
      });
      if (refund.source === 'ORDER_ESCROW') {
        await this.state.tryTransition(tx, refund.orderId, ['REFUND_PENDING'], 'REQUIRES_REVIEW', {
          reason: `Refund rejected: ${note}`,
          actorId: actor.userId,
        });
      }
      await this.audit.record(
        { action: 'refund.reject', entityType: 'refund', entityId: id, metadata: { note } },
        tx,
      );
      return updated;
    });
  }

  /** Re-attempts a FAILED refund (e.g. gateway declined). The escrow→payable move is idempotent. */
  async retry(id: string, actor: Principal) {
    return this.prisma.$transaction(async (tx) => {
      const refund = await this.lock(tx, id);
      if (refund.status !== 'FAILED')
        throw AppError.conflict('REFUND_NOT_FAILED', 'Only failed refunds can be retried.');
      const retries = await tx.auditLog.count({ where: { action: 'refund.retry', entityId: id } });
      const updated = await tx.refund.update({
        where: { id },
        data: { status: 'APPROVED', gatewayRefundRef: null },
      });
      await this.enqueueProcess(tx, id, retries + 1);
      await this.audit.record(
        { action: 'refund.retry', actorId: actor.userId, entityType: 'refund', entityId: id },
        tx,
      );
      return updated;
    });
  }

  async process(refundId: string): Promise<void> {
    const prepared = await this.prisma.$transaction(async (tx) => {
      const refund = await this.lock(tx, refundId);
      if (refund.status !== 'APPROVED') return null;
      await lockRow(tx, 'orders', refund.orderId);
      const order = await tx.order.findUniqueOrThrow({ where: { id: refund.orderId } });
      const sourceAccount =
        refund.source === 'ORDER_ESCROW' ? ACCOUNTS.ORDER_ESCROW : ACCOUNTS.REFUNDS_PAYABLE;

      if (refund.destination === 'WALLET') {
        const payment = refund.paymentRecordId
          ? await tx.paymentRecord.findUnique({ where: { id: refund.paymentRecordId } })
          : null;
        const wallet = payment?.walletId
          ? await tx.wallet.findUniqueOrThrow({ where: { id: payment.walletId } })
          : await this.wallets.getOrCreate(
              tx,
              order.userId,
              await this.wallets.typeFor(order.userId, tx),
            );
        await this.ledger.post(tx, {
          kind: 'refund.wallet',
          idempotencyKey: `refund:${refund.id}:wallet`,
          description: `Refund for order ${order.orderNumber}`,
          orderId: order.id,
          refundId: refund.id,
          entries: [
            { accountCode: sourceAccount, direction: 'DEBIT', amountKobo: refund.amountKobo },
            {
              accountId: wallet.ledgerAccountId,
              direction: 'CREDIT',
              amountKobo: refund.amountKobo,
            },
          ],
        });
        await this.complete(tx, refund, order);
        return null;
      }

      // Card/bank refund: first set the money aside as owed, then ask the gateway.
      if (refund.source === 'ORDER_ESCROW') {
        await this.ledger.post(tx, {
          kind: 'refund.payable',
          idempotencyKey: `refund:${refund.id}:payable`,
          description: `Refund owed for order ${order.orderNumber}`,
          orderId: order.id,
          refundId: refund.id,
          entries: [
            {
              accountCode: ACCOUNTS.ORDER_ESCROW,
              direction: 'DEBIT',
              amountKobo: refund.amountKobo,
            },
            {
              accountCode: ACCOUNTS.REFUNDS_PAYABLE,
              direction: 'CREDIT',
              amountKobo: refund.amountKobo,
            },
          ],
        });
      }
      await tx.refund.update({ where: { id: refund.id }, data: { status: 'PROCESSING' } });
      const payment = await tx.paymentRecord.findUniqueOrThrow({
        where: { id: refund.paymentRecordId! },
      });
      return { refund, payment };
    });
    if (!prepared) return;

    const { refund, payment } = prepared;
    const gateway = this.gateways.find(payment.gateway);
    if (!gateway?.isConfigured()) {
      await this.fail(refund.id, 'Payment gateway not configured');
      return;
    }
    try {
      const result = await gateway.refund({
        transactionReference: payment.reference,
        gatewayReference: payment.gatewayReference,
        amountKobo: refund.amountKobo,
        refundReference: refund.id,
        reason: refund.reason,
        currency: payment.currency,
      });
      if (result.state === 'PROCESSED')
        return await this.completeGatewayRefund(refund.id, result.gatewayRefundRef);
      if (result.state === 'FAILED')
        return await this.fail(refund.id, result.message ?? 'Refund declined by gateway');
      await this.prisma.refund.update({
        where: { id: refund.id },
        data: { gatewayRefundRef: result.gatewayRefundRef ?? null },
      });
    } catch (err) {
      // Unknown outcome: never re-send blindly; ask the gateway what happened.
      this.logger.warn(
        { err, refundId: refund.id },
        'Gateway refund call failed; will check status',
      );
    }
    await this.prisma.$transaction((tx) => this.scheduleStatus(tx, refund.id, 0));
  }

  private scheduleStatus(tx: PrismaTx, refundId: string, n: number) {
    const schedule = this.config.get('REQUERY_SCHEDULE_SECONDS');
    const delay = schedule[Math.min(n, schedule.length - 1)]!;
    return this.outbox.add(tx, {
      topic: 'refund.status',
      dedupeKey: `refund.status:${refundId}:${n}:${Date.now()}`,
      payload: { refundId, n },
      availableAt: new Date(Date.now() + delay * 1000),
    });
  }

  async checkStatus(refundId: string, n: number): Promise<void> {
    const refund = await this.prisma.refund.findUnique({
      where: { id: refundId },
      include: { paymentRecord: true },
    });
    if (refund?.status !== 'PROCESSING' || !refund.paymentRecord) return;
    const gateway = this.gateways.find(refund.paymentRecord.gateway);
    let result: Awaited<ReturnType<NonNullable<typeof gateway>['refundStatus']>> | undefined;
    try {
      result = await gateway?.refundStatus({
        transactionReference: refund.paymentRecord.reference,
        gatewayReference: refund.paymentRecord.gatewayReference,
        refundReference: refund.id,
        gatewayRefundRef: refund.gatewayRefundRef,
      });
    } catch (err) {
      this.logger.warn({ err, refundId }, 'Refund status check failed');
      result = undefined;
    }
    if (result?.state === 'PROCESSED')
      return this.completeGatewayRefund(refundId, result.gatewayRefundRef);
    if (result?.state === 'FAILED')
      return this.fail(refundId, result.message ?? 'Refund failed at gateway');
    if (result === null && !refund.gatewayRefundRef) {
      // The gateway has no record of the refund: it was never created, so a retry is safe.
      return this.fail(refundId, 'Gateway has no record of this refund; safe to retry');
    }
    if (n + 1 >= this.config.get('REQUERY_SCHEDULE_SECONDS').length * 4) {
      this.logger.error({ refundId }, 'Refund still unresolved at gateway; needs manual follow-up');
      return;
    }
    await this.prisma.$transaction((tx) => this.scheduleStatus(tx, refundId, n + 1));
  }

  /** Gateway confirmed the refund (status check or webhook). */
  async completeGatewayRefund(refundId: string, gatewayRefundRef?: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const refund = await this.lock(tx, refundId);
      if (refund.status !== 'PROCESSING') return;
      await lockRow(tx, 'orders', refund.orderId);
      const order = await tx.order.findUniqueOrThrow({ where: { id: refund.orderId } });
      const payment = await tx.paymentRecord.findUniqueOrThrow({
        where: { id: refund.paymentRecordId! },
      });
      await this.ledger.post(tx, {
        kind: 'refund.settled',
        idempotencyKey: `refund:${refund.id}:settled`,
        description: `Refund paid out for order ${order.orderNumber}`,
        orderId: order.id,
        refundId: refund.id,
        entries: [
          {
            accountCode: ACCOUNTS.REFUNDS_PAYABLE,
            direction: 'DEBIT',
            amountKobo: refund.amountKobo,
          },
          {
            accountCode: ACCOUNTS.pspClearing(payment.gateway),
            direction: 'CREDIT',
            amountKobo: refund.amountKobo,
          },
        ],
      });
      if (gatewayRefundRef)
        await tx.refund.update({ where: { id: refundId }, data: { gatewayRefundRef } });
      await this.complete(tx, refund, order);
    });
  }

  /** Webhook hint: re-check refunds for this payment reference with the gateway (never trust the payload). */
  async onGatewayRefundEvent(paymentReference: string): Promise<void> {
    const refunds = await this.prisma.refund.findMany({
      where: { status: 'PROCESSING', paymentRecord: { reference: paymentReference } },
    });
    for (const r of refunds) await this.checkStatus(r.id, 0);
  }

  private async fail(refundId: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      const updated = await tx.refund.updateMany({
        where: { id: refundId, status: 'PROCESSING' },
        data: { status: 'FAILED' },
      });
      if (updated.count === 1) {
        await this.audit.record(
          {
            action: 'refund.failed',
            actorType: 'SYSTEM',
            actorId: null,
            entityType: 'refund',
            entityId: refundId,
            outcome: 'FAILURE',
            metadata: { reason: reason.slice(0, 300) },
          },
          tx,
        );
      }
    });
  }

  private async complete(tx: PrismaTx, refund: Refund, order: Order) {
    await tx.refund.update({
      where: { id: refund.id },
      data: { status: 'COMPLETED', completedAt: new Date() },
    });
    await this.feed.record(tx, {
      userId: order.userId,
      orderId: order.id,
      type: 'REFUND',
      direction: 'CREDIT',
      amountKobo: refund.amountKobo,
      description: `Refund — ${order.orderNumber}${refund.destination === 'WALLET' ? ' (to wallet)' : ''}`,
      reference: `refund-${refund.id}`,
    });
    if (refund.source === 'ORDER_ESCROW') {
      const refunded = await tx.refund.aggregate({
        where: { orderId: order.id, source: 'ORDER_ESCROW', status: 'COMPLETED' },
        _sum: { amountKobo: true },
      });
      if ((refunded._sum.amountKobo ?? 0n) >= order.totalKobo) {
        await this.state.tryTransition(tx, order.id, ['REFUND_PENDING'], 'REFUNDED', {
          reason: 'Refund completed',
          data: { completedAt: new Date() },
        });
      }
    }
    await this.outbox.add(tx, {
      topic: 'refund.completed',
      dedupeKey: `refund.completed:${refund.id}`,
      payload: { refundId: refund.id, orderId: order.id },
    });
  }

  private async lock(tx: PrismaTx, id: string) {
    if (!(await lockRow(tx, 'refunds', id)))
      throw AppError.notFound('REFUND_NOT_FOUND', 'Refund not found');
    return tx.refund.findUniqueOrThrow({ where: { id } });
  }
}
