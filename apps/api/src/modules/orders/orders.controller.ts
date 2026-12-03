import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ORDER_STATUSES, PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  CurrentUser,
  RequirePermissions,
  RequireStepUp,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema, skipTake } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { AuditService } from '../audit/audit.service.js';
import { FulfilmentService } from './fulfilment.service.js';
import { OrdersService, toOrderDto } from './orders.service.js';
import { ReceiptService } from './receipt.service.js';

const amount = z
  .string()
  .regex(/^[1-9]\d{0,13}$/, 'positive integer kobo')
  .transform((v) => BigInt(v));
const quoteSchema = z.strictObject({ productId: z.uuid(), amountKobo: amount.optional() });
const createOrderSchema = z.strictObject({
  productId: z.uuid(),
  amountKobo: amount.optional(),
  attributes: z
    .record(z.string(), z.union([z.string().max(200), z.number(), z.boolean()]))
    .default({}),
  channel: z.enum(['WEB', 'WHATSAPP', 'AGENT_PORTAL']).default('WEB'),
});
const pinPaySchema = z.strictObject({ pin: z.string().regex(/^\d{4}$/) });
const listQuery = paginationSchema.extend({ status: z.enum(ORDER_STATUSES).optional() });
const adminListQuery = listQuery.extend({
  search: z.string().trim().min(3).max(32).optional(),
  userId: z.uuid().optional(),
});
const reverseDeliverySchema = z.strictObject({
  /** Staff confirm with the provider that the transaction was reversed before using this. */
  providerReversalConfirmed: z.literal(true),
  reason: z.string().trim().min(10).max(500),
});

const resolveSchema = z.strictObject({
  outcome: z.enum(['SUCCESS', 'FAILED']),
  reason: z.string().trim().min(10).max(500),
});

@ApiTags('orders')
@Controller('orders')
export class OrdersController {
  constructor(
    private readonly orders: OrdersService,
    private readonly receipts: ReceiptService,
  ) {}

  @Post('quote')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Price for the caller (customer or agent tier)' })
  @ApiZodBody(quoteSchema)
  async quote(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(quoteSchema)) body: z.output<typeof quoteSchema>,
  ) {
    const q = await this.orders.quote(user, body.productId, body.amountKobo);
    return {
      productId: q.productId,
      faceValueKobo: kobo(q.faceValueKobo),
      unitPriceKobo: kobo(q.unitPriceKobo),
      feeKobo: kobo(q.feeKobo),
      totalKobo: kobo(q.totalKobo),
    };
  }

  @Post()
  @Idempotent()
  @ApiOperation({ summary: 'Create an order (price is computed server-side)' })
  @ApiZodBody(createOrderSchema)
  create(
    @CurrentUser() user: Principal,
    @Headers('idempotency-key') key: string,
    @Body(new ZodPipe(createOrderSchema)) body: z.output<typeof createOrderSchema>,
  ) {
    return this.orders.create(user, key, body);
  }

  @Get()
  @ApiZodQuery(listQuery)
  async list(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(listQuery)) q: z.output<typeof listQuery>,
  ) {
    const { rows, total } = await this.orders.list(user.userId, q.page, q.pageSize, q.status);
    return paginated(rows, total, q.page, q.pageSize);
  }

  @Get(':id')
  get(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.orders.get(user.userId, id);
  }

  @Get(':id/receipt.pdf')
  @ApiOperation({ summary: 'PDF receipt of a paid order (owner only)' })
  async receipt(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Res() res: Response,
  ) {
    const { filename, body } = await this.receipts.pdf(user.userId, id);
    res
      .status(200)
      .setHeader('Content-Type', 'application/pdf')
      .setHeader('Content-Disposition', `attachment; filename="${filename}"`)
      .setHeader('Cache-Control', 'private, no-store')
      .send(body);
  }

  @Get(':id/token')
  @ApiOperation({ summary: 'Electricity token / PIN of a delivered order (owner only)' })
  token(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.orders.token(user.userId, id);
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  cancel(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.orders.cancel(user, id);
  }

  @Post(':id/pay-with-wallet')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiOperation({ summary: 'Pay from wallet balance (requires transaction PIN)' })
  @ApiZodBody(pinPaySchema)
  payWithWallet(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(pinPaySchema)) body: z.output<typeof pinPaySchema>,
  ) {
    return this.orders.payWithWallet(user, id, body.pin);
  }
}

