import { type CanActivate, type ExecutionContext, HttpStatus, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { isStaffRole, requiresMfa } from '@servora/shared';
import { RequestContext } from '../../common/context/request-context.js';
import { safeEqual } from '../../common/crypto/tokens.js';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  ALLOW_MFA_PENDING,
  ALLOW_PASSWORD_CHANGE_PENDING,
  IS_PUBLIC,
} from '../../common/security/decorators.js';
import type { AuthenticatedRequest, Principal } from '../../common/security/principal.js';
import { AuthCookies } from '../auth/auth-cookies.js';
import { TokenService } from '../auth/token.service.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard: every route requires a valid session unless marked @Public().
 * The session row is checked on every request, so logout/suspension take effect immediately.
 */
@Injectable()
export class AuthenticationGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly tokens: TokenService,
    private readonly cookies: AuthCookies,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const targets = [context.getHandler(), context.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;

    const req = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const bearer = /^Bearer\s+(\S+)$/i.exec(req.header('authorization') ?? '')?.[1];
    const token = bearer ?? this.cookies.read(req, this.cookies.accessName);
    if (!token) throw AppError.unauthorized();

    const authMethod = bearer ? 'bearer' : 'cookie';
    if (authMethod === 'cookie' && !SAFE_METHODS.has(req.method)) this.assertCsrf(req);

    const claims = await this.tokens.verifyAccessToken(token);
    if (!claims)
      throw AppError.unauthorized(
        'INVALID_TOKEN',
        'Your session has expired. Please sign in again.',
      );

    const session = await this.prisma.session.findUnique({
      where: { id: claims.sessionId },
      include: {
        user: {
          include: {
            roles: {
              include: { role: { include: { permissions: { include: { permission: true } } } } },
            },
          },
        },
      },
    });
    if (
      !session ||
      session.userId !== claims.userId ||
      session.revokedAt ||
      session.expiresAt <= new Date() ||
      session.user.status !== 'ACTIVE'
    ) {
      throw AppError.unauthorized(
        'SESSION_INVALID',
        'Your session has ended. Please sign in again.',
      );
    }

    const roles = session.user.roles.map((r) => r.role.code);
    const principal: Principal = {
      userId: session.userId,
      sessionId: session.id,
      sessionFamilyId: session.familyId,
      roles,
      permissions: new Set(
        session.user.roles.flatMap((r) => r.role.permissions.map((p) => p.permission.code)),
      ),
      isStaff: roles.some(isStaffRole),
      mfaVerified: session.mfaVerified,
      mustChangePassword: session.user.mustChangePassword,
      stepUpAt: session.stepUpAt,
      authMethod,
    };
    req.principal = principal;
    RequestContext.setActor(principal.userId);

    if (
      principal.mustChangePassword &&
      !this.reflector.getAllAndOverride<boolean>(ALLOW_PASSWORD_CHANGE_PENDING, targets)
    ) {
      throw new AppError(
        'PASSWORD_CHANGE_REQUIRED',
        'You must change your password before continuing.',
        HttpStatus.FORBIDDEN,
      );
    }
    if (
      roles.some(requiresMfa) &&
      !principal.mfaVerified &&
      !this.reflector.getAllAndOverride<boolean>(ALLOW_MFA_PENDING, targets)
    ) {
      throw new AppError(
        'MFA_REQUIRED',
        'Two-factor authentication is required for staff and partner accounts.',
        HttpStatus.FORBIDDEN,
      );
    }
    return true;
  }

  private assertCsrf(req: AuthenticatedRequest): void {
    const header = req.header('x-csrf-token');
    const cookie = this.cookies.read(req, this.cookies.csrfName);
    if (!header || !cookie || !safeEqual(header, cookie)) {
      throw new AppError(
        'CSRF_TOKEN_INVALID',
        'Missing or invalid CSRF token.',
        HttpStatus.FORBIDDEN,
      );
    }
  }
}
