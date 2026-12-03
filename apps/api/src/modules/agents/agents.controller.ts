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
  Res,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  AGENT_STATUSES,
  agentApplicationSchema,
  agentTierSchema,
  dateRangeSchema,
  PERMISSIONS,
} from '@servora/shared';
import type { Response } from 'express';
import { z } from 'zod';
import {
  CurrentUser,
  RequirePermissions,
  RequireStepUp,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { sendCsv } from '../../common/reporting/send-csv.js';
import { paginated, paginationSchema } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { AgentsService } from './agents.service.js';

const salesQuery = paginationSchema.extend(dateRangeSchema.shape);
const reasonSchema = z.strictObject({ reason: z.string().trim().min(3).max(500) });
const approveSchema = z.strictObject({
  tier: agentTierSchema.optional(),
  notes: z.string().trim().min(3).max(1000).optional(),
});
const tierSchema = z.strictObject({
  tier: agentTierSchema,
  reason: z.string().trim().min(3).max(500),
});
const adminListQuery = paginationSchema.extend({
  status: z.enum(AGENT_STATUSES).optional(),
  q: z.string().trim().min(2).max(80).optional(),
});

@ApiTags('agents')
@Controller('agents')
export class AgentsController {
  constructor(private readonly agents: AgentsService) {}

  @Post('application')
  @ApiOperation({ summary: 'Apply to become an agent (verified phone required)' })
  @ApiZodBody(agentApplicationSchema)
  apply(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(agentApplicationSchema)) body: z.output<typeof agentApplicationSchema>,
  ) {
    return this.agents.apply(user, body);
  }

  @Get('me')
  @ApiOperation({ summary: 'Your agent account (status NONE if you have not applied)' })
  me(@CurrentUser() user: Principal) {
    return this.agents.me(user.userId);
  }

  @Get('me/dashboard')
  @ApiZodQuery(dateRangeSchema)
  dashboard(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(dateRangeSchema)) q: z.output<typeof dateRangeSchema>,
  ) {
    return this.agents.dashboard(user.userId, q.from, q.to);
  }

  @Get('me/sales')
  @ApiZodQuery(salesQuery)
  sales(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(salesQuery)) q: z.output<typeof salesQuery>,
  ) {
    return this.agents.sales(user.userId, q);
  }

  @Get('me/sales.csv')
  @ApiOperation({ summary: 'Sales report as CSV (up to 10,000 rows)' })
  @ApiZodQuery(dateRangeSchema)
  async salesCsv(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(dateRangeSchema)) q: z.output<typeof dateRangeSchema>,
    @Res() res: Response,
  ) {
    sendCsv(res, await this.agents.salesCsv(user.userId, q.from, q.to));
  }

  @Get('me/referrals')
  referrals(@CurrentUser() user: Principal) {
    return this.agents.referrals(user.userId);
  }
}

@ApiTags('admin')
@Controller('admin/agents')
export class AdminAgentsController {
  constructor(private readonly agents: AgentsService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.AGENTS_READ)
  @ApiZodQuery(adminListQuery)
  async list(@Query(new ZodPipe(adminListQuery)) q: z.output<typeof adminListQuery>) {
    const { rows, total } = await this.agents.adminList(q);
    return paginated(rows, total, q.page, q.pageSize);
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.AGENTS_READ)
  get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.agents.adminGet(id);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.AGENTS_APPROVE)
  @RequireStepUp()
  @ApiZodBody(approveSchema)
  approve(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(approveSchema)) body: z.output<typeof approveSchema>,
  ) {
    return this.agents.approve(user.userId, id, body);
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.AGENTS_APPROVE)
  @ApiZodBody(reasonSchema)
  reject(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.agents.reject(user.userId, id, body.reason);
  }

  @Post(':id/suspend')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.AGENTS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(reasonSchema)
  suspend(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.agents.suspend(user.userId, id, body.reason);
  }

  @Post(':id/reinstate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.AGENTS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(reasonSchema)
  reinstate(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.agents.reinstate(user.userId, id, body.reason);
  }

  @Post(':id/tier')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.AGENTS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(tierSchema)
  tier(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(tierSchema)) body: z.output<typeof tierSchema>,
  ) {
    return this.agents.setTier(user.userId, id, body.tier, body.reason);
  }
}

export { sendCsv };
