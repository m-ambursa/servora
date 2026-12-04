import { HttpStatus, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import type { Principal } from '../../common/security/principal.js';
import type { PaymentRecord, Wallet } from '../../generated/prisma/client.js';
import type {
  GatewayCode,
  VerifyResult,
} from '../../integrations/payments/payment-gateway.port.js';
import { AuditService } from '../audit/audit.service.js';
import { ActivityFeedService } from '../ledger/activity-feed.service.js';
import { ACCOUNTS, LedgerService } from '../ledger/ledger.service.js';
import { FulfilmentService } from '../orders/fulfilment.service.js';
import { OrderStateMachine } from '../orders/order-state.js';
import { OrdersService, newReference } from '../orders/orders.service.js';
import { RefundService } from '../refunds/refund.service.js';
import { WalletService } from '../wallets/wallet.service.js';
import { GatewayRegistry } from './gateway.registry.js';

const OPEN = ['INITIALIZED', 'PENDING'] as const;
const STALE_AFTER_MS = 2 * 60_000;
const ABANDON_AFTER_MS = 24 * 3_600_000;
export const WALLET_FUNDING_MIN_KOBO = 10_000n; // ₦100
export const WALLET_FUNDING_MAX_KOBO = 100_000_000n; // ₦1,000,000

/**
 * Gateway payments. The frontend never decides that a payment succeeded: every outcome comes from
 * a server-side verify call to the gateway, triggered by the customer's return, a signed webhook,
 * or the sweeper. Verification is idempotent and serialised per payment (row lock).
 */
@Injectable()
export class PaymentsService implements OnModuleInit {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateways: GatewayRegistry,
    private readonly ledger: LedgerService,
    private readonly feed: ActivityFeedService,
    private readonly orders: OrdersService,
    private readonly state: OrderStateMachine,
    private readonly refunds: RefundService,
    private readonly wallets: WalletService,
    private readonly fulfilment: FulfilmentService,
    private readonly outbox: OutboxService,
    private readonly registry: JobRegistry,
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    this.registry.register<{ reference: string; webhookEventId?: string }>({
      topic: 'payment.verify',
      queue: 'payments',
      attempts: this.config.get('PAYMENT_VERIFY_ATTEMPTS'),
      backoffMs: 5_000,
      handler: async (p) => {
        // A payment record exists before the customer reaches the gateway, so a webhook for a
        // reference we never issued (another integration on the same account, or a forged-but-
        // signed replay) cannot become valid later: record it once instead of retrying.
        if (
          p.webhookEventId &&
          !(await this.prisma.paymentRecord.count({ where: { reference: p.reference } }))
        ) {
          this.logger.warn(
            { webhookEventId: p.webhookEventId },
            'Webhook for an unknown payment reference',
          );
          await this.prisma.webhookEvent.update({
            where: { id: p.webhookEventId },
            data: { processedAt: new Date(), error: 'unknown payment reference' },
          });
          return;
        }
        await this.verify(p.reference);
        if (p.webhookEventId)
          await this.prisma.webhookEvent.update({
            where: { id: p.webhookEventId },
            data: { processedAt: new Date() },
          });
      },
    });
    this.registry.register({
      topic: 'payments.sweep',
      queue: 'maintenance',
      attempts: 1,
      handler: () => this.sweep().then(() => undefined),
    });
    this.jobs.registerSchedule({
      id: 'payments-sweep',
      topic: 'payments.sweep',
      everyMs: this.config.get('SWEEPER_INTERVAL_SECONDS') * 1000,
    });
  }

  private async customerEmail(userId: string): Promise<{ email: string; name?: string }> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: { customerProfile: true },
    });
    const name = user.customerProfile
      ? `${user.customerProfile.firstName} ${user.customerProfile.lastName}`.trim()
      : undefined;
    return {
      email: user.email ?? `${user.id}@${this.config.get('PAYMENT_FALLBACK_EMAIL_DOMAIN')}`,
      name,
    };
  }

  // ── Initialization ──

  async initializeForOrder(user: Principal, orderId: string, gatewayCode?: GatewayCode) {
    const gateway = this.gateways.require(
      gatewayCode ?? this.config.get('DEFAULT_PAYMENT_GATEWAY'),
    );
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId: user.userId },
    });
    if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    if (order.status !== 'PENDING_PAYMENT')
      throw AppError.conflict('ORDER_NOT_PAYABLE', 'This order is not awaiting payment.');
    if (order.expiresAt && order.expiresAt < new Date())
      throw AppError.conflict('ORDER_EXPIRED', 'This order has expired. Please place a new order.');

    const open = await this.prisma.paymentRecord.findFirst({
      where: { orderId, status: { in: [...OPEN] } },
    });
    if (open?.checkoutUrl) return toInitDto(open);

    let payment: PaymentRecord;
    try {
      payment =
        open ??
        (await this.prisma.paymentRecord.create({
          data: {
            orderId,
            purpose: 'ORDER',
            gateway: gateway.code,
            reference: newReference('P'),
            expectedKobo: order.totalKobo,
          },
        }));
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // A concurrent request created the open payment; return it once initialised.
      const raced = await this.prisma.paymentRecord.findFirstOrThrow({
        where: { orderId, status: { in: [...OPEN] } },
      });
      if (raced.checkoutUrl) return toInitDto(raced);
      throw AppError.conflict(
        'PAYMENT_IN_PROGRESS',
        'A payment for this order is being set up. Try again shortly.',
      );
    }
    const who = await this.customerEmail(user.userId);
    return this.startCheckout(payment, gateway.code, {
      email: who.email,
      customerName: who.name,
      description: `Order ${order.orderNumber}`,
      metadata: { orderId, orderNumber: order.orderNumber, purpose: 'ORDER' },
    });
  }

  async initializeWalletFunding(user: Principal, amountKobo: bigint, gatewayCode?: GatewayCode) {
    if (amountKobo < WALLET_FUNDING_MIN_KOBO || amountKobo > WALLET_FUNDING_MAX_KOBO) {
      throw AppError.validation([
        {
          path: 'amountKobo',
          message: `Amount must be between ${WALLET_FUNDING_MIN_KOBO} and ${WALLET_FUNDING_MAX_KOBO} kobo`,
        },
      ]);
    }
    const type = await this.wallets.typeFor(user.userId);
    await this.wallets.assertEnabled(type);
    const wallet = await this.prisma.$transaction((tx) =>
      this.wallets.getOrCreate(tx, user.userId, type),
    );
    const who = await this.customerEmail(user.userId);
    return this.startFunding(wallet, amountKobo, gatewayCode, who);
  }

  /** Card/transfer checkout that credits `wallet` once verified (personal or organisation). */
  async startFunding(
    wallet: Pick<Wallet, 'id' | 'status'>,
    amountKobo: bigint,
    gatewayCode: GatewayCode | undefined,
    who: { email: string; name?: string },
  ) {
    if (amountKobo < WALLET_FUNDING_MIN_KOBO || amountKobo > WALLET_FUNDING_MAX_KOBO) {
      throw AppError.validation([
        {
          path: 'amountKobo',
          message: `Amount must be between ${WALLET_FUNDING_MIN_KOBO} and ${WALLET_FUNDING_MAX_KOBO} kobo`,
        },
      ]);
    }
    const gateway = this.gateways.require(
      gatewayCode ?? this.config.get('DEFAULT_PAYMENT_GATEWAY'),
    );
    this.wallets.assertActive(wallet);
    const payment = await this.prisma.paymentRecord.create({
      data: {
        walletId: wallet.id,
        purpose: 'WALLET_FUNDING',
        gateway: gateway.code,
        reference: newReference('F'),
        expectedKobo: amountKobo,
      },
    });
    return this.startCheckout(payment, gateway.code, {
      email: who.email,
      customerName: who.name,
      description: 'Wallet funding',
      metadata: { walletId: wallet.id, purpose: 'WALLET_FUNDING' },
    });
  }

  private async startCheckout(
    payment: PaymentRecord,
    code: GatewayCode,
    info: {
      email: string;
      customerName?: string;
      description: string;
      metadata: Record<string, string>;
    },
  ) {
    const gateway = this.gateways.require(code);
    try {
      const init = await gateway.initialize({
        reference: payment.reference,
        amountKobo: payment.expectedKobo,
        callbackUrl: this.config.get('PAYMENT_CALLBACK_URL'),
        ...info,
      });
      const updated = await this.prisma.paymentRecord.update({
        where: { id: payment.id },
        data: {
          status: 'PENDING',
          checkoutUrl: init.checkoutUrl,
          gatewayReference: init.gatewayReference ?? null,
        },
      });
      return toInitDto(updated);
    } catch (err) {
      // No money moves at initialize; closing this record lets the customer start again.
      this.logger.warn({ err, reference: payment.reference }, 'Gateway initialize failed');
      await this.prisma.paymentRecord.updateMany({
        where: { id: payment.id, status: 'INITIALIZED' },
        data: { status: 'FAILED', failureReason: 'Gateway initialization failed' },
      });
      throw new AppError(
        'PAYMENT_INITIALIZATION_FAILED',
        'Could not start the payment. Please try again.',
        HttpStatus.BAD_GATEWAY,
      );
    }
  }

  // ── Verification ──

  /** Customer-facing verify (after redirect). Owner only. */
  async verifyForUser(user: Principal, reference: string) {
    const payment = await this.prisma.paymentRecord.findUnique({
      where: { reference },
      include: { order: true, wallet: true },
    });
    if (!payment || !(await this.mayCheck(user.userId, payment)))
      throw AppError.notFound('PAYMENT_NOT_FOUND', 'Payment not found');
    await this.verify(reference).catch((err: unknown) => {
      if (err instanceof AppError) throw err;
      throw new AppError(
        'PAYMENT_VERIFICATION_UNAVAILABLE',
        'We could not confirm your payment yet. We will keep checking.',
        HttpStatus.ACCEPTED,
      );
    });
    return this.status(reference);
  }

  /**
   * Who may confirm a payment after the redirect: the order's customer, the wallet's owner, or for
   * an organisation wallet a member allowed to fund it.
   */
  private async mayCheck(
    userId: string,
    p: {
      order: { userId: string } | null;
      wallet: { userId: string | null; organizationId: string | null } | null;
    },
  ): Promise<boolean> {
    if (p.order) return p.order.userId === userId;
    if (p.wallet?.userId) return p.wallet.userId === userId;
    if (p.wallet?.organizationId) {
      const m = await this.prisma.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId: p.wallet.organizationId, userId } },
      });
      return m?.role === 'OWNER' || m?.role === 'ADMIN';
    }
    return false;
  }

  async status(reference: string) {
    const p = await this.prisma.paymentRecord.findUniqueOrThrow({
      where: { reference },
      include: {
        order: { select: { id: true, status: true, orderNumber: true } },
        wallet: { select: { organizationId: true } },
      },
    });
    return {
      reference: p.reference,
      purpose: p.purpose,
      gateway: p.gateway,
      status: p.status,
      expectedKobo: p.expectedKobo.toString(),
      paidKobo: p.paidKobo?.toString() ?? null,
      order: p.order,
      /** Set when this funded a business wallet (the page returns there). */
      organizationId: p.wallet?.organizationId ?? null,
    };
  }

  /**
   * Asks the gateway for the truth and applies it exactly once. Throws if the gateway cannot be
   * reached (the caller — job, sweeper or customer — will try again later).
   */
  async verify(reference: string): Promise<void> {
    const payment = await this.prisma.paymentRecord.findUnique({ where: { reference } });
    if (!payment) throw AppError.notFound('PAYMENT_NOT_FOUND', 'Payment not found');
    if (
      payment.gateway === 'WALLET' ||
      !['INITIALIZED', 'PENDING', 'ABANDONED'].includes(payment.status)
    )
      return;
    const gateway = this.gateways.find(payment.gateway);
    if (!gateway?.isConfigured()) throw new Error(`Gateway ${payment.gateway} not configured`);
    const result = await gateway.verify(reference);
    await this.apply(payment.id, result);
  }

  /** Applies a gateway's verified answer to a payment record exactly once. */
  async apply(paymentId: string, result: VerifyResult): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'payment_records', paymentId);
      const payment = await tx.paymentRecord.findUniqueOrThrow({ where: { id: paymentId } });
      if (!['INITIALIZED', 'PENDING', 'ABANDONED'].includes(payment.status)) return; // Resolved concurrently.
      const base = {
        verificationPayload: result.redacted as never,
        gatewayReference: result.gatewayReference ?? payment.gatewayReference,
      };

      switch (result.status) {
        case 'PENDING':
        case 'NOT_FOUND':
          if (payment.status === 'INITIALIZED')
            await tx.paymentRecord.update({
              where: { id: paymentId },
              data: { ...base, status: 'PENDING' },
            });
          return;
        case 'FAILED':
        case 'ABANDONED':
          await tx.paymentRecord.update({
            where: { id: paymentId },
            data: {
              ...base,
              status: result.status,
              failureReason: `Gateway reported ${result.status.toLowerCase()}`,
            },
          });
          return;
        case 'SUCCESS':
          break;
      }

      const paid = result.amountKobo!;
      const verified = {
        ...base,
        paidKobo: paid,
        feeKobo: result.feeKobo ?? null,
        verifiedAt: new Date(),
      };
      if ((result.currency ?? 'NGN') !== payment.currency) {
        // Never post money in a currency we did not expect; finance must investigate.
        await tx.paymentRecord.update({
          where: { id: paymentId },
          data: {
            ...verified,
            status: 'REQUIRES_REVIEW',
            failureReason: `Currency mismatch: ${result.currency}`,
          },
        });
        await this.audit.record(
          {
            action: 'payment.currency_mismatch',
            actorType: 'SYSTEM',
            actorId: null,
            entityType: 'payment_record',
            entityId: paymentId,
            outcome: 'FAILURE',
            metadata: { currency: result.currency ?? null },
          },
          tx,
        );
        return;
      }
      const clearing = ACCOUNTS.pspClearing(payment.gateway);

      if (payment.purpose === 'WALLET_FUNDING') {
        const wallet = await tx.wallet.findUniqueOrThrow({ where: { id: payment.walletId! } });
        await tx.paymentRecord.update({
          where: { id: paymentId },
          data: { ...verified, status: 'SUCCESS' },
        });
        await this.ledger.post(tx, {
          kind: 'wallet.funded',
          idempotencyKey: `payment:${paymentId}:funding`,
          description: `Wallet funding ${payment.reference}`,
          paymentRecordId: paymentId,
          entries: [
            { accountCode: clearing, direction: 'DEBIT', amountKobo: paid },
            { accountId: wallet.ledgerAccountId, direction: 'CREDIT', amountKobo: paid },
          ],
        });
        // Organisation wallets have no personal activity feed; their statement is the ledger.
        if (wallet.userId)
          await this.feed.record(tx, {
            userId: wallet.userId,
            type: 'WALLET_FUNDING',
            direction: 'CREDIT',
            amountKobo: paid,
            description: 'Wallet funding',
            reference: `funding-${paymentId}`,
          });
        return;
      }

      const orderId = payment.orderId!;
      await lockRow(tx, 'orders', orderId);
      const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });

      if (order.status === 'PENDING_PAYMENT' && paid >= order.totalKobo) {
        await tx.paymentRecord.update({
          where: { id: paymentId },
          data: { ...verified, status: 'SUCCESS' },
        });
        const updated = await tx.paymentRecord.findUniqueOrThrow({ where: { id: paymentId } });
        await this.orders.markPaid(tx, order, updated, { accountCode: clearing });
        if (paid > order.totalKobo)
          await this.holdForRefund(tx, updated, paid - order.totalKobo, 'Overpayment');
        return;
      }

      // Money arrived that cannot be applied: underpaid, or the order was cancelled/already paid.
      const why =
        order.status !== 'PENDING_PAYMENT'
          ? `Payment received for ${order.status.toLowerCase()} order`
          : `Underpaid: expected ${order.totalKobo}, received ${paid}`;
      await tx.paymentRecord.update({
        where: { id: paymentId },
        data: { ...verified, status: 'REQUIRES_REVIEW', failureReason: why.slice(0, 255) },
      });
      const updated = await tx.paymentRecord.findUniqueOrThrow({ where: { id: paymentId } });
      await this.holdForRefund(tx, updated, paid, why);
    });
  }

  /** Moves unapplied money to REFUNDS_PAYABLE and raises a refund for it. */
  private async holdForRefund(
    tx: PrismaTx,
    payment: PaymentRecord,
    amount: bigint,
    reason: string,
  ) {
    await this.ledger.post(tx, {
      kind: 'payment.unapplied',
      idempotencyKey: `payment:${payment.id}:unapplied`,
      description: `${reason} (${payment.reference})`.slice(0, 255),
      orderId: payment.orderId ?? undefined,
      paymentRecordId: payment.id,
      entries: [
        {
          accountCode: ACCOUNTS.pspClearing(payment.gateway),
          direction: 'DEBIT',
          amountKobo: amount,
        },
        { accountCode: ACCOUNTS.REFUNDS_PAYABLE, direction: 'CREDIT', amountKobo: amount },
      ],
    });
    await this.refunds.create(tx, {
      orderId: payment.orderId!,
      amountKobo: amount,
      source: 'REFUNDS_PAYABLE',
      paymentRecordId: payment.id,
      destination: 'ORIGINAL_METHOD',
      reason,
      requestedById: null,
    });
  }

  // ── Webhooks ──

  async handleWebhook(
    code: GatewayCode,
    rawBody: Buffer | undefined,
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ) {
    const gateway = this.gateways.find(code);
    if (!gateway?.isConfigured() || !rawBody || !gateway.verifyWebhookSignature(rawBody, headers)) {
      // Unsigned/forged requests are rejected and not stored.
      throw new AppError('INVALID_SIGNATURE', 'Invalid webhook signature', HttpStatus.UNAUTHORIZED);
    }
    const parsed = gateway.parseWebhook(body);
    try {
      await this.prisma.$transaction(async (tx) => {
        const event = await tx.webhookEvent.create({
          data: {
            source: code,
            externalEventId: parsed.eventId.slice(0, 160),
            eventType: parsed.eventType.slice(0, 96),
            signatureValid: true,
            payload: body as never,
          },
        });
        if (parsed.kind === 'PAYMENT' && parsed.reference) {
          await this.outbox.add(tx, {
            topic: 'payment.verify',
            dedupeKey: `payment.verify:webhook:${event.id}`,
            payload: { reference: parsed.reference, webhookEventId: event.id },
          });
        } else if (parsed.kind === 'RESERVED_ACCOUNT' && parsed.reference) {
          await this.outbox.add(tx, {
            topic: 'payment.reserved_transfer',
            dedupeKey: `payment.reserved_transfer:webhook:${event.id}`,
            payload: {
              gateway: code,
              transactionReference: parsed.reference,
              webhookEventId: event.id,
            },
          });
        } else if (parsed.kind === 'REFUND' && parsed.reference) {
          await this.outbox.add(tx, {
            topic: 'refund.webhook',
            dedupeKey: `refund.webhook:${event.id}`,
            payload: { reference: parsed.reference, webhookEventId: event.id },
          });
        } else {
          await tx.webhookEvent.update({
            where: { id: event.id },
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

  // ── Sweeper ──

  async sweep(now = new Date()) {
    let verified = 0;
    let abandoned = 0;
    const open = await this.prisma.paymentRecord.findMany({
      where: {
        status: { in: [...OPEN] },
        gateway: { not: 'WALLET' },
        createdAt: { lt: new Date(now.getTime() - STALE_AFTER_MS) },
      },
      orderBy: { createdAt: 'asc' },
      take: 50,
    });
    for (const p of open) {
      try {
        await this.verify(p.reference);
        verified += 1;
      } catch (err) {
        this.logger.warn({ err, reference: p.reference }, 'Sweeper verify failed');
        continue;
      }
      if (p.createdAt.getTime() < now.getTime() - ABANDON_AFTER_MS) {
        const r = await this.prisma.paymentRecord.updateMany({
          where: { id: p.id, status: { in: [...OPEN] } },
          data: { status: 'ABANDONED', failureReason: 'No successful payment within 24 hours' },
        });
        abandoned += r.count;
      }
    }

    const expired = await this.prisma.order.findMany({
      where: { status: 'PENDING_PAYMENT', expiresAt: { lt: now } },
      select: { id: true },
      take: 200,
    });
    let cancelled = 0;
    for (const o of expired) {
      const ok = await this.prisma.$transaction(async (tx) => {
        await lockRow(tx, 'orders', o.id);
        return this.state.tryTransition(tx, o.id, ['PENDING_PAYMENT'], 'CANCELLED', {
          reason: 'Payment window expired',
        });
      });
      if (ok) cancelled += 1;
    }
    const recovered = await this.fulfilment.recoverStalledAttempts();
    return { verified, abandoned, cancelled, recovered };
  }
}

function toInitDto(p: PaymentRecord) {
  return {
    reference: p.reference,
    gateway: p.gateway,
    status: p.status,
    checkoutUrl: p.checkoutUrl,
    amountKobo: p.expectedKobo.toString(),
  };
}
