import { type CanActivate, type ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppConfig } from '../../common/config/app-config.js';
import { AppError } from '../../common/errors/app-error.js';
import {
  IS_PUBLIC,
  REQUIRE_STEP_UP,
  REQUIRED_PERMISSIONS,
  STAFF_ONLY,
} from '../../common/security/decorators.js';
import type { AuthenticatedRequest } from '../../common/security/principal.js';
import { AuditService } from '../audit/audit.service.js';

/**
 * Enforces @RequirePermissions, @StaffOnly and @RequireStepUp. Denials are audited, so attempted
 * privilege misuse is visible to administrators.
 */
@Injectable()
export class PermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const required = this.reflector.getAllAndMerge<string[]>(REQUIRED_PERMISSIONS, targets) ?? [];
    const needsStepUp =
      this.reflector.getAllAndOverride<boolean>(REQUIRE_STEP_UP, targets) ?? false;
    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const principal = req.principal;
    if (!principal) throw AppError.unauthorized();

    const staffOnly = this.reflector.getAllAndOverride<boolean>(STAFF_ONLY, targets) ?? false;
    const missing = required.filter((p) => !principal.permissions.has(p));
    if (missing.length > 0 || (staffOnly && !principal.isStaff)) {
      await this.audit.recordSafely({
        action: 'authz.denied',
        actorId: principal.userId,
        actorType: principal.isStaff ? 'STAFF' : 'USER',
        outcome: 'DENIED',
        metadata: { method: req.method, route: routeOf(req), missing, staffOnly },
      });
      throw AppError.forbidden();
    }

    if (needsStepUp) {
      const maxAgeMs = this.config.get('STEP_UP_TTL_SECONDS') * 1000;
      const fresh = principal.stepUpAt && Date.now() - principal.stepUpAt.getTime() <= maxAgeMs;
      if (!fresh) {
        throw new AppError(
          'STEP_UP_REQUIRED',
          'Confirm this action with your authentication code.',
          HttpStatus.FORBIDDEN,
        );
      }
    }
    return true;
  }
}

function routeOf(req: AuthenticatedRequest): string {
  // Express sets `route` once matched; log the pattern (no ids/PII) rather than the concrete path.
  const route: unknown = (req as { route?: unknown }).route;
  if (
    typeof route === 'object' &&
    route !== null &&
    'path' in route &&
    typeof route.path === 'string'
  ) {
    return route.path;
  }
  return req.path;
}
