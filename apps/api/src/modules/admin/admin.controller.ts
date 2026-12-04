import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  PERMISSIONS,
  ROLE_CODES,
  dateRangeSchema,
  STAFF_ROLES,
  emailSchema,
  nigerianPhoneSchema,
} from '@servora/shared';
import { z } from 'zod';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { lagosRange } from '../../common/reporting/date-range.js';
import {
  CurrentUser,
  RequirePermissions,
  RequireStepUp,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AdminUsersService } from './admin-users.service.js';

const listUsersQuery = paginationSchema.extend({
  search: z.string().trim().min(2).max(100).optional(),
  role: z.enum(ROLE_CODES).optional(),
  status: z.enum(['PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'CLOSED']).optional(),
  /** true: staff accounts only; false: everyone without a staff role. */
  staff: z.enum(['true', 'false']).optional(),
});

const staffRoleSchema = z
  .enum(STAFF_ROLES as unknown as [string, ...string[]])
  .transform((v) => v as (typeof ROLE_CODES)[number]);

const createStaffSchema = z.strictObject({
  email: emailSchema,
  phone: nigerianPhoneSchema.optional(),
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().min(1).max(80),
  roles: z.array(staffRoleSchema).min(1).max(5),
});

const setRolesSchema = z.strictObject({
  roles: z.array(z.enum(ROLE_CODES)).min(1).max(7),
  reason: z.string().trim().min(5).max(500),
});

const reasonSchema = z.strictObject({ reason: z.string().trim().min(5).max(500) });

const auditQuery = paginationSchema.extend(dateRangeSchema.shape).extend({
  actorId: z.uuid().optional(),
  /** Prefix match: "refund." finds every refund action. */
  action: z.string().trim().max(96).optional(),
  entityType: z.string().trim().max(64).optional(),
  entityId: z.string().trim().max(128).optional(),
  outcome: z.enum(['SUCCESS', 'FAILURE', 'DENIED']).optional(),
});

@ApiTags('admin')
@Controller('admin')
export class AdminController {
  constructor(
    private readonly users: AdminUsersService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('users')
  @RequirePermissions(PERMISSIONS.USERS_READ)
  @ApiOperation({ summary: 'Search users' })
  @ApiZodQuery(listUsersQuery)
  async listUsers(@Query(new ZodPipe(listUsersQuery)) q: z.output<typeof listUsersQuery>) {
    const { rows, total } = await this.users.list(q);
    return paginated(rows, total, q.page, q.pageSize);
  }

  @Get('users/:id')
  @RequirePermissions(PERMISSIONS.USERS_READ)
  getUser(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.users.get(id);
  }

  @Post('staff')
  @RequirePermissions(PERMISSIONS.STAFF_MANAGE)
  @RequireStepUp()
  @ApiOperation({ summary: 'Create a staff account (returns a one-time temporary password)' })
  @ApiZodBody(createStaffSchema)
  createStaff(
    @CurrentUser() actor: Principal,
    @Body(new ZodPipe(createStaffSchema)) body: z.output<typeof createStaffSchema>,
  ) {
    return this.users.createStaff(actor, body);
  }

  @Put('users/:id/roles')
  @RequirePermissions(PERMISSIONS.ROLES_MANAGE)
  @RequireStepUp()
  @ApiOperation({ summary: "Replace a user's roles (revokes their sessions)" })
  @ApiZodBody(setRolesSchema)
  setRoles(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(setRolesSchema)) body: z.output<typeof setRolesSchema>,
  ) {
    return this.users.setRoles(actor, id, body.roles, body.reason);
  }

  @Post('users/:id/suspend')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMERS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(reasonSchema)
  suspend(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.users.setStatus(actor, id, 'SUSPENDED', body.reason);
  }

  @Post('users/:id/reactivate')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.CUSTOMERS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(reasonSchema)
  reactivate(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(reasonSchema)) body: z.output<typeof reasonSchema>,
  ) {
    return this.users.setStatus(actor, id, 'ACTIVE', body.reason);
  }

  @Get('roles')
  @RequirePermissions(PERMISSIONS.USERS_READ)
  @ApiOperation({ summary: 'Roles and their permissions' })
  async roles() {
    const roles = await this.prisma.role.findMany({
      include: {
        permissions: { include: { permission: true } },
        _count: { select: { users: true } },
      },
      orderBy: { code: 'asc' },
    });
    return roles.map((r) => ({
      code: r.code,
      name: r.name,
      description: r.description,
      isStaff: r.isStaff,
      userCount: r._count.users,
      permissions: r.permissions.map((p) => p.permission.code).sort(),
    }));
  }

  @Get('audit-logs')
  @RequirePermissions(PERMISSIONS.AUDIT_READ)
  @ApiOperation({
    summary: 'Search the audit trail (Lagos days; last 7 by default, at most 92 per search)',
  })
  @ApiZodQuery(auditQuery)
  async auditLogs(@Query(new ZodPipe(auditQuery)) q: z.output<typeof auditQuery>) {
    const range = lagosRange(q.from, q.to, { defaultDays: 7, maxDays: 92 });
    const where: Prisma.AuditLogWhereInput = {
      createdAt: { gte: range.gte, lt: range.lt },
      ...(q.actorId ? { actorId: q.actorId } : {}),
      ...(q.action ? { action: { startsWith: q.action } } : {}),
      ...(q.entityType ? { entityType: q.entityType } : {}),
      ...(q.entityId ? { entityId: q.entityId } : {}),
      ...(q.outcome ? { outcome: q.outcome } : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.auditLog.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: {
          actor: {
            select: {
              email: true,
              customerProfile: { select: { firstName: true, lastName: true } },
            },
          },
        },
      }),
      this.prisma.auditLog.count({ where }),
    ]);
    return {
      ...paginated(
        rows.map(({ actor, ...r }) => ({
          ...r,
          createdAt: r.createdAt.toISOString(),
          actor: actor
            ? {
                email: actor.email,
                name:
                  [actor.customerProfile?.firstName, actor.customerProfile?.lastName]
                    .filter(Boolean)
                    .join(' ') || null,
              }
            : null,
        })),
        total,
        q.page,
        q.pageSize,
      ),
      range: { from: range.from, to: range.to },
    };
  }
}
