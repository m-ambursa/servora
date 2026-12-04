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
import { WalletService } from './wallet.service.js';

const pinSchema = z.strictObject({
  pin: z.string().regex(/^\d{4}$/, 'PIN must be 4 digits'),
  password: z.string().min(1).max(128),
});
const koboAmount = z
  .string()
  .regex(/^[1-9]\d{0,13}$/, 'positive integer kobo')
  .transform((v) => BigInt(v));
const adjustmentSchema = z.strictObject({
  direction: z.enum(['CREDIT', 'DEBIT']),
  amountKobo: koboAmount,
  reason: z.string().trim().min(10).max(500),
});
const adminWalletQuery = paginationSchema.extend({
  userId: z.uuid().optional(),
  organizationId: z.uuid().optional(),
  type: z.enum(['CUSTOMER', 'AGENT', 'ORGANIZATION']).optional(),
});

@ApiTags('wallet')
@Controller('wallet')
export class WalletController {
  constructor(private readonly wallets: WalletService) {}

  @Get()
  @ApiOperation({ summary: 'Wallet balance and status' })
  summary(@CurrentUser() user: Principal) {
    return this.wallets.summary(user.userId);
  }

  @Get('transactions')
  @ApiZodQuery(paginationSchema)
  async history(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(paginationSchema)) q: z.output<typeof paginationSchema>,
  ) {
    const { rows, total } = await this.wallets.history(user.userId, q.page, q.pageSize);
    return paginated(rows, total, q.page, q.pageSize);
  }

  @Post('pin')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Set or change the 4-digit transaction PIN (requires password)' })
  @ApiZodBody(pinSchema)
  async setPin(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(pinSchema)) body: z.output<typeof pinSchema>,
  ) {
    await this.wallets.setPin(user.userId, body.pin, body.password);
  }
}

@ApiTags('admin')
@Controller('admin/wallets')
export class AdminWalletController {
  constructor(
    private readonly wallets: WalletService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @RequirePermissions(PERMISSIONS.WALLETS_READ)
  @ApiZodQuery(adminWalletQuery)
  async list(@Query(new ZodPipe(adminWalletQuery)) q: z.output<typeof adminWalletQuery>) {
    const where = {
      ...(q.userId ? { userId: q.userId } : {}),
      ...(q.organizationId ? { organizationId: q.organizationId } : {}),
      ...(q.type ? { type: q.type } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.wallet.findMany({
        where,
        include: { ledgerAccount: { select: { balanceKobo: true } } },
        orderBy: { createdAt: 'desc' },
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.wallet.count({ where }),
    ]);
    return paginated(
      rows.map((w) => ({
        id: w.id,
        userId: w.userId,
        organizationId: w.organizationId,
        ledgerAccountId: w.ledgerAccountId,
        type: w.type,
        status: w.status,
        balanceKobo: kobo(w.ledgerAccount.balanceKobo),
        createdAt: w.createdAt,
      })),
      total,
      q.page,
      q.pageSize,
    );
  }

  @Post(':id/adjustments')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSIONS.WALLETS_ADJUST)
  @RequireStepUp()
  @ApiOperation({
    summary: 'Request a manual wallet credit/debit (needs a second approver above threshold)',
  })
  @ApiZodBody(adjustmentSchema)
  adjust(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(adjustmentSchema)) body: z.output<typeof adjustmentSchema>,
  ) {
    return this.wallets.requestAdjustment(actor, id, body);
  }
}
