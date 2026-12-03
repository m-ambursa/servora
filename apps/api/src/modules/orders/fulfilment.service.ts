import { Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { EncryptionService } from '../../common/crypto/encryption.service.js';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type { ProviderTransaction } from '../../generated/prisma/client.js';
import {
  lagosRequestIdPrefix,
  LOW_BALANCE_ALERT_WINDOW_MS,
  type VtuPurchaseRequest,
  type VtuResult,
} from '../../integrations/vtu/vtu-provider.port.js';
import { AuditService } from '../audit/audit.service.js';
import { CommissionService } from '../commissions/commission.service.js';
import { PricingService, routeCost } from '../catalogue/pricing.service.js';
import { ACCOUNTS, LedgerService } from '../ledger/ledger.service.js';
import { RefundService } from '../refunds/refund.service.js';
import { FulfilmentRegistry } from './fulfilment.registry.js';
import { OrderStateMachine } from './order-state.js';

const PROVIDER_CALL_TIMEOUT_MS = 45_000;
/**
 * A requery answering "no such request" is only trusted once the attempt is this old: a provider
 * can take a moment to index a request it has just accepted.
 */
const NOT_FOUND_TRUSTED_AFTER_MS = 10 * 60_000;

/**
 * Delivers paid orders through provider routes.
 *
 * - SUCCESS → settle (escrow → provider float + margin + fees).
 * - Definitive FAILED → fail over to the next route; if none, fail the order and refund.
 * - Anything else (timeout, network error, PENDING) → UNKNOWN: requery the SAME request on a
 *   backoff schedule; never send a new purchase while the outcome is unknown. When the schedule
 *   is exhausted the order goes to REQUIRES_REVIEW for a human.
 */
@Injectable()
export class FulfilmentService implements OnModuleInit {
  private readonly logger = new Logger(FulfilmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: FulfilmentRegistry,
    private readonly jobs: JobRegistry,
    private readonly outbox: OutboxService,
    private readonly pricing: PricingService,
    private readonly ledger: LedgerService,
    private readonly state: OrderStateMachine,
    private readonly refunds: RefundService,
    private readonly crypto: EncryptionService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
    private readonly commissions: CommissionService,
  ) {}

  onModuleInit(): void {
    this.jobs.register<{ orderId: string }>({
      topic: 'order.paid',
      queue: 'fulfilment',
      handler: (p) => this.start(p.orderId),
    });
    this.jobs.register<{ providerTransactionId: string; n: number }>({
      topic: 'provider.requery',
      queue: 'requery',
      handler: (p) => this.requery(p.providerTransactionId, p.n),
    });
  }

  /** Claims a PAID order (CAS PAID → PROCESSING) and makes the first provider attempt. */
  async start(orderId: string): Promise<void> {
    const kind = await this.prisma.order.findUnique({
      where: { id: orderId },
      select: { service: { select: { kind: true } } },
    });
    if (kind?.service.kind !== 'INSTANT') return; // Assisted orders follow the request workflow.
    const claimed = await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', orderId);
      return (
        (await this.state.tryTransition(tx, orderId, ['PAID'], 'PROCESSING', {
          reason: 'Fulfilment started',
        })) !== null
      );
    });
    if (!claimed) return; // Already claimed by another worker or no longer PAID.
    await this.attempt(orderId);
  }

  /** Creates the next attempt on the next untried route and calls the provider. */
  private async attempt(orderId: string): Promise<void> {
    const prepared = await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', orderId);
      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        include: { items: true, providerTransactions: true, service: true },
      });
      if (order.status !== 'PROCESSING') return null;
      // Never start a new attempt while an earlier one is unresolved.
      if (order.providerTransactions.some((p) => p.status === 'PENDING' || p.status === 'UNKNOWN'))
        return null;
      const item = order.items[0]!;
      const tried = new Set(order.providerTransactions.map((p) => p.providerId));
      const route = (await this.pricing.activeRoutes(item.productId, tx)).find(
        (r) => !tried.has(r.providerId) && this.registry.provider(r.provider.code),
      );
      if (!route) {
        await this.failAndRefund(
          tx,
          orderId,
          order.providerTransactions.length === 0
            ? 'No provider available'
            : 'All providers declined the request',
        );
        return null;
      }
      const attemptNo = order.providerTransactions.length + 1;
      const request: VtuPurchaseRequest = {
        requestId: `${lagosRequestIdPrefix(new Date())}${order.orderNumber.replace('SVR-', 'S')}A${attemptNo}`,
        providerProductCode: route.providerProductCode,
        serviceCode: order.service.code,
        faceValueKobo: item.faceValueKobo,
        attributes: item.attributes as Record<string, string>,
      };
      const ptx = await tx.providerTransaction.create({
        data: {
          orderId,
          providerId: route.providerId,
          attemptNo,
          requestId: request.requestId,
          status: 'PENDING',
          requestRedacted: {
            providerProductCode: request.providerProductCode,
            faceValueKobo: request.faceValueKobo.toString(),
          },
        },
      });
      return { ptx, request, providerCode: route.provider.code };
    });
    if (!prepared) return;

    const adapter = this.registry.provider(prepared.providerCode)!;
    const started = Date.now();
    let result: VtuResult | null = null;
    try {
      result = await withTimeout(adapter.purchase(prepared.request), PROVIDER_CALL_TIMEOUT_MS);
    } catch (err) {
      this.logger.warn(
        { err, requestId: prepared.request.requestId },
        'Provider purchase outcome unknown',
      );
    }
    await this.applyResult(prepared.ptx.id, result, Date.now() - started, 0);
  }

  async requery(providerTransactionId: string, n: number): Promise<void> {
    const ptx = await this.prisma.providerTransaction.findUnique({
      where: { id: providerTransactionId },
      include: { provider: true, order: { include: { items: true, service: true } } },
    });
    if (!ptx || (ptx.status !== 'UNKNOWN' && ptx.status !== 'PENDING')) return;
    const adapter = this.registry.provider(ptx.provider.code);
    const item = ptx.order.items[0]!;
    const route = await this.prisma.productProviderRoute.findUnique({
      where: { productId_providerId: { productId: item.productId, providerId: ptx.providerId } },
    });
    let result: VtuResult | null = null;
    if (adapter && route) {
      try {
        result = await withTimeout(
          adapter.requery({
            requestId: ptx.requestId,
            providerProductCode: route.providerProductCode,
            serviceCode: ptx.order.service.code,
            faceValueKobo: item.faceValueKobo,
            attributes: item.attributes as Record<string, string>,
          }),
          PROVIDER_CALL_TIMEOUT_MS,
        );
      } catch (err) {
        this.logger.warn({ err, requestId: ptx.requestId }, 'Requery failed');
      }
    }
    await this.prisma.providerTransaction.update({
      where: { id: ptx.id },
      data: { requeryCount: { increment: 1 }, lastRequeryAt: new Date() },
    });
    await this.applyResult(ptx.id, result, null, n + 1);
  }

  /** Records a provider outcome. `null` = unknown. `n` = requeries done so far. */
  private async applyResult(
    ptxId: string,
    result: VtuResult | null,
    latencyMs: number | null,
    n: number,
  ): Promise<void> {
    let failover = false;
    await this.prisma.$transaction(async (tx) => {
      const ptx = await tx.providerTransaction.findUniqueOrThrow({ where: { id: ptxId } });
      await lockRow(tx, 'orders', ptx.orderId);
      await lockRow(tx, 'provider_transactions', ptxId);
      const current = await tx.providerTransaction.findUniqueOrThrow({ where: { id: ptxId } });
      if (current.status === 'SUCCESS' || current.status === 'FAILED') return; // Already resolved.
      let outcome: string = result?.outcome ?? 'UNKNOWN';
      if (outcome === 'NOT_FOUND') {
        // The provider never received this request id: safe to treat as failed (and fail over)
        // once enough time has passed; before that it may simply not be visible yet.
        outcome =
          Date.now() - current.createdAt.getTime() >= NOT_FOUND_TRUSTED_AFTER_MS
            ? 'FAILED'
            : 'UNKNOWN';
      }
      const common = {
        providerReference: result?.providerReference ?? current.providerReference,
        ...(result?.units ? { units: result.units.slice(0, 32) } : {}),
        ...(result?.costKobo !== undefined ? { costKobo: result.costKobo } : {}),
        responseRedacted: (result?.redactedResponse ??
          current.responseRedacted ??
          undefined) as never,
        ...(latencyMs !== null ? { latencyMs } : {}),
      };

      if (outcome === 'SUCCESS') {
        const updated = await tx.providerTransaction.update({
          where: { id: ptxId },
          data: {
            ...common,
            status: 'SUCCESS',
            tokenEnc: result?.token ? this.crypto.encrypt(result.token, `token:${ptxId}`) : null,
          },
        });
        await this.settle(tx, updated);
        return;
      }
      if (outcome === 'FAILED') {
        await tx.providerTransaction.update({
          where: { id: ptxId },
          data: { ...common, status: 'FAILED' },
        });
        if (result?.failureKind === 'PROVIDER_LOW_BALANCE') {
          const bucket = Math.floor(Date.now() / LOW_BALANCE_ALERT_WINDOW_MS);
          await this.outbox.add(tx, {
            topic: 'provider.low_balance',
            dedupeKey: `provider.low_balance:${current.providerId}:${bucket}`,
            payload: { providerId: current.providerId, source: 'purchase_declined' },
          });
        }
        failover = true;
        return;
      }
      // PENDING or unknown → requery later with the same request id.
      await tx.providerTransaction.update({
        where: { id: ptxId },
        data: { ...common, status: 'UNKNOWN' },
      });
      const schedule = this.config.get('REQUERY_SCHEDULE_SECONDS');
      if (n >= schedule.length) {
        await this.state.tryTransition(tx, current.orderId, ['PROCESSING'], 'REQUIRES_REVIEW', {
          reason: `Provider outcome unknown after ${n} requeries (${current.requestId})`,
        });
        await this.audit.record(
          {
            action: 'order.requires_review',
            actorType: 'SYSTEM',
            actorId: null,
            entityType: 'order',
            entityId: current.orderId,
            metadata: { requestId: current.requestId },
          },
          tx,
        );
        return;
      }
      await this.outbox.add(tx, {
        topic: 'provider.requery',
        dedupeKey: `provider.requery:${ptxId}:${n}`,
        payload: { providerTransactionId: ptxId, n },
        availableAt: new Date(Date.now() + schedule[n]! * 1000),
      });
    });
    if (failover)
      await this.attempt(
        (await this.prisma.providerTransaction.findUniqueOrThrow({ where: { id: ptxId } })).orderId,
      );
  }

  /** Escrow → provider float (cost) + margin + fees. Caller holds the order lock. */
  private async settle(tx: PrismaTx, ptx: ProviderTransaction): Promise<void> {
    const order = await tx.order.findUniqueOrThrow({
      where: { id: ptx.orderId },
      include: { items: true },
    });
    const provider = await tx.serviceProvider.findUniqueOrThrow({ where: { id: ptx.providerId } });
    const item = order.items[0]!;
    const route = await tx.productProviderRoute.findUnique({
      where: { productId_providerId: { productId: item.productId, providerId: ptx.providerId } },
    });
    const expected =
      (route ? routeCost(route, item.faceValueKobo) : (item.unitCostKobo ?? item.faceValueKobo)) *
      BigInt(item.quantity);
    // Book what the provider actually charged when it told us, within sanity bounds (a misread
    // field must not post nonsense). Differences from the route's configured cost show up as margin.
    const faceTotal = item.faceValueKobo * BigInt(item.quantity);
    const reported = ptx.costKobo;
    const plausible = reported !== null && reported > 0n && reported <= (faceTotal * 110n) / 100n;
    if (reported !== null && !plausible) {
      this.logger.warn(
        { requestId: ptx.requestId, reported: reported.toString(), expected: expected.toString() },
        'Provider-reported cost out of bounds; using route cost',
      );
    }
    const cost = plausible ? reported : expected;
    const margin = order.subtotalKobo - cost;
    await this.ledger.post(tx, {
      kind: 'order.settled',
      idempotencyKey: `order:${order.id}:settle`,
      description: `Fulfilled order ${order.orderNumber} via ${provider.code}`,
      orderId: order.id,
      entries: [
        { accountCode: ACCOUNTS.ORDER_ESCROW, direction: 'DEBIT', amountKobo: order.totalKobo },
        {
          accountCode: ACCOUNTS.providerFloat(provider.code),
          direction: 'CREDIT',
          amountKobo: cost,
        },
        {
          accountCode: ACCOUNTS.SERVICE_MARGIN,
          direction: margin >= 0n ? 'CREDIT' : 'DEBIT',
          amountKobo: margin >= 0n ? margin : -margin,
        },
        { accountCode: ACCOUNTS.SERVICE_FEES, direction: 'CREDIT', amountKobo: order.feeKobo },
      ],
    });
    await this.state.transition(tx, order.id, ['PROCESSING', 'REQUIRES_REVIEW'], 'SUCCESS', {
      reason: `Delivered by ${provider.code}`,
      data: { completedAt: new Date(), providerReference: ptx.providerReference },
    });
    await this.outbox.add(tx, {
      topic: 'order.completed',
      dedupeKey: `order.completed:${order.id}`,
      payload: { orderId: order.id },
    });
    await this.outbox.add(tx, {
      topic: 'commission.accrue',
      dedupeKey: `commission.accrue:${order.id}`,
      payload: { orderId: order.id },
    });
  }

  private async failAndRefund(tx: PrismaTx, orderId: string, reason: string): Promise<void> {
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    await this.state.transition(tx, orderId, ['PROCESSING', 'REQUIRES_REVIEW'], 'FAILED', {
      reason,
      data: { failureReason: reason },
    });
    await this.refunds.create(tx, {
      orderId,
      amountKobo: order.totalKobo,
      source: 'ORDER_ESCROW',
      reason: `Automatic refund: ${reason}`,
      requestedById: null,
    });
    await this.outbox.add(tx, {
      topic: 'order.failed',
      dedupeKey: `order.failed:${orderId}`,
      payload: { orderId },
    });
  }

  // ── Operations ──

  /** Immediate requery of the unresolved attempt (ops button). */
  async requeryNow(orderId: string): Promise<{ requeried: boolean }> {
    const ptx = await this.prisma.providerTransaction.findFirst({
      where: { orderId, status: { in: ['UNKNOWN', 'PENDING'] } },
      orderBy: { attemptNo: 'desc' },
    });
    if (!ptx)
      throw AppError.conflict(
        'NOTHING_TO_REQUERY',
        'This order has no unresolved provider transaction.',
      );
    // Requery from REQUIRES_REVIEW resumes the pipeline.
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', orderId);
      await this.state.tryTransition(tx, orderId, ['REQUIRES_REVIEW'], 'PROCESSING', {
        reason: 'Manual requery',
      });
    });
    await this.requery(ptx.id, this.config.get('REQUERY_SCHEDULE_SECONDS').length - 1);
    return { requeried: true };
  }

  /**
   * The provider told us (signed webhook) that a request has an outcome: ask it now instead of
   * waiting for the next scheduled requery. The webhook is only a trigger; the outcome applied is
   * whatever the provider's own lookup returns. Resumes orders parked in REQUIRES_REVIEW.
   */
  async requeryOnProviderEvent(providerTransactionId: string): Promise<boolean> {
    const ptx = await this.prisma.providerTransaction.findUnique({
      where: { id: providerTransactionId },
    });
    if (!ptx || (ptx.status !== 'UNKNOWN' && ptx.status !== 'PENDING')) return false;
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', ptx.orderId);
      await this.state.tryTransition(tx, ptx.orderId, ['REQUIRES_REVIEW'], 'PROCESSING', {
        reason: 'Provider reported an outcome',
      });
    });
    await this.requery(ptx.id, ptx.requeryCount);
    return true;
  }

  /**
   * Manual resolution after checking the provider's portal. SUCCESS settles; FAILED fails the
   * attempt and refunds (no automatic re-purchase from review).
   */
  async resolve(
    orderId: string,
    outcome: 'SUCCESS' | 'FAILED',
    reason: string,
    actorId: string,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', orderId);
      const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      if (order.status !== 'REQUIRES_REVIEW')
        throw AppError.conflict(
          'ORDER_NOT_IN_REVIEW',
          'Only orders in review can be resolved manually.',
        );
      const ptx = await tx.providerTransaction.findFirst({
        where: { orderId, status: { in: ['UNKNOWN', 'PENDING'] } },
        orderBy: { attemptNo: 'desc' },
      });
      if (!ptx)
        throw AppError.conflict(
          'NOTHING_TO_RESOLVE',
          'This order has no unresolved provider transaction.',
        );
      await tx.providerTransaction.update({ where: { id: ptx.id }, data: { status: outcome } });
      if (outcome === 'SUCCESS') await this.settle(tx, ptx);
      else await this.failAndRefund(tx, orderId, `Resolved as failed: ${reason}`);
      await this.audit.record(
        {
          action: 'order.resolve',
          actorId,
          entityType: 'order',
          entityId: orderId,
          after: { outcome },
          metadata: { reason, requestId: ptx.requestId },
        },
        tx,
      );
    });
  }

  /**
   * A delivered instant order whose provider later reversed the transaction (the provider
   * refunded our float, the customer got no value). Staff confirm the reversal with the provider
   * first. The settlement is posted in reverse (escrow holds the money again), the order fails
   * with a full refund to where it was paid from, and the order's commissions are reversed.
   */
  async reverseDelivered(orderId: string, reason: string, actorId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', orderId);
      const order = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        include: { service: { select: { kind: true } } },
      });
      if (order.status !== 'SUCCESS')
        throw AppError.conflict('ORDER_NOT_DELIVERED', 'Only delivered orders can be reversed.');
      if (order.service.kind !== 'INSTANT')
        throw AppError.conflict(
          'NOT_INSTANT_ORDER',
          'Assisted service orders are not reversed this way; refund them instead.',
        );
      const settle = await tx.ledgerTransaction.findUnique({
        where: { idempotencyKey: `order:${orderId}:settle` },
        include: { entries: true },
      });
      if (!settle)
        throw AppError.conflict('NOT_SETTLED', 'This order has no settlement to reverse.');
      await this.ledger.post(tx, {
        kind: 'order.unsettled',
        idempotencyKey: `order:${orderId}:unsettle`,
        description: `Provider reversal — ${order.orderNumber}`,
        orderId,
        createdById: actorId,
        entries: settle.entries.map((e) => ({
          accountId: e.accountId,
          direction: e.direction === 'DEBIT' ? ('CREDIT' as const) : ('DEBIT' as const),
          amountKobo: e.amountKobo,
        })),
      });
      await this.state.transition(tx, orderId, ['SUCCESS'], 'REQUIRES_REVIEW', {
        reason: `Provider reversed delivery: ${reason}`,
        actorId,
      });
      const reversed = await this.commissions.reverseForOrder(
        tx,
        orderId,
        `Order reversed by provider: ${reason}`,
        actorId,
      );
      await this.failAndRefund(tx, orderId, `Provider reversed the delivery: ${reason}`);
      await this.audit.record(
        {
          action: 'order.reverse_delivery',
          actorId,
          actorType: 'STAFF',
          entityType: 'order',
          entityId: orderId,
          before: { status: 'SUCCESS' },
          after: { status: 'FAILED' },
          metadata: { reason, commissionsReversed: reversed },
        },
        tx,
      );
    });
  }

  /** Sweeper: attempts left PENDING by a crashed worker become UNKNOWN and enter the requery cycle. */
  async recoverStalledAttempts(olderThanMs = 5 * 60_000): Promise<number> {
    const stale = await this.prisma.providerTransaction.findMany({
      where: { status: 'PENDING', updatedAt: { lt: new Date(Date.now() - olderThanMs) } },
      select: { id: true },
      take: 100,
    });
    for (const s of stale) await this.applyResult(s.id, null, null, 0);
    // Orders stuck in PAID (fulfilment job lost) are re-enqueued; the CAS makes this harmless.
    const paid = await this.prisma.order.findMany({
      where: {
        status: 'PAID',
        paidAt: { lt: new Date(Date.now() - olderThanMs) },
        service: { kind: 'INSTANT' },
      },
      select: { id: true },
      take: 100,
    });
    for (const o of paid) {
      await this.prisma.$transaction((tx) =>
        this.outbox.add(tx, {
          topic: 'order.paid',
          dedupeKey: `order.paid:${o.id}:recover:${Date.now()}`,
          payload: { orderId: o.id },
        }),
      );
    }
    return stale.length + paid.length;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}
