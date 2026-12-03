import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, Res } from '@nestjs/common';
import { ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  changePasswordSchema,
  loginSchema,
  mfaLoginSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  refreshSchema,
  registerSchema,
  resendOtpSchema,
  totpCodeSchema,
  requiresMfa,
  verifyPhoneSchema,
} from '@servora/shared';
import type { Request, Response } from 'express';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import {
  AllowMfaPending,
  AllowPasswordChangePending,
  CurrentUser,
  Public,
} from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { ApiZodBody, ZodPipe } from '../../common/validation/zod.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { AuditService } from '../audit/audit.service.js';
import { AuthCookies, wantsBearerTokens } from './auth-cookies.js';
import { AuthService, type IssuedTokens, type LoginResult } from './auth.service.js';
import { MfaService } from './mfa.service.js';
import { SessionService } from './session.service.js';
import { safeEqual } from '../../common/crypto/tokens.js';

const STRICT = { default: { limit: 10, ttl: 60_000 } };
const VERY_STRICT = { default: { limit: 5, ttl: 60_000 } };

@ApiTags('auth')
@ApiHeader({
  name: 'X-Auth-Mode',
  required: false,
  description: '"bearer" to receive tokens in the body instead of cookies',
})
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly mfa: MfaService,
    private readonly sessions: SessionService,
    private readonly cookies: AuthCookies,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Public()
  @Throttle(STRICT)
  @Post('register')
  @ApiOperation({ summary: 'Create a customer account; sends a phone verification code' })
  @ApiZodBody(registerSchema)
  async register(@Body(new ZodPipe(registerSchema)) body: z.output<typeof registerSchema>) {
    const { userId } = await this.auth.register(body);
    return { userId, phoneVerificationRequired: true };
  }

  @Public()
  @Throttle(STRICT)
  @Post('verify-phone')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify phone with the SMS code; signs the user in' })
  @ApiZodBody(verifyPhoneSchema)
  async verifyPhone(
    @Body(new ZodPipe(verifyPhoneSchema)) body: z.output<typeof verifyPhoneSchema>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(await this.auth.verifyPhone(body.phone, body.code), req, res);
  }

  @Public()
  @Throttle(VERY_STRICT)
  @Post('resend-verification')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiZodBody(resendOtpSchema)
  async resendVerification(
    @Body(new ZodPipe(resendOtpSchema)) body: z.output<typeof resendOtpSchema>,
  ) {
    await this.auth.resendVerification(body.phone);
    return { accepted: true };
  }

  @Public()
  @Throttle(STRICT)
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Sign in with phone/email and password' })
  @ApiZodBody(loginSchema)
  async login(
    @Body(new ZodPipe(loginSchema)) body: z.output<typeof loginSchema>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(await this.auth.login(body), req, res);
  }

  @Public()
  @Throttle(STRICT)
  @Post('mfa/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Complete sign-in with a TOTP or recovery code' })
  @ApiZodBody(mfaLoginSchema)
  async verifyMfa(
    @Body(new ZodPipe(mfaLoginSchema)) body: z.output<typeof mfaLoginSchema>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.respond(await this.auth.completeMfaLogin(body.mfaToken, body.code), req, res);
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Rotate the refresh token and obtain a new access token' })
  @ApiZodBody(refreshSchema)
  async refresh(
    @Body(new ZodPipe(refreshSchema)) body: z.output<typeof refreshSchema>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    let token = body.refreshToken;
    if (!token) {
      token = this.cookies.read(req, this.cookies.refreshName);
      // Cookie-based refresh is a state-changing request authenticated by cookie: require CSRF.
      const header = req.header('x-csrf-token');
      const csrfCookie = this.cookies.read(req, this.cookies.csrfName);
      if (token && (!header || !csrfCookie || !safeEqual(header, csrfCookie))) {
        throw new AppError(
          'CSRF_TOKEN_INVALID',
          'Missing or invalid CSRF token.',
          HttpStatus.FORBIDDEN,
        );
      }
    }
    if (!token)
      throw AppError.unauthorized(
        'INVALID_REFRESH_TOKEN',
        'Your session has expired. Please sign in again.',
      );
    try {
      // A refresh token sent in the body identifies a bearer client: answer in kind.
      return this.tokensResponse(
        await this.auth.refresh(token),
        req,
        res,
        Boolean(body.refreshToken),
      );
    } catch (err) {
      if (!body.refreshToken) this.cookies.clear(res);
      throw err;
    }
  }

  /**
   * The CSRF token for the current cookie session, so a same-origin web app can recover it after a
   * reload. Cross-origin pages cannot read the response (no CORS for credentials from other origins).
   */
  @Public()
  @Get('csrf')
  @ApiOperation({ summary: 'CSRF token for the current cookie session' })
  csrf(@Req() req: Request) {
    return { csrfToken: this.cookies.read(req, this.cookies.csrfName) ?? null };
  }

  @Post('logout')
  @AllowMfaPending()
  @AllowPasswordChangePending()
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(@CurrentUser() user: Principal, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(user, false);
    this.cookies.clear(res);
  }

  @Post('logout-all')
  @AllowMfaPending()
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Sign out of every device' })
  async logoutAll(@CurrentUser() user: Principal, @Res({ passthrough: true }) res: Response) {
    await this.auth.logout(user, true);
    this.cookies.clear(res);
  }

  @Public()
  @Throttle(VERY_STRICT)
  @Post('password/forgot')
  @HttpCode(HttpStatus.ACCEPTED)
  @ApiOperation({ summary: 'Send a password reset code (always returns 202)' })
  @ApiZodBody(passwordResetRequestSchema)
  async forgotPassword(
    @Body(new ZodPipe(passwordResetRequestSchema))
    body: z.output<typeof passwordResetRequestSchema>,
  ) {
    await this.auth.requestPasswordReset(body.phone);
    return { accepted: true };
  }

  @Public()
  @Throttle(STRICT)
  @Post('password/reset')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Reset password with the SMS code; signs out all sessions' })
  @ApiZodBody(passwordResetConfirmSchema)
  async resetPassword(
    @Body(new ZodPipe(passwordResetConfirmSchema))
    body: z.output<typeof passwordResetConfirmSchema>,
  ) {
    await this.auth.resetPassword(body.phone, body.code, body.newPassword);
  }

  @Post('password/change')
  @AllowPasswordChangePending()
  @AllowMfaPending()
  @Throttle(STRICT)
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiZodBody(changePasswordSchema)
  async changePassword(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(changePasswordSchema)) body: z.output<typeof changePasswordSchema>,
  ) {
    await this.auth.changePassword(user, body.currentPassword, body.newPassword);
  }

  @Get('me')
  @AllowMfaPending()
  @AllowPasswordChangePending()
  @ApiOperation({ summary: 'Current user, roles, permissions and pending security steps' })
  async me(@CurrentUser() principal: Principal) {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: principal.userId },
      include: { customerProfile: true },
    });
    const mfaRequired = principal.roles.some(requiresMfa);
    return {
      id: user.id,
      phone: user.phone,
      email: user.email,
      firstName: user.customerProfile?.firstName ?? null,
      lastName: user.customerProfile?.lastName ?? null,
      roles: principal.roles,
      permissions: [...principal.permissions].sort(),
      isStaff: principal.isStaff,
      mfaEnabled: Boolean(user.totpEnabledAt),
      pending: {
        passwordChange: principal.mustChangePassword,
        mfaSetup: mfaRequired && !user.totpEnabledAt,
        mfaVerification: mfaRequired && !principal.mfaVerified && Boolean(user.totpEnabledAt),
      },
    };
  }

  @Post('mfa/totp/setup')
  @AllowMfaPending()
  @Throttle(STRICT)
  @ApiOperation({ summary: 'Begin TOTP enrolment; returns the secret and otpauth URI' })
  async setupTotp(@CurrentUser() user: Principal) {
    return this.mfa.beginEnrolment(user.userId);
  }

  @Post('mfa/totp/enable')
  @AllowMfaPending()
  @Throttle(STRICT)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Confirm TOTP enrolment; returns recovery codes once' })
  @ApiZodBody(totpCodeSchema)
  async enableTotp(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(totpCodeSchema)) body: z.output<typeof totpCodeSchema>,
  ) {
    const recoveryCodes = await this.mfa.confirmEnrolment(user.userId, body.code);
    await this.sessions.markMfaVerified(user.sessionId);
    await this.audit.recordSafely({
      action: 'auth.mfa.enabled',
      actorId: user.userId,
      entityType: 'user',
      entityId: user.userId,
    });
    return { enabled: true, recoveryCodes };
  }

  @Post('step-up')
  @Throttle(STRICT)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Re-verify with TOTP before a sensitive action' })
  @ApiZodBody(totpCodeSchema)
  async stepUp(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(totpCodeSchema)) body: z.output<typeof totpCodeSchema>,
  ) {
    try {
      await this.mfa.verify(user.userId, body.code, { allowRecoveryCode: false });
    } catch (err) {
      await this.audit.recordSafely({
        action: 'auth.step_up',
        actorId: user.userId,
        outcome: 'FAILURE',
      });
      throw err;
    }
    await this.sessions.markSteppedUp(user.sessionId);
    await this.audit.recordSafely({ action: 'auth.step_up', actorId: user.userId });
    return { steppedUp: true };
  }

  private respond(result: LoginResult, req: Request, res: Response) {
    if (result.kind === 'mfa_required') return { mfaRequired: true, mfaToken: result.mfaToken };
    return {
      ...this.tokensResponse(result.tokens, req, res),
      userId: result.userId,
      pending: { mfaSetup: result.mfaSetupRequired, passwordChange: result.passwordChangeRequired },
    };
  }

  private tokensResponse(tokens: IssuedTokens, req: Request, res: Response, forceBearer = false) {
    const common = {
      accessTokenExpiresAt: tokens.accessExpiresAt.toISOString(),
      sessionExpiresAt: tokens.refreshExpiresAt.toISOString(),
    };
    if (forceBearer || wantsBearerTokens(req)) {
      return {
        ...common,
        tokenType: 'Bearer',
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
      };
    }
    this.cookies.set(res, tokens);
    return { ...common, csrfToken: tokens.csrfToken };
  }
}
