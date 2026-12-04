import { HttpStatus, Injectable } from '@nestjs/common';
import { isStaffRole, type RoleCode } from '@servora/shared';
import { randomToken } from '../../common/crypto/tokens.js';
import { AppError } from '../../common/errors/app-error.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Principal } from '../../common/security/principal.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';
import { PasswordService } from '../auth/password.service.js';
import { SessionService } from '../auth/session.service.js';

export interface ListUsersQuery {
  page: number;
  pageSize: number;
  search?: string | undefined;
  role?: string | undefined;
  status?: 'PENDING_VERIFICATION' | 'ACTIVE' | 'SUSPENDED' | 'CLOSED' | undefined;
  staff?: 'true' | 'false' | undefined;
}

const PERMISSION_FOR_TARGET = { staff: 'staff:manage', customer: 'customers:manage' } as const;

@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
  ) {}

  async list(q: ListUsersQuery) {
    const where: Prisma.UserWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      AND: [
        ...(q.role ? [{ roles: { some: { role: { code: q.role } } } }] : []),
        ...(q.staff === 'true'
          ? [{ roles: { some: { role: { isStaff: true } } } }]
          : q.staff === 'false'
            ? [{ roles: { none: { role: { isStaff: true } } } }]
            : []),
      ],
      ...(q.search
        ? {
            OR: [
              { email: { contains: q.search.toLowerCase() } },
              { phone: { contains: q.search.replace(/\D/g, '') || q.search } },
              { customerProfile: { firstName: { contains: q.search, mode: 'insensitive' } } },
              { customerProfile: { lastName: { contains: q.search, mode: 'insensitive' } } },
            ],
          }
        : {}),
    };
    const [rows, total] = await this.prisma.$transaction([
      this.prisma.user.findMany({
        where,
        include: { roles: { include: { role: true } }, customerProfile: true },
        orderBy: { createdAt: 'desc' },
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
      }),
      this.prisma.user.count({ where }),
    ]);
    return { rows: rows.map(toAdminUser), total };
  }

  async get(id: string) {
    const user = await this.prisma.user.findUnique({
      where: { id },
      include: { roles: { include: { role: true } }, customerProfile: true },
    });
    if (!user) throw AppError.notFound('USER_NOT_FOUND', 'User not found');
    return toAdminUser(user);
  }

  /** Creates a staff account with a one-time temporary password; user must change it and enrol TOTP. */
  async createStaff(
    actor: Principal,
    input: {
      email: string;
      phone?: string | undefined;
      firstName: string;
      lastName: string;
      roles: RoleCode[];
    },
  ) {
    const roles = await this.loadRoles(input.roles);
    if (roles.some((r) => !r.isStaff)) {
      throw AppError.validation([
        { path: 'roles', message: 'Staff accounts can only be given staff roles' },
      ]);
    }
    this.assertCanGrant(actor, input.roles);
    const temporaryPassword = `${randomToken(12)}#1a`;
    const passwordHash = await this.passwords.hash(temporaryPassword);
    try {
      const user = await this.prisma.$transaction(async (tx) => {
        const created = await tx.user.create({
          data: {
            email: input.email,
            phone: input.phone ?? null,
            passwordHash,
            status: 'ACTIVE',
            mustChangePassword: true,
            phoneVerifiedAt: null,
            roles: { create: roles.map((r) => ({ roleId: r.id, grantedBy: actor.userId })) },
            customerProfile: { create: { firstName: input.firstName, lastName: input.lastName } },
          },
          include: { roles: { include: { role: true } }, customerProfile: true },
        });
        await this.audit.record(
          {
            action: 'admin.staff_created',
            actorType: 'STAFF',
            entityType: 'user',
            entityId: created.id,
            after: { email: input.email, roles: input.roles },
          },
          tx,
        );
        return created;
      });
      return { user: toAdminUser(user), temporaryPassword };
    } catch (err) {
      if (isUniqueViolation(err))
        throw AppError.conflict('ACCOUNT_EXISTS', 'A user with this email or phone already exists');
      throw err;
    }
  }

  async setRoles(actor: Principal, userId: string, roleCodes: RoleCode[], reason: string) {
    if (userId === actor.userId) {
      throw AppError.forbidden('SELF_ROLE_CHANGE', 'You cannot change your own roles');
    }
    const target = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { roles: { include: { role: true } } },
    });
    if (!target) throw AppError.notFound('USER_NOT_FOUND', 'User not found');
    const before = target.roles.map((r) => r.role.code).sort();
    const roles = await this.loadRoles(roleCodes);
    const added = roleCodes.filter((c) => !before.includes(c));
    const removed = before.filter((c) => !roleCodes.includes(c as RoleCode));
    this.assertCanGrant(actor, [...added, ...removed] as RoleCode[]);

    await this.prisma.$transaction(async (tx) => {
      if (removed.includes('SUPER_ADMIN')) {
        const remaining = await tx.userRole.count({
          where: {
            role: { code: 'SUPER_ADMIN' },
            userId: { not: userId },
            user: { status: 'ACTIVE' },
          },
        });
        if (remaining === 0) {
          throw AppError.conflict(
            'LAST_SUPER_ADMIN',
            'At least one active super admin must remain',
          );
        }
      }
      await tx.userRole.deleteMany({ where: { userId } });
      await tx.userRole.createMany({
        data: roles.map((r) => ({ userId, roleId: r.id, grantedBy: actor.userId })),
      });
      // Force re-authentication so new privileges (and their MFA requirement) apply cleanly.
      await this.sessions.revokeAllForUser(userId, 'ROLES_CHANGED', {}, tx);
      await this.audit.record(
        {
          action: 'admin.roles_changed',
          actorType: 'STAFF',
          entityType: 'user',
          entityId: userId,
          before: { roles: before },
          after: { roles: [...roleCodes].sort() },
          metadata: { reason },
        },
        tx,
      );
    });
    return this.get(userId);
  }

  async setStatus(
    actor: Principal,
    userId: string,
    status: 'ACTIVE' | 'SUSPENDED',
    reason: string,
  ) {
    if (userId === actor.userId)
      throw AppError.forbidden('SELF_STATUS_CHANGE', 'You cannot change your own account status');
    const target = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { roles: { include: { role: true } } },
    });
    if (!target) throw AppError.notFound('USER_NOT_FOUND', 'User not found');
    const targetIsStaff = target.roles.some((r) => isStaffRole(r.role.code));
    const needed = targetIsStaff ? PERMISSION_FOR_TARGET.staff : PERMISSION_FOR_TARGET.customer;
    if (!actor.permissions.has(needed)) {
      await this.audit.recordSafely({
        action: 'authz.denied',
        outcome: 'DENIED',
        entityType: 'user',
        entityId: userId,
        metadata: { missing: [needed] },
      });
      throw AppError.forbidden();
    }
    if (target.status === 'PENDING_VERIFICATION' || target.status === 'CLOSED') {
      throw new AppError(
        'INVALID_STATUS_TRANSITION',
        `Cannot change status of a ${target.status} account`,
        HttpStatus.CONFLICT,
      );
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { status } });
      if (status === 'SUSPENDED') await this.sessions.revokeAllForUser(userId, 'SUSPENDED', {}, tx);
      await this.audit.record(
        {
          action: status === 'SUSPENDED' ? 'admin.user_suspended' : 'admin.user_reactivated',
          actorType: 'STAFF',
          entityType: 'user',
          entityId: userId,
          before: { status: target.status },
          after: { status },
          metadata: { reason },
        },
        tx,
      );
    });
    return this.get(userId);
  }

  private async loadRoles(codes: string[]) {
    const unique = [...new Set(codes)];
    const roles = await this.prisma.role.findMany({ where: { code: { in: unique } } });
    if (roles.length !== unique.length) {
      throw AppError.validation([{ path: 'roles', message: 'One or more roles do not exist' }]);
    }
    return roles;
  }

  /** Only super admins may grant or remove SUPER_ADMIN. */
  private assertCanGrant(actor: Principal, changed: RoleCode[]) {
    if (changed.includes('SUPER_ADMIN') && !actor.roles.includes('SUPER_ADMIN')) {
      throw AppError.forbidden(
        'SUPER_ADMIN_ONLY',
        'Only a super admin can grant or remove the super admin role',
      );
    }
  }
}

type UserWithRelations = Prisma.UserGetPayload<{
  include: { roles: { include: { role: true } }; customerProfile: true };
}>;

export function toAdminUser(u: UserWithRelations) {
  return {
    id: u.id,
    phone: u.phone,
    email: u.email,
    firstName: u.customerProfile?.firstName ?? null,
    lastName: u.customerProfile?.lastName ?? null,
    status: u.status,
    roles: u.roles.map((r) => r.role.code).sort(),
    phoneVerified: Boolean(u.phoneVerifiedAt),
    mfaEnabled: Boolean(u.totpEnabledAt),
    lockedUntil: u.lockedUntil?.toISOString() ?? null,
    lastLoginAt: u.lastLoginAt?.toISOString() ?? null,
    createdAt: u.createdAt.toISOString(),
  };
}
