import { createParamDecorator, type ExecutionContext, SetMetadata } from '@nestjs/common';
import type { PermissionCode } from '@servora/shared';
import type { Request } from 'express';
import { AppError } from '../errors/app-error.js';
import type { Principal } from './principal.js';

export const IS_PUBLIC = 'servora:isPublic';
export const REQUIRED_PERMISSIONS = 'servora:requiredPermissions';
export const ALLOW_MFA_PENDING = 'servora:allowMfaPending';
export const ALLOW_PASSWORD_CHANGE_PENDING = 'servora:allowPasswordChangePending';
export const REQUIRE_STEP_UP = 'servora:requireStepUp';
export const STAFF_ONLY = 'servora:staffOnly';

/** Route needs no authentication. Every other route is authenticated by default (fail closed). */
export const Public = () => SetMetadata(IS_PUBLIC, true);

/** Caller must hold ALL listed permissions. Enforced server-side by PermissionsGuard. */
export const RequirePermissions = (...permissions: PermissionCode[]) =>
  SetMetadata(REQUIRED_PERMISSIONS, permissions);

/**
 * Any staff member may call this route; the handler checks finer rules (e.g. approvals check the
 * approver's permission for each action). Non-staff are refused before input is read.
 */
export const StaffOnly = () => SetMetadata(STAFF_ONLY, true);

/** Staff who have not completed 2FA may call this route (e.g. TOTP enrolment). */
export const AllowMfaPending = () => SetMetadata(ALLOW_MFA_PENDING, true);

/** Users with a forced password change pending may call this route. */
export const AllowPasswordChangePending = () => SetMetadata(ALLOW_PASSWORD_CHANGE_PENDING, true);

/** Sensitive action: requires a recent TOTP re-verification on this session. */
export const RequireStepUp = () => SetMetadata(REQUIRE_STEP_UP, true);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): Principal => {
  const principal = ctx.switchToHttp().getRequest<Request & { principal?: Principal }>().principal;
  if (!principal) throw AppError.unauthorized();
  return principal;
});
