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
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { CurrentUser, RequireStepUp } from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema, skipTake } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { ApprovalService } from './approval.service.js';

const listQuery = paginationSchema.extend({
  status: z.enum(['PENDING', 'APPROVED', 'REJECTED', 'EXPIRED', 'EXECUTED']).optional(),
  action: z.string().max(96).optional(),
});
const decisionSchema = z.strictObject({ note: z.string().trim().min(3).max(1000) });
const approveSchema = z.strictObject({ note: z.string().trim().max(1000).optional() });

/** Per-action permissions are enforced in ApprovalService (approve/reject); listing needs a staff session. */
@ApiTags('admin')
@Controller('admin/approvals')
export class ApprovalsController {
  constructor(
    private readonly approvals: ApprovalService,
    private readonly prisma: PrismaService,
  ) {}

  @Get()
  @ApiZodQuery(listQuery)
  async list(
    @CurrentUser() actor: Principal,
    @Query(new ZodPipe(listQuery)) q: z.output<typeof listQuery>,
  ) {
    if (!actor.isStaff) throw AppError.forbidden();
    const where = { status: q.status, action: q.action };
    const [rows, total] = await Promise.all([
      this.prisma.approvalRequest.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.approvalRequest.count({ where }),
    ]);
    return paginated(rows, total, q.page, q.pageSize);
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequireStepUp()
  @ApiOperation({ summary: 'Approve and execute (approver must differ from requester)' })
  @ApiZodBody(approveSchema)
  async approve(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(approveSchema)) body: z.output<typeof approveSchema>,
  ) {
    if (!actor.isStaff) throw AppError.forbidden();
    const { approval, result } = await this.approvals.approve(id, actor, body.note);
    return { id: approval.id, status: approval.status, result };
  }

  @Post(':id/reject')
  @HttpCode(HttpStatus.OK)
  @ApiZodBody(decisionSchema)
  async reject(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(decisionSchema)) body: z.output<typeof decisionSchema>,
  ) {
    if (!actor.isStaff) throw AppError.forbidden();
    const approval = await this.approvals.reject(id, actor, body.note);
    return { id: approval.id, status: approval.status };
  }
}
