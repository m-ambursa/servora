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
  Req,
} from '@nestjs/common';
import { SkipThrottle } from '@nestjs/throttler';
import { ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import { PERMISSIONS } from '@servora/shared';
import type { Request } from 'express';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { CurrentUser, Public, RequirePermissions } from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema, skipTake } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { AuditService } from '../audit/audit.service.js';
import { PaymentsService } from './payments.service.js';

const gatewaySchema = z.enum(['PAYSTACK', 'MONNIFY']);
const payOrderSchema = z.strictObject({ gateway: gatewaySchema.optional() });
const fundSchema = z.strictObject({
  amountKobo: z
    .string()
    .regex(/^[1-9]\d{0,13}$/, 'positive integer kobo')
    .transform((v) => BigInt(v)),
  gateway: gatewaySchema.optional(),
});
const referenceParam = z.string().regex(/^[A-Z0-9]{8,64}$/);
const adminListQuery = paginationSchema.extend({
  status: z
    .enum(['INITIALIZED', 'PENDING', 'SUCCESS', 'FAILED', 'ABANDONED', 'REQUIRES_REVIEW'])
    .optional(),
  reference: z.string().max(64).optional(),
});

@ApiTags('payments')
@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('orders/:id/pay')
  @Idempotent()
  @ApiOperation({
    summary: 'Start a card/transfer payment for an order; returns the gateway checkout URL',
  })
  @ApiZodBody(payOrderSchema)
  pay(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(payOrderSchema)) body: z.output<typeof payOrderSchema>,
  ) {
    return this.payments.initializeForOrder(user, id, body.gateway);
  }

  @Post('wallet/fund')
  @Idempotent()
  @ApiOperation({ summary: 'Start a wallet top-up via the payment gateway' })
  @ApiZodBody(fundSchema)
  fund(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(fundSchema)) body: z.output<typeof fundSchema>,
  ) {
    return this.payments.initializeWalletFunding(user, body.amountKobo, body.gateway);
  }

  @Get('payments/:reference/verify')
  @ApiOperation({
    summary: 'Confirm a payment with the gateway (call after the checkout redirect)',
  })
  verify(
    @CurrentUser() user: Principal,
    @Param('reference', new ZodPipe(referenceParam)) reference: string,
  ) {
    return this.payments.verifyForUser(user, reference);
  }
}

/**
 * Gateways deliver from a few addresses, in bursts. Every request is signature-checked before
 * anything is stored, so the per-IP app throttle is skipped here (Nginx keeps a generous limit).
 */
@SkipThrottle()
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly payments: PaymentsService) {}

  @Post('paystack')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  paystack(@Req() req: Request & { rawBody?: Buffer }, @Body() body: unknown) {
    return this.payments.handleWebhook('PAYSTACK', req.rawBody, req.headers, body);
  }

  @Post('monnify')
  @Public()
  @HttpCode(HttpStatus.OK)
  @ApiExcludeEndpoint()
  monnify(@Req() req: Request & { rawBody?: Buffer }, @Body() body: unknown) {
    return this.payments.handleWebhook('MONNIFY', req.rawBody, req.headers, body);
  }
}

@ApiTags('admin')
@Controller('admin/payments')
export class AdminPaymentsController {
  constructor(
    private readonly payments: PaymentsService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermissions(PERMISSIONS.PAYMENTS_READ)
  @ApiZodQuery(adminListQuery)
  async list(@Query(new ZodPipe(adminListQuery)) q: z.output<typeof adminListQuery>) {
    const where = { status: q.status, ...(q.reference ? { reference: q.reference } : {}) };
    const [rows, total] = await Promise.all([
      this.prisma.paymentRecord.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.paymentRecord.count({ where }),
    ]);
    return paginated(
      rows.map((p) => ({
        id: p.id,
        reference: p.reference,
        purpose: p.purpose,
        gateway: p.gateway,
        status: p.status,
        orderId: p.orderId,
        walletId: p.walletId,
        expectedKobo: kobo(p.expectedKobo),
        paidKobo: kobo(p.paidKobo),
        feeKobo: kobo(p.feeKobo),
        failureReason: p.failureReason,
        verifiedAt: p.verifiedAt,
        createdAt: p.createdAt,
      })),
      total,
      q.page,
      q.pageSize,
    );
  }

  @Post(':reference/verify')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.PAYMENTS_MANAGE)
  @ApiOperation({ summary: 'Re-verify a payment with the gateway now' })
  async verify(@Param('reference', new ZodPipe(referenceParam)) reference: string) {
    try {
      await this.payments.verify(reference);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(
        'PAYMENT_VERIFICATION_UNAVAILABLE',
        'The gateway could not be reached.',
        HttpStatus.BAD_GATEWAY,
      );
    }
    await this.audit.record({
      action: 'payment.reverify',
      entityType: 'payment_record',
      entityId: reference,
    });
    return this.payments.status(reference);
  }
}
