import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { lockRow } from '../../common/db/locks.js';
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
import { RefundService } from './refund.service.js';

const listQuery = paginationSchema.extend({
  status: z
    .enum(['PENDING_APPROVAL', 'APPROVED', 'PROCESSING', 'COMPLETED', 'FAILED', 'REJECTED'])
    .optional(),
  orderId: z.uuid().optional(),
});
const requestSchema = z.strictObject({
  orderId: z.uuid(),
  destination: z.enum(['WALLET', 'ORIGINAL_METHOD']).optional(),
  reason: z.string().trim().min(10).max(500),
});
const noteSchema = z.strictObject({ note: z.string().trim().min(3).max(1000) });
const approveSchema = z.strictObject({ note: z.string().trim().max(1000).optional() });

@ApiTags('admin')
@Controller('admin/refunds')
export class AdminRefundsController {
  constructor(
    private readonly refunds: RefundService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @RequirePermissions(PERMISSIONS.REFUNDS_READ)
  @ApiZodQuery(listQuery)
  async list(@Query(new ZodPipe(listQuery)) q: z.output<typeof listQuery>) {
    const where = { status: q.status, orderId: q.orderId };
    const [rows, total] = await Promise.all([
      this.prisma.refund.findMany({
        where,
        include: { order: { select: { orderNumber: true } } },
        orderBy: { createdAt: 'desc' },
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.refund.count({ where }),
    ]);
    return paginated(
      rows.map(({ order, ...r }) => ({
        ...r,
        orderNumber: order.orderNumber,
        amountKobo: kobo(r.amountKobo),
      })),
      total,
      q.page,
      q.pageSize,
    );
  }

  @Post()
  @RequirePermissions(PERMISSIONS.REFUNDS_REQUEST)
  @ApiOperation({
    summary:
      'Request a full refund of a paid order that was not delivered (needs a second approver)',
  })
  @ApiZodBody(requestSchema)
  async request(
    @CurrentUser() actor: Principal,
    @Body(new ZodPipe(requestSchema)) body: z.output<typeof requestSchema>,
  ) {
    const refund = await this.prisma.$transaction(async (tx) => {
      await lockRow(tx, 'orders', body.orderId);
      const order = await tx.order.findUniqueOrThrow({ where: { id: body.orderId } });
      return this.refunds.create(tx, {
        orderId: order.id,
        amountKobo: order.totalKobo,
        source: 'ORDER_ESCROW',
        destination: body.destination,
        reason: body.reason,
        requestedById: actor.userId,
      });
    });
    return { ...refund, amountKobo: kobo(refund.amountKobo) };
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.REFUNDS_APPROVE)
  @RequireStepUp()
  @ApiZodBody(approveSchema)
  async approve(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(approveSchema)) body: z.output<typeof approveSchema>,
  ) {
    const r = await this.refunds.approve(id, actor, body.note);
    return { id: r.id, status: r.status };
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.REFUNDS_APPROVE)
  @ApiZodBody(noteSchema)
  async reject(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(noteSchema)) body: z.output<typeof noteSchema>,
  ) {
    const r = await this.refunds.reject(id, actor, body.note);
    return { id: r.id, status: r.status };
  }

  @Post(':id/retry')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.REFUNDS_APPROVE)
  @RequireStepUp()
  async retry(@CurrentUser() actor: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    const r = await this.refunds.retry(id, actor);
    return { id: r.id, status: r.status };
  }
}
