import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  addMemberSchema,
  createOrganizationSchema,
  dateRangeSchema,
  PERMISSIONS,
  reservedAccountRequestSchema,
  updateMemberSchema,
} from '@servora/shared';
import type { Response } from 'express';
import { z } from 'zod';
import { Idempotent } from '../../common/idempotency/idempotency.interceptor.js';
import { sendCsv } from '../../common/reporting/send-csv.js';
import {
  CurrentUser,
  RequirePermissions,
  RequireStepUp,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { OrganizationsService } from './organizations.service.js';

const ORG_STATUSES = ['PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'REJECTED'] as const;
const fundSchema = z.strictObject({
  amountKobo: z
    .string()
    .regex(/^[1-9]\d{0,13}$/, 'positive integer kobo')
    .transform((v) => BigInt(v)),
  gateway: z.enum(['PAYSTACK', 'MONNIFY']).optional(),
});
const pinSchema = z.strictObject({ pin: z.string().regex(/^\d{4}$/) });
const reasonSchema = z.strictObject({ reason: z.string().trim().min(3).max(500) });
const adminListQuery = paginationSchema.extend({
  status: z.enum(ORG_STATUSES).optional(),
  q: z.string().trim().min(2).max(80).optional(),
});

@ApiTags('organizations')
@Controller('organizations')
export class OrganizationsController {
  constructor(private readonly orgs: OrganizationsService) {}

  @Post()
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  @ApiOperation({ summary: 'Open a business account (staff verify it before use)' })
  @ApiZodBody(createOrganizationSchema)
  create(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(createOrganizationSchema)) body: z.output<typeof createOrganizationSchema>,
  ) {
    return this.orgs.create(user, body);
  }

  @Get()
  @ApiOperation({ summary: 'Business accounts you belong to' })
  mine(@CurrentUser() user: Principal) {
    return this.orgs.listMine(user.userId);
  }

  @Get(':id')
  get(@CurrentUser() user: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.get(user.userId, id);
  }

  @Get(':id/members')
  members(@CurrentUser() user: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.members(user.userId, id);
  }

  @Post(':id/members')
  @ApiOperation({ summary: 'Add an existing Servora user by phone or email' })
  @ApiZodBody(addMemberSchema)
  addMember(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(addMemberSchema)) body: z.output<typeof addMemberSchema>,
  ) {
    return this.orgs.addMember(user, id, body);
  }

  @Patch(':id/members/:userId')
  @ApiZodBody(updateMemberSchema)
  updateMember(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) userId: string,
    @Body(new ZodPipe(updateMemberSchema)) body: z.output<typeof updateMemberSchema>,
  ) {
    return this.orgs.updateMember(user, id, userId, body);
  }

  @Delete(':id/members/:userId')
  removeMember(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('userId', ParseUUIDPipe) userId: string,
  ) {
    return this.orgs.removeMember(user, id, userId);
  }

  @Post(':id/wallet/fund')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Fund the business wallet by card (returns a checkout link)' })
  @ApiZodBody(fundSchema)
  fund(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(fundSchema)) body: z.output<typeof fundSchema>,
  ) {
    return this.orgs.fundByCard(user, id, body.amountKobo, body.gateway);
  }

  @Get(':id/wallet/reserved-account')
  reservedAccounts(@CurrentUser() user: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.reservedAccounts(user, id);
  }

  @Post(':id/wallet/reserved-account')
  @HttpCode(HttpStatus.OK)
  @Throttle({ default: { limit: 5, ttl: 3_600_000 } })
  @ApiOperation({ summary: "Open the business's dedicated transfer account (BVN/NIN not stored)" })
  @ApiZodBody(reservedAccountRequestSchema)
  openReservedAccount(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reservedAccountRequestSchema))
    body: z.output<typeof reservedAccountRequestSchema>,
  ) {
    return this.orgs.openReservedAccount(user, id, body);
  }

  @Post(':id/orders/:orderId/pay')
  @HttpCode(HttpStatus.OK)
  @Idempotent()
  @ApiOperation({ summary: 'Pay your pending order from the business wallet (your PIN)' })
  @ApiZodBody(pinSchema)
  pay(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
    @Body(new ZodPipe(pinSchema)) body: z.output<typeof pinSchema>,
  ) {
    return this.orgs.payOrder(user, id, orderId, body.pin);
  }

  @Get(':id/orders')
  @ApiZodQuery(paginationSchema)
  async orders(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(paginationSchema)) q: z.output<typeof paginationSchema>,
  ) {
    const r = await this.orgs.listOrders(user.userId, id, q.page, q.pageSize);
    return paginated(r.rows, r.total, q.page, q.pageSize);
  }

  @Get(':id/statement')
  @ApiZodQuery(dateRangeSchema)
  statement(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(dateRangeSchema)) q: z.output<typeof dateRangeSchema>,
  ) {
    return this.orgs.statement(user.userId, id, q.from, q.to);
  }

  @Get(':id/statement.csv')
  @ApiZodQuery(dateRangeSchema)
  async statementCsv(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Query(new ZodPipe(dateRangeSchema)) q: z.output<typeof dateRangeSchema>,
    @Res() res: Response,
  ) {
    sendCsv(res, await this.orgs.statementCsv(user.userId, id, q.from, q.to));
  }
}

@ApiTags('admin')
@Controller('admin/organizations')
export class AdminOrganizationsController {
  constructor(private readonly orgs: OrganizationsService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.CUSTOMERS_READ)
  @ApiZodQuery(adminListQuery)
  async list(@Query(new ZodPipe(adminListQuery)) q: z.output<typeof adminListQuery>) {
    const r = await this.orgs.adminList(q);
    return paginated(r.rows, r.total, q.page, q.pageSize);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.CUSTOMERS_READ)
  get(@Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.adminGet(id);
  }

  @Post(':id/verify')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMERS_MANAGE)
  @RequireStepUp()
  @ApiOperation({ summary: 'Verify the business (CAC checked) and enable its wallet' })
  verify(@CurrentUser() user: Principal, @Param('id', ParseUUIDPipe) id: string) {
    return this.orgs.changeStatus(user.userId, id, ['PENDING_VERIFICATION'], 'ACTIVE', null);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMERS_MANAGE)
  @ApiZodBody(reasonSchema)
  reject(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.orgs.changeStatus(
      user.userId,
      id,
      ['PENDING_VERIFICATION'],
      'REJECTED',
      body.reason,
    );
  }

  @Post(':id/suspend')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMERS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(reasonSchema)
  suspend(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.orgs.changeStatus(user.userId, id, ['ACTIVE'], 'SUSPENDED', body.reason);
  }

  @Post(':id/reinstate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMERS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(reasonSchema)
  reinstate(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.orgs.changeStatus(user.userId, id, ['SUSPENDED'], 'ACTIVE', body.reason);
  }
}
