import { EncryptionService } from '../../common/crypto/encryption.service.js';
import { randomBytes } from 'node:crypto';
import { HttpStatus, Injectable } from '@nestjs/common';
import { lockRow } from '../../common/db/locks.js';
import { AppError } from '../../common/errors/app-error.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import type { Principal } from '../../common/security/principal.js';
import { SettingsService } from '../../common/settings/settings.service.js';
import type { Channel, Order, OrderItem, PaymentRecord } from '../../generated/prisma/client.js';
import { PricingService, type Quote } from '../catalogue/pricing.service.js';
import { ActivityFeedService } from '../ledger/activity-feed.service.js';
import { ACCOUNTS, LedgerService } from '../ledger/ledger.service.js';
import { WalletService } from '../wallets/wallet.service.js';
import { FulfilmentRegistry } from './fulfilment.registry.js';
import { OrderStateMachine } from './order-state.js';

const BASE32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newOrderNumber(): string {
  const bytes = randomBytes(10);
  let s = '';
  for (const b of bytes) s += BASE32[b % BASE32.length];
  return `SVR-${s}`;
}

export function newReference(prefix: string): string {
  return `${prefix}${randomBytes(12).toString('hex').toUpperCase()}`;
}

export interface CreateOrderInput {
  productId: string;
  amountKobo?: bigint;
  attributes: Record<string, unknown>;
  channel: Channel;
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly pricing: PricingService,
    private readonly registry: FulfilmentRegistry,
    private readonly state: OrderStateMachine,
    private readonly settings: SettingsService,
    private readonly ledger: LedgerService,
    private readonly feed: ActivityFeedService,
    private readonly outbox: OutboxService,
    private readonly wallets: WalletService,
    private readonly crypto: EncryptionService,
  ) {}

  private async audience(userId: string) {
    const agent = await this.prisma.agent.findUnique({ where: { userId } });
    return agent?.status === 'APPROVED'
      ? { audience: 'AGENT' as const, agentTier: agent.tier, agentId: agent.id }
      : { audience: 'CUSTOMER' as const, agentTier: null, agentId: null };
  }

  /** Price for the caller, after checking the product can actually be fulfilled. */
  async quote(user: Principal, productId: string, amountKobo?: bigint) {
    const who = await this.audience(user.userId);
    const quote = await this.pricing.quote(productId, {
      audience: who.audience,
      agentTier: who.agentTier,
      amountKobo,
    });
    await this.assertFulfillable(quote);
    return quote;
  }

  private async assertFulfillable(quote: Quote) {
    const service = await this.prisma.service.findUniqueOrThrow({ where: { id: quote.serviceId } });
    const routes = await this.pricing.activeRoutes(quote.productId);
    const hasProvider = routes.some((r) => this.registry.provider(r.provider.code));
    if (!this.registry.spec(service.code) || !hasProvider) {
      throw new AppError(
        'SERVICE_UNAVAILABLE',
        'This service is temporarily unavailable.',
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }
    return service;
  }

  async create(user: Principal, idempotencyKey: string, input: CreateOrderInput) {
    const existing = await this.prisma.order.findUnique({
      where: { userId_idempotencyKey: { userId: user.userId, idempotencyKey } },
    });
    if (existing) return this.get(user.userId, existing.id);

    const who = await this.audience(user.userId);
    const quote = await this.pricing.quote(input.productId, {
      audience: who.audience,
      agentTier: who.agentTier,
      amountKobo: input.amountKobo,
    });
    const service = await this.assertFulfillable(quote);
    const product = await this.prisma.serviceProduct.findUniqueOrThrow({
      where: { id: input.productId },
    });
    const orderingUser = await this.prisma.user.findUniqueOrThrow({
      where: { id: user.userId },
      select: { phone: true },
    });
    const { attributes, beneficiary } = await this.registry
      .spec(service.code)!
      .validate(input.attributes, {
        product: {
          id: product.id,
          code: product.code,
          networkOrBiller: product.networkOrBiller,
          attributes: (product.attributes ?? {}) as Record<string, unknown>,
          faceValueKobo: product.faceValueKobo,
        },
        amountKobo: input.amountKobo,
        userPhone: orderingUser.phone,
      });
    const expiryMinutes = await this.settings.get('orders.payment_expiry_minutes');

    try {
      const order = await this.prisma.$transaction(async (tx) => {
        const order = await tx.order.create({
          data: {
            orderNumber: newOrderNumber(),
            userId: user.userId,
            agentId: who.agentId,
            serviceId: service.id,
            channel: input.channel,
            subtotalKobo: quote.unitPriceKobo,
            feeKobo: quote.feeKobo,
            totalKobo: quote.totalKobo,
            idempotencyKey,
            beneficiary,
            expiresAt: new Date(Date.now() + expiryMinutes * 60_000),
            items: {
              create: {
                productId: product.id,
                pricingId: quote.pricing.id,
                unitPriceKobo: quote.unitPriceKobo,
                unitCostKobo: quote.unitCostKobo,
                faceValueKobo: quote.faceValueKobo,
                pricingSnapshot: quote.snapshot,
                attributes,
              },
            },
          },
        });
        await tx.orderStatusHistory.create({
          data: {
            orderId: order.id,
            fromStatus: null,
            toStatus: 'PENDING_PAYMENT',
            actorId: user.userId,
          },
        });
        return order;
      });
      return this.get(user.userId, order.id);
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      const raced = await this.prisma.order.findUniqueOrThrow({
        where: { userId_idempotencyKey: { userId: user.userId, idempotencyKey } },
      });
      return this.get(user.userId, raced.id);
    }
  }

  /**
   * Applies a verified payment of exactly the order total: escrow posting, PAID transition,
   * fulfilment enqueued. Caller holds the order row lock.
   */
  async markPaid(
    tx: PrismaTx,
    order: Order,
    payment: PaymentRecord,
    debitAccount: { accountCode?: string; accountId?: string },
  ) {
    await this.ledger.post(tx, {
      kind: 'order.paid',
      idempotencyKey: `order:${order.id}:paid`,
      description: `Payment for order ${order.orderNumber}`,
      orderId: order.id,
      paymentRecordId: payment.id,
      entries: [
        { ...debitAccount, direction: 'DEBIT', amountKobo: order.totalKobo },
        { accountCode: ACCOUNTS.ORDER_ESCROW, direction: 'CREDIT', amountKobo: order.totalKobo },
      ],
    });
    await this.state.transition(tx, order.id, ['PENDING_PAYMENT'], 'PAID', {
      reason: `Payment ${payment.reference} verified`,
      data: {
        paidAt: new Date(),
        paymentMethod: payment.gateway === 'WALLET' ? 'WALLET' : 'GATEWAY',
        paymentReference: payment.reference,
      },
    });
    const service = await tx.service.findUniqueOrThrow({ where: { id: order.serviceId } });
    await this.feed.record(tx, {
      userId: order.userId,
      orderId: order.id,
      type: 'PURCHASE',
      direction: 'DEBIT',
      amountKobo: order.totalKobo,
      description: `${service.name} — ${order.orderNumber}`,
      reference: `purchase-${order.id}`,
    });
    if (service.kind === 'ASSISTED') {
      // Assisted services are worked by people, not providers (ADR-0015); the request workflow
      // tells the customer about the payment.
      await this.outbox.add(tx, {
        topic: 'service_request.paid',
        dedupeKey: `service_request.paid:${order.id}`,
        payload: { orderId: order.id },
      });
      return;
    }
    await this.outbox.add(tx, {
      topic: 'order.paid',
      dedupeKey: `order.paid:${order.id}`,
      payload: { orderId: order.id },
    });
    // Card/transfer payments complete away from our pages: tell the customer we have the money.
    if (payment.gateway !== 'WALLET') {
      await this.outbox.add(tx, {
        topic: 'order.payment_received',
        dedupeKey: `order.payment_received:${order.id}`,
        payload: { orderId: order.id },
      });
    }
  }

  async payWithWallet(user: Principal, orderId: string, pin: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId: user.userId },
    });
    if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    const type = await this.wallets.typeFor(user.userId);
    await this.wallets.assertEnabled(type);
    await this.wallets.verifyPin(user.userId, pin);

    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', orderId);
      const locked = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      if (locked.status !== 'PENDING_PAYMENT')
        throw AppError.conflict('ORDER_NOT_PAYABLE', 'This order is not awaiting payment.');
      if (locked.expiresAt && locked.expiresAt < new Date())
        throw AppError.conflict(
          'ORDER_EXPIRED',
          'This order has expired. Please place a new order.',
        );
      const wallet = await this.wallets.find(user.userId, type, tx);
      if (!wallet)
        throw new AppError(
          'INSUFFICIENT_BALANCE',
          'Insufficient wallet balance.',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      this.wallets.assertActive(wallet);
      await lockRow(tx, 'wallets', wallet.id);
      const payment = await tx.paymentRecord.create({
        data: {
          orderId,
          walletId: wallet.id,
          purpose: 'ORDER',
          gateway: 'WALLET',
          reference: newReference('W'),
          expectedKobo: locked.totalKobo,
          paidKobo: locked.totalKobo,
          status: 'SUCCESS',
          verifiedAt: new Date(),
        },
      });
      // Ledger pre-check raises INSUFFICIENT_BALANCE before anything is committed.
      await this.markPaid(tx, locked, payment, { accountId: wallet.ledgerAccountId });
    });
    return this.get(user.userId, orderId);
  }

  async cancel(user: Principal, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId: user.userId },
    });
    if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', orderId);
      await this.state.transition(tx, orderId, ['PENDING_PAYMENT'], 'CANCELLED', {
        reason: 'Cancelled by customer',
        actorId: user.userId,
      });
    });
    return this.get(user.userId, orderId);
  }

  async list(userId: string, page: number, pageSize: number, status?: Order['status']) {
    const where = { userId, ...(status ? { status } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: { items: true, service: true },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.order.count({ where }),
    ]);
    return { rows: rows.map((o) => toOrderDto(o, o.items, o.service.name)), total };
  }

  /**
   * Decrypted token (electricity PIN etc.) of a delivered order. `userId` null = staff access
   * (the controller enforces the permission and audits it).
   */
  async token(userId: string | null, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, ...(userId ? { userId } : {}) },
      include: { providerTransactions: { where: { status: 'SUCCESS' } } },
    });
    if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    const ptx = order.providerTransactions.find((p) => p.tokenEnc !== null);
    if (!ptx?.tokenEnc) throw AppError.notFound('TOKEN_NOT_AVAILABLE', 'This order has no token');
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      token: this.crypto.decrypt(ptx.tokenEnc, `token:${ptx.id}`),
      units: ptx.units,
    };
  }

  async get(userId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, userId },
      include: {
        items: true,
        service: true,
        statusHistory: { orderBy: { createdAt: 'asc' } },
        providerTransactions: { where: { status: 'SUCCESS' } },
      },
    });
    if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    return {
      units: order.providerTransactions.find((p) => p.units)?.units ?? null,
      ...toOrderDto(order, order.items, order.service.name),
      hasToken: order.providerTransactions.some((p) => p.tokenEnc !== null),
      /** Assisted services: the request this order pays for. */
      serviceRequestId:
        order.items
          .map((i) => (i.attributes as Record<string, unknown> | null)?.serviceRequestId)
          .find((v): v is string => typeof v === 'string') ?? null,
      history: order.statusHistory.map((h) => ({
        from: h.fromStatus,
        to: h.toStatus,
        at: h.createdAt,
      })),
    };
  }
}

export function toOrderDto(o: Order, items: OrderItem[], serviceName: string) {
  return {
    id: o.id,
    orderNumber: o.orderNumber,
    status: o.status,
    service: serviceName,
    channel: o.channel,
    paymentMethod: o.paymentMethod,
    currency: o.currency,
    subtotalKobo: kobo(o.subtotalKobo),
    feeKobo: kobo(o.feeKobo),
    totalKobo: kobo(o.totalKobo),
    beneficiary: o.beneficiary,
    failureReason: o.failureReason,
    items: items.map((i) => ({
      productId: i.productId,
      quantity: i.quantity,
      unitPriceKobo: kobo(i.unitPriceKobo),
      faceValueKobo: kobo(i.faceValueKobo),
    })),
    paidAt: o.paidAt,
    completedAt: o.completedAt,
    expiresAt: o.expiresAt,
    createdAt: o.createdAt,
  };
}
