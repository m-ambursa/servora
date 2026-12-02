import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { guessNetwork, NETWORK_LABELS, normalizeNigerianPhone, PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { kobo } from '../../common/money/kobo.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  CurrentUser,
  Public,
  RequirePermissions,
  RequireStepUp,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { ApprovalService } from '../approvals/approval.service.js';
import { AuditService } from '../audit/audit.service.js';
import { CatalogueSyncService } from './catalogue-sync.service.js';
import { CustomerVerificationService } from './customer-verification.service.js';
import { ProviderFloatService } from './provider-float.service.js';
import { catalogueNetwork } from './service-specs.js';

const koboStr = z
  .string()
  .regex(/^(0|[1-9]\d{0,13})$/, 'integer kobo')
  .transform((v) => BigInt(v));
const verifySchema = z.strictObject({
  productId: z.uuid(),
  identifier: z.string().trim().min(6).max(32),
});
const networkHintQuery = z.strictObject({ phone: z.string().trim().min(7).max(20) });
const thresholdSchema = z.strictObject({
  lowBalanceThresholdKobo: koboStr.nullable(),
  reason: z.string().trim().min(5).max(500),
});
const topupSchema = z.strictObject({
  amountKobo: z.string().regex(/^[1-9]\d{0,13}$/, 'positive integer kobo'),
  bankReference: z.string().trim().min(3).max(100),
  reason: z.string().trim().min(5).max(500),
});

/** Customer helpers used before ordering. */
@ApiTags('catalogue')
@Controller('services')
export class VtuController {
  constructor(private readonly verification: CustomerVerificationService) {}

  @Post('verify-customer')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @ApiOperation({ summary: 'Look up a meter / smartcard number before paying' })
  @ApiZodBody(verifySchema)
  async verify(@Body(new ZodPipe(verifySchema)) body: z.output<typeof verifySchema>) {
    const v = await this.verification.verify(body.productId, body.identifier);
    return {
      productId: v.productId,
      identifier: v.identifier,
      customerName: v.customerName,
      details: v.details,
      renewalAmountKobo: kobo(v.renewalAmountKobo),
      minimumAmountKobo: kobo(v.minimumAmountKobo),
    };
  }

  @Get('network-hint')
  @Public()
  @ApiOperation({ summary: 'Likely network for a number (a hint only: numbers can be ported)' })
  @ApiZodQuery(networkHintQuery)
  networkHint(@Query(new ZodPipe(networkHintQuery)) q: z.output<typeof networkHintQuery>) {
    if (!normalizeNigerianPhone(q.phone)) {
      throw AppError.validation([
        { path: 'phone', message: 'Enter a valid Nigerian phone number' },
      ]);
    }
    const n = guessNetwork(q.phone);
    return {
      network: n ? catalogueNetwork(n) : null,
      label: n ? NETWORK_LABELS[n] : null,
      isHint: true,
    };
  }
}

/** Provider operations: catalogue sync, float balance, thresholds and top-ups. */
@ApiTags('admin')
@Controller('admin/providers')
export class AdminVtuController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sync: CatalogueSyncService,
    private readonly float: ProviderFloatService,
    private readonly approvals: ApprovalService,
    private readonly audit: AuditService,
  ) {}

  @Post('catalogue-sync')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  @ApiOperation({ summary: 'Pull product lists from every configured provider now' })
  async catalogueSync(@CurrentUser() actor: Principal) {
    return { results: await this.sync.syncAll(actor.userId) };
  }

  @Post('balance-check')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.PROVIDERS_READ)
  @ApiOperation({ summary: 'Fetch provider float balances now' })
  async balanceCheck() {
    return { results: await this.float.checkBalances() };
  }

  @Get(':id/float')
  @RequirePermissions(PERMISSIONS.PROVIDERS_READ)
  @ApiOperation({ summary: 'Reported vs ledger float balance' })
  floatReport(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.float.report(id);
  }

  @Patch(':id/float-threshold')
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  @ApiZodBody(thresholdSchema)
  async threshold(
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(thresholdSchema)) body: z.output<typeof thresholdSchema>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const before = await tx.serviceProvider.findUnique({ where: { id } });
      if (!before) throw AppError.notFound('PROVIDER_NOT_FOUND', 'Provider not found');
      await tx.serviceProvider.update({
        where: { id },
        data: { lowBalanceThresholdKobo: body.lowBalanceThresholdKobo },
      });
      await this.audit.record(
        {
          action: 'provider.float_threshold',
          entityType: 'service_provider',
          entityId: id,
          before: { lowBalanceThresholdKobo: kobo(before.lowBalanceThresholdKobo) },
          after: { lowBalanceThresholdKobo: kobo(body.lowBalanceThresholdKobo) },
          metadata: { reason: body.reason },
        },
        tx,
      );
      return { id, lowBalanceThresholdKobo: kobo(body.lowBalanceThresholdKobo) };
    });
  }

  @Post(':id/float-topups')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSIONS.PROVIDERS_MANAGE)
  @RequireStepUp()
  @ApiOperation({ summary: 'Record money sent to a provider (posts after a second approver)' })
  @ApiZodBody(topupSchema)
  async topup(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(topupSchema)) body: z.output<typeof topupSchema>,
  ) {
    const provider = await this.prisma.serviceProvider.findUnique({ where: { id } });
    if (!provider) throw AppError.notFound('PROVIDER_NOT_FOUND', 'Provider not found');
    const approval = await this.prisma.$transaction((tx) =>
      this.approvals.request(tx, {
        action: 'provider.float_topup',
        entityType: 'service_provider',
        entityId: id,
        payload: {
          providerCode: provider.code,
          amountKobo: body.amountKobo,
          bankReference: body.bankReference,
        },
        reason: body.reason,
        requester: actor,
      }),
    );
    return { approvalId: approval.id, status: approval.status };
  }
}
