import { randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import {
  DISCLAIMER_VERSION,
  documentRequirements,
  SERVICE_REQUEST_FORMS,
  SERVICE_REQUEST_TYPE_INFO,
  type ServiceRequestType,
} from '@servora/shared';
import type { z } from 'zod';
import { EncryptionService } from '../../common/crypto/encryption.service.js';
import { lockRow } from '../../common/db/locks.js';
import { AppError, type FieldError } from '../../common/errors/app-error.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { JobsService } from '../../common/jobs/jobs.service.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import { SettingsService } from '../../common/settings/settings.service.js';
import { AppConfig } from '../../common/config/app-config.js';
import type {
  Channel,
  Prisma,
  ServiceRequest,
  ServiceRequestStatus,
} from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';
import { PricingService } from '../catalogue/pricing.service.js';
import { ACCOUNTS, LedgerService } from '../ledger/ledger.service.js';
import { NotificationService } from '../notifications/notification.service.js';
import { OrderStateMachine } from '../orders/order-state.js';
import { newOrderNumber } from '../orders/orders.service.js';
import { RefundService } from '../refunds/refund.service.js';
import { type Actor, actorType, CUSTOMER_EDITABLE, TERMINAL_STATUSES } from './actor.js';
import { documentDto } from './documents.service.js';
import { PartnersService } from './partners.service.js';
import { canTransition, humanStatus, ServiceRequestStateMachine } from './service-request-state.js';

const BASE32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function newRequestNumber(): string {
  const bytes = randomBytes(10);
  let s = '';
  for (const b of bytes) s += BASE32[b % BASE32.length];
  return `SR-${s}`;
}

/** NIN fields used for the blind index (exact-match lookup without decryption). */
const NIN_FIELD: Partial<Record<ServiceRequestType, string>> = {
  CAC_BUSINESS_NAME: 'proprietorNin',
  NIN_MODIFICATION: 'nin',
};

/** Customers may cancel themselves only before a partner starts work. */
const CUSTOMER_CANCELLABLE: readonly ServiceRequestStatus[] = [
  'DRAFT',
  'SUBMITTED',
  'UNDER_REVIEW',
  'AWAITING_CUSTOMER_INFO',
];

type FormInput = { details: Record<string, unknown>; sensitive: Record<string, unknown> };

function mask(value: string): string {
  return value.length <= 4 ? '****' : `${'*'.repeat(value.length - 4)}${value.slice(-4)}`;
}

function maskSensitive(sensitive: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(sensitive)) {
    out[k] = Array.isArray(v) ? v.map((x) => mask(String(x))) : mask(String(v));
  }
  return out;
}

/**
 * Assisted services (ADR-0015). A request is a form + documents. Submitting creates an order at
 * the configured price; payment moves the request to SUBMITTED. Staff review it, ask the customer
 * for information, and assign it to an accredited partner of the right type, who does the
 * regulated work. Completion settles the order (escrow → revenue, partner fee payable);
 * rejection or cancellation after payment refunds it.
 */
@Injectable()
export class ServiceRequestsService implements OnModuleInit {
  private readonly logger = new Logger(ServiceRequestsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: EncryptionService,
    private readonly state: ServiceRequestStateMachine,
    private readonly orderState: OrderStateMachine,
    private readonly pricing: PricingService,
    private readonly settings: SettingsService,
    private readonly ledger: LedgerService,
    private readonly refunds: RefundService,
    private readonly outbox: OutboxService,
    private readonly registry: JobRegistry,
    private readonly jobs: JobsService,
    private readonly notifications: NotificationService,
    private readonly partners: PartnersService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    this.registry.register<{ orderId: string }>({
      topic: 'service_request.paid',
      queue: 'fulfilment',
      handler: (p) => this.onPaid(p.orderId),
    });
    this.registry.register({
      topic: 'service_requests.sweep',
      queue: 'maintenance',
      attempts: 1,
      handler: () => this.recoverPaid().then(() => undefined),
    });
    this.jobs.registerSchedule({
      id: 'service-requests-sweep',
      topic: 'service_requests.sweep',
      everyMs: this.config.get('SWEEPER_INTERVAL_SECONDS') * 1000,
    });
  }

  // ── Forms ──

  private validate(type: ServiceRequestType, input: FormInput) {
    const forms = SERVICE_REQUEST_FORMS[type];
    const errors: FieldError[] = [];
    const collect = (prefix: string, issues: z.core.$ZodIssue[]) => {
      for (const i of issues)
        errors.push({ path: [prefix, ...i.path.map(String)].join('.'), message: i.message });
    };
    const details = forms.details.safeParse(input.details);
    const sensitive = forms.sensitive.safeParse(input.sensitive);
    if (!details.success) collect('details', details.error.issues);
    if (!sensitive.success) collect('sensitive', sensitive.error.issues);
    if (details.success && sensitive.success && type === 'CAC_LIMITED_COMPANY') {
      const d = details.data as { directors: unknown[] };
      const s = sensitive.data as { directorNins: string[] };
      if (d.directors.length !== s.directorNins.length)
        errors.push({ path: 'sensitive.directorNins', message: 'Give one NIN for each director' });
    }
    if (errors.length) throw AppError.validation(errors);
    return {
      details: details.data as Record<string, unknown>,
      sensitive: sensitive.data as Record<string, unknown>,
    };
  }

