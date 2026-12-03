import { HttpStatus, Injectable } from '@nestjs/common';
import {
  isStaffRole,
  requiresMfa,
  normalizeNigerianPhone,
  type LoginInput,
  type RegisterInput,
} from '@servora/shared';
import { AppConfig } from '../../common/config/app-config.js';
import { RequestContext } from '../../common/context/request-context.js';
import { randomToken } from '../../common/crypto/tokens.js';
import { AppError } from '../../common/errors/app-error.js';
import { isUniqueViolation } from '../../common/prisma/prisma-errors.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Principal } from '../../common/security/principal.js';
import { AuditService } from '../audit/audit.service.js';
import { MfaService } from './mfa.service.js';
import { OtpService } from './otp.service.js';
import { PasswordService } from './password.service.js';
import { SessionService } from './session.service.js';
import { TokenService } from './token.service.js';

export const CONSENT_VERSION = '2026-12';

export interface IssuedTokens {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  accessExpiresAt: Date;
  refreshExpiresAt: Date;
  sessionId: string;
}

export type LoginResult =
  | {
      kind: 'session';
      userId: string;
      tokens: IssuedTokens;
      mfaSetupRequired: boolean;
      passwordChangeRequired: boolean;
    }
  | { kind: 'mfa_required'; mfaToken: string };

const userWithRoles = { roles: { include: { role: true } } } as const;

