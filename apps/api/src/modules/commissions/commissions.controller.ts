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
import {
  COMMISSION_KINDS,
  commissionPreviewSchema,
  commissionRuleSchema,
  PERMISSIONS,
} from '@servora/shared';
import { z } from 'zod';
import {
  CurrentUser,
  RequirePermissions,
  RequireStepUp,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { AgentsService } from '../agents/agents.service.js';
import { CommissionService } from './commission.service.js';

const COMMISSION_STATUSES = ['PENDING', 'CREDITED', 'REVERSED'] as const;
const reason = z.string().trim().min(3).max(500);
const listQuery = paginationSchema.extend({ status: z.enum(COMMISSION_STATUSES).optional() });
const adminListQuery = listQuery.extend({ agentId: z.uuid().optional() });
const rulesQuery = z.object({
  serviceId: z.uuid().optional(),
  kind: z.enum(COMMISSION_KINDS).optional(),
  activeAt: z.iso.datetime({ offset: true }).optional(),
});
const requestRuleSchema = z.strictObject({ rule: commissionRuleSchema, reason });
const reasonSchema = z.strictObject({ reason });

@ApiTags('agents')
@Controller('agents/me/commissions')
export class AgentCommissionsController {
  constructor(
    private readonly agents: AgentsService,
    private readonly commissions: CommissionService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Your commissions (pending, credited, reversed)' })
  @ApiZodQuery(listQuery)
  async list(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(listQuery)) q: z.output<typeof listQuery>,
  ) {
    const agent = await this.agents.forUser(user.userId, ['APPROVED', 'SUSPENDED']);
    const r = await this.commissions.listForAgent(agent.id, q);
    return { ...paginated(r.rows, r.total, q.page, q.pageSize), owedKobo: r.owedKobo };
  }
}

@ApiTags('admin')
@Controller('admin/commissions')
export class AdminCommissionsController {
  constructor(private readonly commissions: CommissionService) {}

  @Get()
  @RequirePermissions(PERMISSIONS.COMMISSIONS_READ)
  @ApiZodQuery(adminListQuery)
  async list(@Query(new ZodPipe(adminListQuery)) q: z.output<typeof adminListQuery>) {
    const r = await this.commissions.adminList(q);
    return paginated(r.rows, r.total, q.page, q.pageSize);
  }

  @Post(':id/reverse')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.COMMISSIONS_MANAGE)
  @RequireStepUp()
  @ApiOperation({ summary: 'Reverse one commission (claws back if already credited)' })
  @ApiZodBody(reasonSchema)
  reverse(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.commissions.reverseManually(user, id, body.reason);
  }

  @Get('rules/targets')
  @RequirePermissions(PERMISSIONS.COMMISSIONS_READ)
  @ApiOperation({ summary: 'Services and products a rule can target' })
  targets() {
    return this.commissions.ruleTargets();
  }

  @Get('rules')
  @RequirePermissions(PERMISSIONS.COMMISSIONS_READ)
  @ApiZodQuery(rulesQuery)
  rules(@Query(new ZodPipe(rulesQuery)) q: z.output<typeof rulesQuery>) {
    return this.commissions.listRules({
      serviceId: q.serviceId,
      kind: q.kind,
      activeAt: q.activeAt ? new Date(q.activeAt) : undefined,
    });
  }

  @Post('rules/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.COMMISSIONS_MANAGE)
  @ApiOperation({ summary: 'What a draft rule would pay, what it replaces, margin warnings' })
  @ApiZodBody(commissionPreviewSchema)
  preview(
    @Body(new ZodPipe(commissionPreviewSchema)) body: z.output<typeof commissionPreviewSchema>,
  ) {
    return this.commissions.preview(body.rule, body.sampleAmountsKobo);
  }

  @Post('rules')
  @RequirePermissions(PERMISSIONS.COMMISSIONS_MANAGE)
  @RequireStepUp()
  @ApiOperation({ summary: 'Request a new rule (a second person approves it)' })
  @ApiZodBody(requestRuleSchema)
  create(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(requestRuleSchema)) body: z.output<typeof requestRuleSchema>,
  ) {
    return this.commissions.requestRule(user, body.rule, body.reason);
  }

  @Post('rules/:id/retire')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.COMMISSIONS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(reasonSchema)
  retire(
    @CurrentUser() user: Principal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.commissions.requestRetire(user, id, body.reason);
  }
}