  /** The product must belong to the request type (and affidavit kind) and be orderable. */
  private async checkProduct(
    type: ServiceRequestType,
    productId: string,
    details: Record<string, unknown>,
  ) {
    const product = await this.prisma.serviceProduct.findUnique({
      where: { id: productId },
      include: { service: true },
    });
    const attrs = (product?.attributes ?? {}) as Record<string, unknown>;
    const info = SERVICE_REQUEST_TYPE_INFO[type];
    if (
      !product ||
      product.service.code !== info.serviceCode ||
      product.service.kind !== 'ASSISTED' ||
      attrs.requestType !== type ||
      (type === 'AFFIDAVIT' && attrs.affidavitType !== details.affidavitType)
    ) {
      throw AppError.validation([
        { path: 'productId', message: 'This option does not match the request' },
      ]);
    }
    // Throws PRODUCT_NOT_FOUND / PRICE_NOT_AVAILABLE when it cannot be bought right now.
    await this.pricing.quote(product.id, { audience: 'CUSTOMER' });
    return product;
  }

  private encryptSensitive(id: string, type: ServiceRequestType, s: Record<string, unknown>) {
    const ninField = NIN_FIELD[type];
    const nin = ninField ? (s[ninField] as string | undefined) : undefined;
    return {
      sensitiveDataEnc: Object.keys(s).length
        ? this.crypto.encrypt(JSON.stringify(s), `service_request:${id}`)
        : null,
      ninBlindIndex: nin ? this.crypto.hmac('nin', nin) : null,
    };
  }

  private decryptSensitive(r: ServiceRequest): Record<string, unknown> {
    if (!r.sensitiveDataEnc) return {};
    return JSON.parse(this.crypto.decrypt(r.sensitiveDataEnc, `service_request:${r.id}`)) as Record<
      string,
      unknown
    >;
  }

  // ── Customer ──

  async create(
    userId: string,
    input: { type: ServiceRequestType; productId: string } & FormInput,
    channel: Channel = 'WEB',
  ) {
    const form = this.validate(input.type, input);
    const product = await this.checkProduct(input.type, input.productId, form.details);
    const id = randomUUID();
    const request = await this.prisma.$transaction(async (tx) => {
      const created = await tx.serviceRequest.create({
        data: {
          id,
          requestNumber: newRequestNumber(),
          userId,
          serviceId: product.serviceId,
          productId: product.id,
          type: input.type,
          channel,
          formData: form.details as Prisma.InputJsonObject,
          ...this.encryptSensitive(id, input.type, form.sensitive),
        },
      });
      await tx.serviceRequestEvent.create({
        data: {
          serviceRequestId: id,
          kind: 'STATUS',
          toStatus: 'DRAFT',
          actorId: userId,
          note: 'Request started',
        },
      });
      return created;
    });
    return this.customerView(userId, request.id);
  }

  private async loadOwned(userId: string, id: string): Promise<ServiceRequest> {
    const r = await this.prisma.serviceRequest.findFirst({ where: { id, userId } });
    if (!r) throw AppError.notFound('REQUEST_NOT_FOUND', 'Request not found');
    return r;
  }