@Injectable()
export class AuthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly passwords: PasswordService,
    private readonly sessions: SessionService,
    private readonly tokens: TokenService,
    private readonly otp: OtpService,
    private readonly mfa: MfaService,
    private readonly audit: AuditService,
  ) {}

  async register(input: RegisterInput): Promise<{ userId: string }> {
    this.passwords.assertAcceptable(input.password, {
      phone: input.phone,
      email: input.email ?? null,
    });
    const passwordHash = await this.passwords.hash(input.password);
    const customerRole = await this.prisma.role.findUniqueOrThrow({ where: { code: 'CUSTOMER' } });
    // First-touch referral: the agent whose code was used at sign-up, recorded once.
    let referrerId: string | null = null;
    if (input.referralCode) {
      const agent = await this.prisma.agent.findUnique({
        where: { referralCode: input.referralCode },
        select: { id: true, status: true },
      });
      if (agent?.status !== 'APPROVED')
        throw AppError.validation([{ path: 'referralCode', message: 'Unknown referral code' }]);
      referrerId = agent.id;
    }

    let userId: string;
    try {
      userId = await this.prisma.$transaction(async (tx) => {
        const user = await tx.user.create({
          data: {
            phone: input.phone,
            email: input.email ?? null,
            passwordHash,
            status: 'PENDING_VERIFICATION',
            ...(referrerId ? { referredByAgentId: referrerId, referredAt: new Date() } : {}),
            roles: { create: { roleId: customerRole.id } },
            customerProfile: {
              create: {
                firstName: input.firstName,
                lastName: input.lastName,
                consentVersion: CONSENT_VERSION,
                consentAcceptedAt: new Date(),
              },
            },
          },
        });
        await this.audit.record(
          {
            action: 'auth.register',
            actorId: user.id,
            entityType: 'user',
            entityId: user.id,
            ...(referrerId ? { metadata: { referredByAgentId: referrerId } } : {}),
          },
          tx,
        );
        return user.id;
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw AppError.conflict(
          'ACCOUNT_EXISTS',
          'An account with this phone number or email already exists. Sign in instead.',
        );
      }
      throw err;
    }
    await this.otp.issue(input.phone, 'PHONE_VERIFICATION');
    return { userId };
  }

  async resendVerification(phone: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { phone } });
    // Silent no-op for unknown/verified numbers to avoid account enumeration.
    if (user && !user.phoneVerifiedAt) await this.otp.issue(phone, 'PHONE_VERIFICATION');
  }

  async verifyPhone(phone: string, code: string): Promise<LoginResult> {
    await this.otp.verify(phone, 'PHONE_VERIFICATION', code);
    const user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user) throw new AppError('INVALID_OTP', 'The code is invalid or has expired.');
    const activated = await this.prisma.user.update({
      where: { id: user.id },
      data: {
        phoneVerifiedAt: user.phoneVerifiedAt ?? new Date(),
        status: user.status === 'PENDING_VERIFICATION' ? 'ACTIVE' : user.status,
      },
      include: userWithRoles,
    });
    await this.audit.recordSafely({
      action: 'auth.phone_verified',
      actorId: user.id,
      entityType: 'user',
      entityId: user.id,
    });
    if (activated.status !== 'ACTIVE') throw this.inactive(activated.status);
    return this.completeLogin(activated, { mfaVerified: false });
  }

  async login(input: LoginInput): Promise<LoginResult> {
    const user = await this.findByIdentifier(input.identifier);
    const now = new Date();

    if (user?.lockedUntil && user.lockedUntil > now) {
      await this.audit.recordSafely({
        action: 'auth.login',
        actorId: user.id,
        outcome: 'DENIED',
        metadata: { reason: 'locked' },
      });
      throw new AppError(
        'ACCOUNT_LOCKED',
        'Too many failed attempts. Try again later or reset your password.',
        HttpStatus.LOCKED,
      );
    }

    const ok = await this.passwords.verify(user?.passwordHash, input.password);
    if (!user || !ok) {
      if (user) await this.registerFailedLogin(user.id, user.failedLoginCount);
      await this.audit.recordSafely({
        action: 'auth.login',
        actorId: user?.id ?? null,
        outcome: 'FAILURE',
        metadata: { reason: 'invalid_credentials' },
      });
      throw AppError.unauthorized('INVALID_CREDENTIALS', 'Incorrect phone/email or password.');
    }

    if (user.status === 'PENDING_VERIFICATION') {
      if (user.phone) await this.otp.issue(user.phone, 'PHONE_VERIFICATION').catch(() => undefined);
      throw new AppError(
        'PHONE_NOT_VERIFIED',
        'Verify your phone number to continue. We have sent you a code.',
        HttpStatus.FORBIDDEN,
      );
    }
    if (user.status !== 'ACTIVE') throw this.inactive(user.status);

    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        failedLoginCount: 0,
        lockedUntil: null,
        ...(this.passwords.needsRehash(user.passwordHash)
          ? { passwordHash: await this.passwords.hash(input.password) }
          : {}),
      },
    });

    if (user.totpEnabledAt) {
      return { kind: 'mfa_required', mfaToken: await this.tokens.signMfaChallenge(user.id) };
    }
    return this.completeLogin(user, { mfaVerified: false });
  }

  async completeMfaLogin(mfaToken: string, code: string): Promise<LoginResult> {
    const userId = await this.tokens.verifyMfaChallenge(mfaToken);
    if (!userId)
      throw AppError.unauthorized(
        'INVALID_MFA_TOKEN',
        'Your sign-in attempt has expired. Please sign in again.',
      );
    try {
      const method = await this.mfa.verify(userId, code, { allowRecoveryCode: true });
      await this.audit.recordSafely({
        action: 'auth.mfa.verified',
        actorId: userId,
        metadata: { method },
      });
    } catch (err) {
      await this.audit.recordSafely({
        action: 'auth.mfa.verified',
        actorId: userId,
        outcome: 'FAILURE',
      });
      throw err;
    }
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      include: userWithRoles,
    });
    if (user.status !== 'ACTIVE') throw this.inactive(user.status);
    return this.completeLogin(user, { mfaVerified: true });
  }

  async refresh(refreshToken: string): Promise<IssuedTokens> {
    const { session, refreshToken: newRefresh } = await this.sessions.rotate(refreshToken);
    return this.buildTokens(session.userId, session.id, newRefresh, session.expiresAt);
  }

  async logout(principal: Principal, everywhere: boolean): Promise<void> {
    if (everywhere) await this.sessions.revokeAllForUser(principal.userId, 'LOGOUT_ALL');
    else await this.sessions.revokeFamily(principal.sessionFamilyId, 'LOGOUT');
    await this.audit.recordSafely({
      action: everywhere ? 'auth.logout_all' : 'auth.logout',
      actorId: principal.userId,
    });
  }

  async requestPasswordReset(phone: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user || user.status === 'CLOSED') return; // no enumeration
    try {
      await this.otp.issue(phone, 'PASSWORD_RESET');
    } catch (err) {
      // Throttling errors are not surfaced either, for the same reason.
      if (err instanceof AppError && err.getStatus() === (HttpStatus.TOO_MANY_REQUESTS as number))
        return;
      throw err;
    }
  }

  async resetPassword(phone: string, code: string, newPassword: string): Promise<void> {
    await this.otp.verify(phone, 'PASSWORD_RESET', code);
    const user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user) throw new AppError('INVALID_OTP', 'The code is invalid or has expired.');
    this.passwords.assertAcceptable(newPassword, user);
    const passwordHash = await this.passwords.hash(newPassword);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash, failedLoginCount: 0, lockedUntil: null, mustChangePassword: false },
      });
      await this.sessions.revokeAllForUser(user.id, 'PASSWORD_RESET', {}, tx);
      await this.audit.record(
        { action: 'auth.password_reset', actorId: user.id, entityType: 'user', entityId: user.id },
        tx,
      );
    });
  }

  async changePassword(
    principal: Principal,
    currentPassword: string,
    newPassword: string,
  ): Promise<void> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: principal.userId } });
    if (!(await this.passwords.verify(user.passwordHash, currentPassword))) {
      await this.audit.recordSafely({
        action: 'auth.password_changed',
        actorId: user.id,
        outcome: 'FAILURE',
      });
      throw AppError.unauthorized('INVALID_CREDENTIALS', 'Your current password is incorrect.');
    }
    if (currentPassword === newPassword) {
      throw AppError.validation([
        { path: 'newPassword', message: 'Choose a password you have not used here before.' },
      ]);
    }
    this.passwords.assertAcceptable(newPassword, user);
    const passwordHash = await this.passwords.hash(newPassword);
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash, mustChangePassword: false },
      });
      // Keep the current login; sign out everywhere else.
      await this.sessions.revokeAllForUser(
        user.id,
        'PASSWORD_CHANGED',
        { exceptFamilyId: principal.sessionFamilyId },
        tx,
      );
      await this.audit.record(
        {
          action: 'auth.password_changed',
          actorId: user.id,
          entityType: 'user',
          entityId: user.id,
        },
        tx,
      );
    });
  }

  private async completeLogin(
    user: {
      id: string;
      mustChangePassword: boolean;
      totpEnabledAt: Date | null;
      roles: Array<{ role: { code: string } }>;
    },
    opts: { mfaVerified: boolean },
  ): Promise<LoginResult> {
    const isStaff = user.roles.some((r) => isStaffRole(r.role.code));
    const { session, refreshToken } = await this.sessions.create(user.id, {
      isStaff,
      mfaVerified: opts.mfaVerified,
    });
    await this.prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    RequestContext.setActor(user.id);
    await this.audit.recordSafely({
      action: 'auth.login',
      actorId: user.id,
      actorType: isStaff ? 'STAFF' : 'USER',
      entityType: 'session',
      entityId: session.familyId,
      metadata: { mfa: opts.mfaVerified },
    });
    return {
      kind: 'session',
      userId: user.id,
      tokens: await this.buildTokens(user.id, session.id, refreshToken, session.expiresAt),
      mfaSetupRequired: user.roles.some((r) => requiresMfa(r.role.code)) && !user.totpEnabledAt,
      passwordChangeRequired: user.mustChangePassword,
    };
  }

  private async buildTokens(
    userId: string,
    sessionId: string,
    refreshToken: string,
    refreshExpiresAt: Date,
  ): Promise<IssuedTokens> {
    return {
      accessToken: await this.tokens.signAccessToken({ userId, sessionId }),
      refreshToken,
      csrfToken: randomToken(24),
      accessExpiresAt: new Date(Date.now() + this.tokens.accessTokenTtlSeconds * 1000),
      refreshExpiresAt,
      sessionId,
    };
  }

  private async registerFailedLogin(userId: string, previousFailures: number): Promise<void> {
    const failures = previousFailures + 1;
    const lock = failures >= this.config.get('LOGIN_MAX_FAILURES');
    await this.prisma.user.update({
      where: { id: userId },
      data: lock
        ? {
            failedLoginCount: 0,
            lockedUntil: new Date(Date.now() + this.config.get('LOGIN_LOCKOUT_MINUTES') * 60_000),
          }
        : { failedLoginCount: { increment: 1 } },
    });
    if (lock)
      await this.audit.recordSafely({
        action: 'auth.account_locked',
        actorId: userId,
        entityType: 'user',
        entityId: userId,
      });
  }

  private findByIdentifier(identifier: string) {
    if (identifier.includes('@')) {
      return this.prisma.user.findUnique({
        where: { email: identifier.trim().toLowerCase() },
        include: userWithRoles,
      });
    }
    const phone = normalizeNigerianPhone(identifier);
    return phone
      ? this.prisma.user.findUnique({ where: { phone }, include: userWithRoles })
      : Promise.resolve(null);
  }

  private inactive(status: string) {
    return new AppError(
      'ACCOUNT_INACTIVE',
      status === 'SUSPENDED'
        ? 'This account has been suspended. Contact support.'
        : 'This account is not active.',
      HttpStatus.FORBIDDEN,
    );
  }
}