@ApiTags('admin')
@Controller('admin/orders')
export class AdminOrdersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly fulfilment: FulfilmentService,
    private readonly orders: OrdersService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  @ApiZodQuery(adminListQuery)
  async list(@Query(new ZodPipe(adminListQuery)) q: z.output<typeof adminListQuery>) {
    const where = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.userId ? { userId: q.userId } : {}),
      ...(q.search
        ? {
            OR: [
              { orderNumber: { contains: q.search.toUpperCase() } },
              { paymentReference: q.search },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        include: { items: true, service: true },
        orderBy: { createdAt: 'desc' },
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.order.count({ where }),
    ]);
    return paginated(
      rows.map((o) => ({ ...toOrderDto(o, o.items, o.service.name), userId: o.userId })),
      total,
      q.page,
      q.pageSize,
    );
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.ORDERS_READ)
  async get(@Param('id', new ParseUUIDPipe()) id: string) {
    const o = await this.prisma.order.findUnique({
      where: { id },
      include: {
        items: true,
        service: true,
        statusHistory: { orderBy: { createdAt: 'asc' } },
        payments: { orderBy: { createdAt: 'asc' } },
        providerTransactions: {
          include: { provider: { select: { code: true } } },
          orderBy: { attemptNo: 'asc' },
        },
        refunds: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!o) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    return {
      ...toOrderDto(o, o.items, o.service.name),
      userId: o.userId,
      items: o.items.map((i) => ({
        productId: i.productId,
        unitPriceKobo: kobo(i.unitPriceKobo),
        unitCostKobo: kobo(i.unitCostKobo),
        faceValueKobo: kobo(i.faceValueKobo),
        pricingSnapshot: i.pricingSnapshot,
        attributes: i.attributes,
      })),
      history: o.statusHistory.map((h) => ({
        from: h.fromStatus,
        to: h.toStatus,
        reason: h.reason,
        actorId: h.actorId,
        at: h.createdAt,
      })),
      payments: o.payments.map((p) => ({
        id: p.id,
        reference: p.reference,
        gateway: p.gateway,
        status: p.status,
        expectedKobo: kobo(p.expectedKobo),
        paidKobo: kobo(p.paidKobo),
        failureReason: p.failureReason,
        verifiedAt: p.verifiedAt,
        createdAt: p.createdAt,
      })),
      providerTransactions: o.providerTransactions.map((t) => ({
        id: t.id,
        provider: t.provider.code,
        attemptNo: t.attemptNo,
        requestId: t.requestId,
        providerReference: t.providerReference,
        status: t.status,
        requeryCount: t.requeryCount,
        latencyMs: t.latencyMs,
        createdAt: t.createdAt,
      })),
      refunds: o.refunds.map((r) => ({
        id: r.id,
        amountKobo: kobo(r.amountKobo),
        destination: r.destination,
        source: r.source,
        status: r.status,
        reason: r.reason,
        createdAt: r.createdAt,
      })),
    };
  }

  @Get(':id/token')
  @RequirePermissions(PERMISSIONS.ORDERS_MANAGE)
  @RequireStepUp()
  @ApiOperation({ summary: 'Reveal the token of a delivered order (support; audited)' })
  async token(@CurrentUser() actor: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    const out = await this.orders.token(null, id);
    await this.audit.record({
      action: 'order.token.reveal',
      actorId: actor.userId,
      actorType: 'STAFF',
      entityType: 'order',
      entityId: id,
    });
    return out;
  }

  @Post(':id/requery')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDERS_MANAGE)
  @ApiOperation({ summary: 'Requery the provider for an unresolved attempt now' })
  requery(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.fulfilment.requeryNow(id);
  }

  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDERS_MANAGE)
  @RequireStepUp()
  @ApiOperation({
    summary: 'Resolve an order in review after confirming the outcome with the provider',
  })
  @ApiZodBody(resolveSchema)
  async resolve(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(resolveSchema)) body: z.output<typeof resolveSchema>,
  ) {
    await this.fulfilment.resolve(id, body.outcome, body.reason, actor.userId);
    return this.get(id);
  }

  @Post(':id/reverse-delivery')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.ORDERS_MANAGE)
  @RequireStepUp()
  @ApiOperation({
    summary: 'A delivered order the provider reversed: refund in full and reverse commissions',
  })
  @ApiZodBody(reverseDeliverySchema)
  async reverseDelivery(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reverseDeliverySchema)) body: z.output<typeof reverseDeliverySchema>,
  ) {
    await this.fulfilment.reverseDelivered(id, body.reason, actor.userId);
    return this.get(id);
  }
}