  async update(
    userId: string,
    id: string,
    input: { productId?: string | undefined } & Partial<FormInput>,
  ) {
    const r = await this.loadOwned(userId, id);
    if (!CUSTOMER_EDITABLE.includes(r.status))
      throw AppError.conflict(
        'REQUEST_LOCKED',
        'This request can no longer be changed. Contact support if something is wrong.',
      );
    const type = r.type;
    const form = this.validate(type, {
      details: input.details ?? (r.formData as Record<string, unknown>),
      sensitive: input.sensitive ?? this.decryptSensitive(r),
    });
    const productId = input.productId ?? r.productId!;
    // After payment the product (and so the price) is fixed.
    if (r.status !== 'DRAFT' && productId !== r.productId)
      throw AppError.conflict('REQUEST_LOCKED', 'The option cannot change after payment.');
    await this.checkProduct(type, productId, form.details);
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', id);
      await tx.serviceRequest.update({
        where: { id },
        data: {
          productId,
          formData: form.details as Prisma.InputJsonObject,
          ...this.encryptSensitive(id, type, form.sensitive),
        },
      });
      // A pending order for another price is no longer valid.
      if (productId !== r.productId && r.orderId) await this.cancelUnpaidOrder(tx, r.orderId);
    });
    return this.customerView(userId, id);
  }

  async customerView(userId: string, id: string) {
    const r = await this.prisma.serviceRequest.findFirst({
      where: { id, userId },
      include: {
        product: true,
        order: true,
        events: { where: { visibleToCustomer: true }, orderBy: { createdAt: 'asc' } },
        documents: {
          where: {
            visibility: 'CUSTOMER',
            OR: [{ deletedAt: null }, { scanStatus: { in: ['INFECTED', 'FAILED'] } }],
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });
    if (!r) throw AppError.notFound('REQUEST_NOT_FOUND', 'Request not found');
    const quote = r.product
      ? await this.pricing.quote(r.product.id, { audience: 'CUSTOMER' }).catch(() => null)
      : null;
    return {
      ...this.summary(r),
      details: r.formData,
      sensitive: maskSensitive(this.decryptSensitive(r)),
      product: r.product ? { id: r.product.id, name: r.product.name } : null,
      price: quote
        ? {
            subtotalKobo: kobo(quote.unitPriceKobo),
            feeKobo: kobo(quote.feeKobo),
            totalKobo: kobo(quote.totalKobo),
          }
        : null,
      order: r.order
        ? {
            id: r.order.id,
            orderNumber: r.order.orderNumber,
            status: r.order.status,
            totalKobo: kobo(r.order.totalKobo),
          }
        : null,
      requirements: documentRequirements(r.type),
      documents: r.documents.map(documentDto),
      timeline: r.events.map((e) => ({
        kind: e.kind,
        status: e.toStatus,
        note: e.note,
        at: e.createdAt,
      })),
      canEdit: CUSTOMER_EDITABLE.includes(r.status),
      canCancel: CUSTOMER_CANCELLABLE.includes(r.status),
    };
  }

  summary(r: ServiceRequest) {
    const info = SERVICE_REQUEST_TYPE_INFO[r.type];
    return {
      id: r.id,
      requestNumber: r.requestNumber,
      type: r.type,
      title: info.title,
      status: r.status,
      channel: r.channel,
      officialReference: r.status === 'COMPLETED' ? r.officialReference : null,
      closureReason: r.closureReason,
      submittedAt: r.submittedAt,
      completedAt: r.completedAt,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  async listForCustomer(userId: string, page: number, pageSize: number) {
    const [rows, total] = await Promise.all([
      this.prisma.serviceRequest.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      this.prisma.serviceRequest.count({ where: { userId } }),
    ]);
    return { rows: rows.map((r) => this.summary(r)), total };
  }

  /**
   * Checks the form and documents and returns an order to pay. Calling it again returns the same
   * unpaid order; an expired one is replaced.
   */
  async submit(userId: string, id: string, disclaimerVersion: string) {
    if (disclaimerVersion !== DISCLAIMER_VERSION)
      throw AppError.conflict(
        'DISCLAIMER_OUTDATED',
        'The notice has changed. Please reload the page and read it again.',
      );
    const r = await this.loadOwned(userId, id);
    if (r.status !== 'DRAFT')
      throw AppError.conflict('REQUEST_ALREADY_SUBMITTED', 'This request was already submitted.');
    const type = r.type;
    this.validate(type, {
      details: r.formData as Record<string, unknown>,
      sensitive: this.decryptSensitive(r),
    });
    await this.assertDocumentsReady(r);
    const quote = await this.pricing.quote(r.productId!, { audience: 'CUSTOMER' });
    const expiryMinutes = await this.settings.get('orders.payment_expiry_minutes');

    const orderId = await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', id);
      const locked = await tx.serviceRequest.findUniqueOrThrow({
        where: { id },
        include: { order: true },
      });
      if (locked.status !== 'DRAFT')
        throw AppError.conflict('REQUEST_ALREADY_SUBMITTED', 'This request was already submitted.');
      const existing = locked.order;
      if (
        existing &&
        existing.status === 'PENDING_PAYMENT' &&
        (!existing.expiresAt || existing.expiresAt > new Date())
      )
        return existing.id;
      if (existing && existing.status === 'PENDING_PAYMENT')
        await this.cancelUnpaidOrder(tx, existing.id);
      const info = SERVICE_REQUEST_TYPE_INFO[type];
      const order = await tx.order.create({
        data: {
          orderNumber: newOrderNumber(),
          userId,
          serviceId: locked.serviceId,
          channel: locked.channel,
          subtotalKobo: quote.unitPriceKobo,
          feeKobo: quote.feeKobo,
          totalKobo: quote.totalKobo,
          idempotencyKey: `sr:${id}:${randomUUID()}`,
          // No personal data: the order list shows what was bought and the request number.
          beneficiary: { requestNumber: locked.requestNumber, service: info.title },
          expiresAt: new Date(Date.now() + expiryMinutes * 60_000),
          items: {
            create: {
              productId: quote.productId,
              pricingId: quote.pricing.id,
              unitPriceKobo: quote.unitPriceKobo,
              unitCostKobo: null,
              faceValueKobo: quote.faceValueKobo,
              pricingSnapshot: quote.snapshot,
              attributes: { serviceRequestId: id },
            },
          },
        },
      });
      await tx.orderStatusHistory.create({
        data: { orderId: order.id, toStatus: 'PENDING_PAYMENT', actorId: userId },
      });
      await tx.serviceRequest.update({
        where: { id },
        data: {
          orderId: order.id,
          disclaimerVersion,
          disclaimerAcceptedAt: new Date(),
        },
      });
      return order.id;
    });
    await this.audit.record({
      action: 'service_request.disclaimer_accepted',
      actorId: userId,
      entityType: 'service_request',
      entityId: id,
      metadata: { version: disclaimerVersion },
    });
    return this.customerView(userId, id).then((v) => ({ ...v, payOrderId: orderId }));
  }

  /** Every required document category has enough clean files. */
  private async assertDocumentsReady(r: ServiceRequest): Promise<void> {
    const docs = await this.prisma.document.findMany({
      where: { serviceRequestId: r.id, deletedAt: null, uploadedAt: { not: null } },
    });
    const missing: FieldError[] = [];
    let scanning = false;
    for (const req of documentRequirements(r.type)) {
      if (req.min === 0) continue;
      const ofCategory = docs.filter((d) => d.category === req.category);
      const clean = ofCategory.filter((d) => d.scanStatus === 'CLEAN').length;
      if (clean >= req.min) continue;
      if (ofCategory.some((d) => d.scanStatus === 'PENDING')) scanning = true;
      else missing.push({ path: `documents.${req.category}`, message: `${req.label} is required` });
    }
    if (missing.length)
      throw new AppError(
        'DOCUMENTS_MISSING',
        'Some required documents are missing.',
        HttpStatus.UNPROCESSABLE_ENTITY,
        missing,
      );
    if (scanning)
      throw AppError.conflict(
        'DOCUMENTS_PENDING_SCAN',
        'We are still checking your documents. Try again in a moment.',
      );
  }

  private async cancelUnpaidOrder(tx: PrismaTx, orderId: string): Promise<void> {
    await lockRow(tx, 'orders', orderId);
    await this.orderState.tryTransition(tx, orderId, ['PENDING_PAYMENT'], 'CANCELLED', {
      reason: 'Service request changed or cancelled',
    });
  }

  /** Customer answers a request for information (optionally correcting the form). */
  async respond(userId: string, id: string, input: { message: string } & Partial<FormInput>) {
    const r = await this.loadOwned(userId, id);
    if (r.status !== 'AWAITING_CUSTOMER_INFO')
      throw AppError.conflict('NOT_AWAITING_INFO', 'We are not waiting for information from you.');
    if (input.details || input.sensitive) await this.update(userId, id, input);
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', id);
      // Back to whoever asked: the status the request was in before it started waiting.
      const asked = await tx.serviceRequestEvent.findFirst({
        where: { serviceRequestId: id, kind: 'STATUS', toStatus: 'AWAITING_CUSTOMER_INFO' },
        orderBy: { createdAt: 'desc' },
      });
      const back = asked?.fromStatus ?? 'UNDER_REVIEW';
      const assignment = await tx.partnerAssignment.findFirst({
        where: { serviceRequestId: id, status: 'ACCEPTED' },
      });
      const to: ServiceRequestStatus =
        back === 'IN_PROGRESS' || back === 'SUBMITTED_TO_AUTHORITY'
          ? assignment
            ? back
            : 'UNDER_REVIEW'
          : 'UNDER_REVIEW';
      await tx.serviceRequestEvent.create({
        data: {
          serviceRequestId: id,
          kind: 'CUSTOMER_MESSAGE',
          toStatus: 'AWAITING_CUSTOMER_INFO',
          note: input.message,
          actorId: userId,
        },
      });
      await this.state.transition(tx, id, to, 'system', {
        actorId: userId,
        note: 'Customer replied',
      });
      await this.notifyWorkers(tx, r, 'The customer replied to your request for information.');
    });
    return this.customerView(userId, id);
  }

  async cancelByCustomer(userId: string, id: string, reason: string) {
    const r = await this.loadOwned(userId, id);
    if (!CUSTOMER_CANCELLABLE.includes(r.status))
      throw AppError.conflict(
        'REQUEST_NOT_CANCELLABLE',
        'A partner is already working on this request. Contact support to cancel it.',
      );
    await this.close(r.id, 'CANCELLED', { kind: 'customer', userId }, reason, null);
    return this.customerView(userId, id);
  }

  // ── Payment ──

  /** Order paid (gateway or wallet): the request is submitted for review. */
  async onPaid(orderId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      // Lock order: request, then order (same as cancellation and completion).
      const request = await tx.serviceRequest.findUnique({ where: { orderId } });
      if (!request) return;
      await lockRow(tx, 'service_requests', request.id);
      await lockRow(tx, 'orders', orderId);
      const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
      if (order.status !== 'PAID') return; // Already handled.
      const current = await tx.serviceRequest.findUniqueOrThrow({ where: { id: request.id } });
      if (current.status !== 'DRAFT') {
        // Cancelled (or replaced) while the customer was paying: give the money back.
        await this.refunds.create(tx, {
          orderId,
          amountKobo: order.totalKobo,
          source: 'ORDER_ESCROW',
          reason: `Automatic refund: request ${current.requestNumber} is ${current.status.toLowerCase()}`,
          requestedById: null,
        });
        return;
      }
      await this.orderState.transition(tx, orderId, ['PAID'], 'PROCESSING', {
        reason: `Service request ${current.requestNumber} submitted`,
      });
      await this.state.transition(tx, current.id, 'SUBMITTED', 'system', {
        note: 'Payment received. Your request is in the queue for review.',
        data: { submittedAt: new Date() },
      });
      await this.notifyCustomer(tx, current, 'SUBMITTED');
      await this.notifications.notifyStaff(
        'service_requests:manage',
        'service_request.staff_attention',
        {
          serviceRequestId: current.id,
          reason: 'New paid request ready for review',
          audience: 'staff',
        },
        `sr.new:${current.id}`,
      );
    });
  }

  /** Paid orders whose `service_request.paid` job was lost are re-enqueued. */
  async recoverPaid(olderThanMs = 5 * 60_000): Promise<number> {
    const stuck = await this.prisma.order.findMany({
      where: {
        status: 'PAID',
        paidAt: { lt: new Date(Date.now() - olderThanMs) },
        service: { kind: 'ASSISTED' },
      },
      select: { id: true },
      take: 100,
    });
    for (const o of stuck) {
      await this.prisma.$transaction((tx) =>
        this.outbox.add(tx, {
          topic: 'service_request.paid',
          dedupeKey: `service_request.paid:${o.id}:recover:${Date.now()}`,
          payload: { orderId: o.id },
        }),
      );
    }
    return stuck.length;
  }

  // ── Staff ──

  async listForStaff(q: {
    page: number;
    pageSize: number;
    status?: ServiceRequestStatus | undefined;
    type?: ServiceRequestType | undefined;
    assignedToMe?: boolean | undefined;
    search?: string | undefined;
    staffUserId: string;
  }) {
    const where: Prisma.ServiceRequestWhereInput = {
      ...(q.status ? { status: q.status } : { status: { not: 'DRAFT' } }),
      ...(q.type ? { type: q.type } : {}),
      ...(q.assignedToMe ? { assignedManagerId: q.staffUserId } : {}),
      ...(q.search ? { requestNumber: { contains: q.search.toUpperCase() } } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.serviceRequest.findMany({
        where,
        orderBy: { updatedAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.serviceRequest.count({ where }),
    ]);
    return {
      rows: rows.map((r) => ({ ...this.summary(r), assignedManagerId: r.assignedManagerId })),
      total,
    };
  }

  async load(id: string): Promise<ServiceRequest> {
    const r = await this.prisma.serviceRequest.findUnique({ where: { id } });
    if (!r) throw AppError.notFound('REQUEST_NOT_FOUND', 'Request not found');
    return r;
  }

  /** Full view for staff and partners. Sensitive fields stay masked here. */
  async workView(id: string, actor: Actor) {
    const r = await this.prisma.serviceRequest.findUnique({
      where: { id },
      include: {
        events: { orderBy: { createdAt: 'asc' } },
        assignments: { include: { partner: true }, orderBy: { createdAt: 'asc' } },
        documents: {
          where:
            actor.kind === 'partner'
              ? { deletedAt: null }
              : { OR: [{ deletedAt: null }, { scanStatus: { in: ['INFECTED', 'FAILED'] } }] },
          orderBy: { createdAt: 'asc' },
        },
        order: true,
        user: { include: { customerProfile: true } },
      },
    });
    if (!r) throw AppError.notFound('REQUEST_NOT_FOUND', 'Request not found');
    return {
      ...this.summary(r),
      officialReference: r.officialReference,
      assignedManagerId: r.assignedManagerId,
      disclaimerVersion: r.disclaimerVersion,
      customer: {
        name: [r.user.customerProfile?.firstName, r.user.customerProfile?.lastName]
          .filter(Boolean)
          .join(' '),
        // Partners contact customers through us, not directly.
        ...(actor.kind === 'staff' ? { phone: r.user.phone, email: r.user.email } : {}),
      },
      details: r.formData,
      sensitive: maskSensitive(this.decryptSensitive(r)),
      order: r.order
        ? {
            id: r.order.id,
            orderNumber: r.order.orderNumber,
            status: r.order.status,
            totalKobo: kobo(r.order.totalKobo),
          }
        : null,
      assignments: r.assignments
        .filter((a) => actor.kind !== 'partner' || a.partnerId === actor.partnerId)
        .map((a) => ({
          id: a.id,
          status: a.status,
          partner: { id: a.partner.id, name: a.partner.name, type: a.partner.type },
          feeKobo: a.feeKobo === null ? null : kobo(a.feeKobo),
          notes: a.notes,
          createdAt: a.createdAt,
          respondedAt: a.respondedAt,
        })),
      documents: r.documents.map(documentDto),
      timeline: r.events
        .filter((e) => actor.kind === 'staff' || e.visibleToCustomer || e.actorId === actor.userId)
        .map((e) => ({
          kind: e.kind,
          from: e.fromStatus,
          status: e.toStatus,
          note: e.note,
          visibleToCustomer: e.visibleToCustomer,
          actorId: e.actorId,
          at: e.createdAt,
        })),
    };
  }

  /** Decrypted NIN and similar fields. Audited every time; callers enforce who may ask. */
  async revealSensitive(actor: Actor, request: ServiceRequest, reason: string) {
    await this.audit.record({
      action: 'service_request.sensitive_access',
      actorId: actor.userId,
      actorType: actorType(actor),
      entityType: 'service_request',
      entityId: request.id,
      metadata: {
        via: actor.kind,
        reason,
        ...(actor.kind === 'partner' ? { partnerId: actor.partnerId } : {}),
      },
    });
    return { sensitive: this.decryptSensitive(request) };
  }

  async claim(staffId: string, id: string) {
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', id);
      const r = await tx.serviceRequest.findUnique({ where: { id } });
      if (!r) throw AppError.notFound('REQUEST_NOT_FOUND', 'Request not found');
      await tx.serviceRequest.update({ where: { id }, data: { assignedManagerId: staffId } });
      if (r.status === 'SUBMITTED') {
        await this.state.transition(tx, id, 'UNDER_REVIEW', 'staff', {
          actorId: staffId,
          note: 'Our team is reviewing your request.',
        });
        await this.notifyCustomer(tx, r, 'UNDER_REVIEW');
      }
    });
  }

  /** Staff or partner adds a note; customer-visible notes are also notified. */
  async addNote(actor: Actor, id: string, note: string, visibleToCustomer: boolean) {
    const r = await this.load(id);
    await this.prisma.$transaction(async (tx) => {
      await tx.serviceRequestEvent.create({
        data: {
          serviceRequestId: id,
          kind: 'NOTE',
          toStatus: r.status,
          note,
          visibleToCustomer,
          actorId: actor.userId,
        },
      });
      if (visibleToCustomer) await this.notifyCustomer(tx, r, r.status, 'note');
    });
  }

  async setReference(actor: Actor, id: string, reference: string) {
    const r = await this.load(id);
    if (TERMINAL_STATUSES.includes(r.status))
      throw AppError.conflict('REQUEST_CLOSED', 'This request is closed.');
    await this.prisma.$transaction(async (tx) => {
      await tx.serviceRequest.update({ where: { id }, data: { officialReference: reference } });
      await this.audit.record(
        {
          action: 'service_request.reference_set',
          actorId: actor.userId,
          actorType: actorType(actor),
          entityType: 'service_request',
          entityId: id,
          before: { officialReference: r.officialReference },
          after: { officialReference: reference },
        },
        tx,
      );
    });
  }

  /**
   * Status change by staff or a partner. Completion runs the per-type guards and settles the
   * order; rejection refunds (all, or `refundKobo`).
   */
  async move(
    actor: Exclude<Actor, { kind: 'customer' }>,
    id: string,
    to: ServiceRequestStatus,
    opts: { note?: string | undefined; refundKobo?: bigint | undefined },
  ) {
    const r = await this.load(id);
    if (actor.kind === 'partner') await this.assertPartnerActive(actor, r);
    if (to === 'REJECTED' || to === 'CANCELLED') {
      if (!opts.note)
        throw AppError.validation([{ path: 'note', message: 'Give the customer a reason' }]);
      await this.close(id, to, actor, opts.note, opts.refundKobo ?? null);
      return;
    }
    if (to === 'AWAITING_CUSTOMER_INFO' && !opts.note)
      throw AppError.validation([{ path: 'note', message: 'Say what you need from the customer' }]);
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', id);
      const locked = await tx.serviceRequest.findUniqueOrThrow({ where: { id } });
      if (to === 'COMPLETED') {
        // An illegal move is a conflict, before any completion requirement is checked.
        if (!canTransition(locked.status, 'COMPLETED', actor.kind))
          throw AppError.conflict(
            'REQUEST_STATE_CONFLICT',
            `This request cannot be completed while it is ${humanStatus(locked.status)}.`,
          );
        await this.assertCompletable(tx, locked, actor);
        await this.state.transition(tx, id, 'COMPLETED', actor.kind, {
          actorId: actor.userId,
          note: opts.note ?? 'Your request is complete.',
          data: { completedAt: new Date() },
        });
        await this.settle(tx, locked);
        await tx.partnerAssignment.updateMany({
          where: { serviceRequestId: id, status: 'ACCEPTED' },
          data: { status: 'COMPLETED' },
        });
      } else {
        await this.state.transition(tx, id, to, actor.kind, {
          actorId: actor.userId,
          note: opts.note ?? null,
        });
      }
      await this.notifyCustomer(tx, locked, to);
    });
  }

  /** Completion rules (the database re-checks the CAC ones). */
  private async assertCompletable(
    tx: PrismaTx,
    r: ServiceRequest,
    actor: Exclude<Actor, { kind: 'customer' }>,
  ): Promise<void> {
    const type = r.type;
    const info = SERVICE_REQUEST_TYPE_INFO[type];
    const problems: FieldError[] = [];
    const assignment = await tx.partnerAssignment.findFirst({
      where: { serviceRequestId: r.id, status: 'ACCEPTED' },
      include: { partner: true },
    });
    if (!assignment || assignment.partner.type !== info.partnerType)
      problems.push({
        path: 'assignment',
        message: 'The work must be done by an accredited partner who accepted the assignment',
      });
    const outputs = await tx.document.findMany({
      where: {
        serviceRequestId: r.id,
        deletedAt: null,
        scanStatus: 'CLEAN',
        visibility: 'CUSTOMER',
        category: { in: ['CERTIFICATE', 'AFFIDAVIT_FINAL', 'RECEIPT'] },
      },
    });
    if (type === 'CAC_BUSINESS_NAME' || type === 'CAC_LIMITED_COMPANY') {
      if (!r.officialReference?.trim())
        problems.push({
          path: 'officialReference',
          message: 'Enter the BN or RC number issued by CAC',
        });
      if (!outputs.some((d) => d.category === 'CERTIFICATE'))
        problems.push({ path: 'documents', message: 'Upload the CAC certificate' });
    }
    if (type === 'NIN_ENROLMENT' || type === 'NIN_MODIFICATION') {
      if (!r.officialReference?.trim())
        problems.push({
          path: 'officialReference',
          message: 'Enter the NIMC tracking or transaction ID',
        });
    }
    if (type === 'AFFIDAVIT') {
      const partnerUserId = assignment?.partner.userId;
      // The sworn affidavit must come from the legal practitioner who handled it.
      if (
        !outputs.some(
          (d) =>
            d.category === 'AFFIDAVIT_FINAL' &&
            (d.uploadedById === partnerUserId || actor.kind === 'staff'),
        )
      )
        problems.push({ path: 'documents', message: 'Upload the sworn affidavit' });
    }
    if (problems.length)
      throw new AppError(
        'COMPLETION_REQUIREMENTS_NOT_MET',
        'This request cannot be completed yet.',
        HttpStatus.UNPROCESSABLE_ENTITY,
        problems,
      );
  }

  /** Escrow → partner fee payable + margin + fees. Caller holds the request lock. */
  private async settle(tx: PrismaTx, r: ServiceRequest): Promise<void> {
    if (!r.orderId) return;
    await lockRow(tx, 'orders', r.orderId);
    const order = await tx.order.findUniqueOrThrow({ where: { id: r.orderId } });
    const assignment = await tx.partnerAssignment.findFirst({
      where: { serviceRequestId: r.id, status: 'ACCEPTED' },
    });
    const partnerFee = assignment?.feeKobo ?? 0n;
    const margin = order.subtotalKobo - partnerFee;
    await this.ledger.post(tx, {
      kind: 'order.settled',
      idempotencyKey: `order:${order.id}:settle`,
      description: `Completed ${r.requestNumber} (${order.orderNumber})`,
      orderId: order.id,
      entries: [
        { accountCode: ACCOUNTS.ORDER_ESCROW, direction: 'DEBIT', amountKobo: order.totalKobo },
        { accountCode: ACCOUNTS.PARTNER_PAYABLE, direction: 'CREDIT', amountKobo: partnerFee },
        {
          accountCode: ACCOUNTS.SERVICE_MARGIN,
          direction: margin >= 0n ? 'CREDIT' : 'DEBIT',
          amountKobo: margin >= 0n ? margin : -margin,
        },
        { accountCode: ACCOUNTS.SERVICE_FEES, direction: 'CREDIT', amountKobo: order.feeKobo },
      ],
    });
    await this.orderState.transition(tx, order.id, ['PROCESSING'], 'SUCCESS', {
      reason: `Service request ${r.requestNumber} completed`,
      data: { completedAt: new Date(), providerReference: r.officialReference },
    });
    await this.outbox.add(tx, {
      topic: 'commission.accrue',
      dedupeKey: `commission.accrue:${order.id}`,
      payload: { orderId: order.id },
    });
  }

  /**
   * Rejection or cancellation. Unpaid: the pending order is cancelled. Paid: the order fails and
   * `refundKobo` (default: everything) is refunded; any part kept is recognised as revenue.
   */
  private async close(
    id: string,
    to: 'REJECTED' | 'CANCELLED',
    actor: Actor,
    reason: string,
    refundKobo: bigint | null,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', id);
      const r = await tx.serviceRequest.findUniqueOrThrow({ where: { id } });
      await this.state.transition(tx, id, to, actor.kind, {
        actorId: actor.userId,
        note: reason,
        data: { closureReason: reason.slice(0, 1000) },
      });
      await tx.partnerAssignment.updateMany({
        where: { serviceRequestId: id, status: { in: ['OFFERED', 'ACCEPTED'] } },
        data: { status: 'REVOKED' },
      });
      if (r.orderId) {
        await lockRow(tx, 'orders', r.orderId);
        const order = await tx.order.findUniqueOrThrow({ where: { id: r.orderId } });
        if (order.status === 'PENDING_PAYMENT') {
          await this.cancelUnpaidOrder(tx, order.id);
        } else if (order.status === 'PROCESSING') {
          const refund = refundKobo ?? order.totalKobo;
          if (refund < 0n || refund > order.totalKobo)
            throw AppError.validation([
              { path: 'refundKobo', message: 'Refund must be between 0 and the amount paid' },
            ]);
          await this.orderState.transition(tx, order.id, ['PROCESSING'], 'FAILED', {
            reason: `Service request ${to.toLowerCase()}: ${reason}`.slice(0, 500),
            data: { failureReason: reason.slice(0, 500) },
          });
          const kept = order.totalKobo - refund;
          if (kept > 0n)
            await this.ledger.post(tx, {
              kind: 'order.retained',
              idempotencyKey: `order:${order.id}:retained`,
              description: `Fees kept on ${r.requestNumber} (${to.toLowerCase()})`,
              orderId: order.id,
              entries: [
                { accountCode: ACCOUNTS.ORDER_ESCROW, direction: 'DEBIT', amountKobo: kept },
                { accountCode: ACCOUNTS.SERVICE_MARGIN, direction: 'CREDIT', amountKobo: kept },
              ],
            });
          if (refund > 0n)
            await this.refunds.create(tx, {
              orderId: order.id,
              amountKobo: refund,
              source: 'ORDER_ESCROW',
              reason: `Service request ${r.requestNumber} ${to.toLowerCase()}`,
              requestedById: null,
            });
          await this.audit.record(
            {
              action: `service_request.${to.toLowerCase()}`,
              actorId: actor.userId,
              actorType: actorType(actor),
              entityType: 'service_request',
              entityId: id,
              metadata: { refundKobo: refund.toString(), keptKobo: kept.toString() },
            },
            tx,
          );
        }
      }
      if (r.status !== 'DRAFT') await this.notifyCustomer(tx, r, to);
    });
  }

  // ── Assignments ──

  async assign(
    staffId: string,
    id: string,
    input: { partnerId: string; feeKobo?: bigint | undefined; notes?: string | undefined },
  ) {
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', id);
      const r = await tx.serviceRequest.findUnique({ where: { id } });
      if (!r) throw AppError.notFound('REQUEST_NOT_FOUND', 'Request not found');
      if (r.status !== 'UNDER_REVIEW')
        throw AppError.conflict(
          'REQUEST_NOT_UNDER_REVIEW',
          'Review the request before assigning it.',
        );
      const info = SERVICE_REQUEST_TYPE_INFO[r.type];
      const partner = await this.partners.assertAssignable(tx, input.partnerId, info.partnerType);
      // The partial unique index also guarantees a single live assignment.
      await tx.partnerAssignment.create({
        data: {
          serviceRequestId: id,
          partnerId: partner.id,
          feeKobo: input.feeKobo ?? null,
          notes: input.notes ?? null,
          assignedById: staffId,
        },
      });
      await this.state.transition(tx, id, 'ASSIGNED', 'system', {
        actorId: staffId,
        note: 'An accredited partner has been assigned to your request.',
      });
      await this.notifyCustomer(tx, r, 'ASSIGNED');
      await this.notifications.notifyUser(tx, {
        userId: partner.userId!,
        template: 'partner.assignment_offered',
        payload: { serviceRequestId: id },
        dedupeKey: `partner.offer:${id}:${partner.id}:${Date.now()}`,
      });
    });
  }

  async revokeAssignment(staffId: string, id: string, reason: string) {
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', id);
      const live = await tx.partnerAssignment.findFirst({
        where: { serviceRequestId: id, status: { in: ['OFFERED', 'ACCEPTED'] } },
      });
      if (!live) throw AppError.conflict('NO_ACTIVE_ASSIGNMENT', 'Nothing to revoke.');
      await tx.partnerAssignment.update({
        where: { id: live.id },
        data: { status: 'REVOKED', notes: reason },
      });
      await this.state.transition(tx, id, 'UNDER_REVIEW', 'system', {
        actorId: staffId,
        note: `Assignment revoked: ${reason}`,
        visibleToCustomer: false,
      });
    });
  }

  private async assertPartnerActive(
    actor: { partnerId: string },
    r: ServiceRequest,
  ): Promise<void> {
    const a = await this.prisma.partnerAssignment.findFirst({
      where: { serviceRequestId: r.id, partnerId: actor.partnerId, status: 'ACCEPTED' },
    });
    if (!a) throw AppError.notFound('REQUEST_NOT_FOUND', 'Request not found');
  }

  async listAssignments(partnerId: string, status?: 'OFFERED' | 'ACCEPTED' | 'COMPLETED') {
    const rows = await this.prisma.partnerAssignment.findMany({
      where: {
        partnerId,
        ...(status ? { status } : { status: { in: ['OFFERED', 'ACCEPTED', 'COMPLETED'] } }),
      },
      include: { serviceRequest: true },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });
    return rows.map((a) => ({
      id: a.id,
      status: a.status,
      feeKobo: a.feeKobo === null ? null : kobo(a.feeKobo),
      notes: a.notes,
      createdAt: a.createdAt,
      request: this.summary(a.serviceRequest),
    }));
  }

  async respondToOffer(
    partner: { userId: string; partnerId: string },
    assignmentId: string,
    accept: boolean,
    reason?: string,
  ) {
    const a = await this.prisma.partnerAssignment.findFirst({
      where: { id: assignmentId, partnerId: partner.partnerId },
    });
    if (!a) throw AppError.notFound('ASSIGNMENT_NOT_FOUND', 'Assignment not found');
    await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'service_requests', a.serviceRequestId);
      const updated = await tx.partnerAssignment.updateMany({
        where: { id: a.id, status: 'OFFERED' },
        data: {
          status: accept ? 'ACCEPTED' : 'DECLINED',
          respondedAt: new Date(),
          ...(reason ? { notes: reason } : {}),
        },
      });
      if (updated.count !== 1)
        throw AppError.conflict('ASSIGNMENT_NOT_OFFERED', 'This assignment is no longer open.');
      const r = await tx.serviceRequest.findUniqueOrThrow({ where: { id: a.serviceRequestId } });
      if (accept) {
        await this.state.transition(tx, r.id, 'IN_PROGRESS', 'system', {
          actorId: partner.userId,
          note: 'The partner has started work on your request.',
        });
        await this.notifyCustomer(tx, r, 'IN_PROGRESS');
      } else {
        await this.state.transition(tx, r.id, 'UNDER_REVIEW', 'system', {
          actorId: partner.userId,
          note: `Partner declined${reason ? `: ${reason}` : ''}`,
          visibleToCustomer: false,
        });
        await this.notifications.notifyStaff(
          'service_requests:manage',
          'service_request.staff_attention',
          {
            serviceRequestId: r.id,
            reason: 'A partner declined the assignment',
            audience: 'staff',
          },
          `sr.declined:${a.id}`,
        );
      }
      await this.audit.record(
        {
          action: accept ? 'partner.assignment_accepted' : 'partner.assignment_declined',
          actorId: partner.userId,
          entityType: 'partner_assignment',
          entityId: a.id,
          metadata: { serviceRequestId: r.id, partnerId: partner.partnerId },
        },
        tx,
      );
    });
  }

  // ── Notifications ──

  private async notifyCustomer(
    tx: PrismaTx,
    r: ServiceRequest,
    status: ServiceRequestStatus,
    kind: 'status' | 'note' = 'status',
  ): Promise<void> {
    const n = await tx.serviceRequestEvent.count({ where: { serviceRequestId: r.id } });
    await this.notifications.notifyUser(tx, {
      userId: r.userId,
      template: 'service_request.updated',
      payload: { serviceRequestId: r.id, status, kind },
      dedupeKey: `sr:${r.id}:${n}:${kind}:${status}`,
      preferWhatsapp: r.channel === 'WHATSAPP',
    });
  }

  /** The partner (if one is working) or the managers hear about customer replies. */
  private async notifyWorkers(tx: PrismaTx, r: ServiceRequest, reason: string): Promise<void> {
    const a = await tx.partnerAssignment.findFirst({
      where: { serviceRequestId: r.id, status: 'ACCEPTED' },
      include: { partner: true },
    });
    const n = await tx.serviceRequestEvent.count({ where: { serviceRequestId: r.id } });
    if (a?.partner.userId) {
      await this.notifications.notifyUser(tx, {
        userId: a.partner.userId,
        template: 'service_request.staff_attention',
        payload: { serviceRequestId: r.id, reason, audience: 'partner' },
        dedupeKey: `sr.reply:${r.id}:${n}`,
      });
      return;
    }
    await this.notifications.notifyStaff(
      'service_requests:manage',
      'service_request.staff_attention',
      { serviceRequestId: r.id, reason, audience: 'staff' },
      `sr.reply:${r.id}:${n}`,
    );
  }
}
