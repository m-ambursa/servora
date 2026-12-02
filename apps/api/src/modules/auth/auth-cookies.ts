import { Injectable } from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import { AppConfig } from '../../common/config/app-config.js';

export const REFRESH_COOKIE_PATH = '/api/v1/auth';

/**
 * Browser token transport (ADR-0004). Access and refresh tokens are HttpOnly cookies; the CSRF
 * token is returned in the response body and echoed in X-CSRF-Token (double-submit) on mutations.
 * In secure mode cookie names carry the __Host-/__Secure- prefixes, which browsers enforce.
 */
@Injectable()
export class AuthCookies {
  readonly accessName: string;
  readonly refreshName: string;
  readonly csrfName: string;
  private readonly secure: boolean;

  constructor(private readonly config: AppConfig) {
    this.secure = config.get('COOKIE_SECURE');
    this.accessName = this.secure ? '__Host-svr_at' : 'svr_at';
    this.refreshName = this.secure ? '__Secure-svr_rt' : 'svr_rt';
    this.csrfName = this.secure ? '__Host-svr_csrf' : 'svr_csrf';
  }

  set(
    res: Response,
    tokens: {
      accessToken: string;
      refreshToken: string;
      csrfToken: string;
      refreshExpiresAt: Date;
    },
  ) {
    const base: CookieOptions = { httpOnly: true, secure: this.secure, sameSite: 'lax', path: '/' };
    res.cookie(this.accessName, tokens.accessToken, {
      ...base,
      maxAge: this.config.get('ACCESS_TOKEN_TTL_SECONDS') * 1000,
    });
    res.cookie(this.refreshName, tokens.refreshToken, {
      ...base,
      sameSite: 'strict',
      path: REFRESH_COOKIE_PATH,
      expires: tokens.refreshExpiresAt,
    });
    res.cookie(this.csrfName, tokens.csrfToken, {
      ...base,
      sameSite: 'strict',
      expires: tokens.refreshExpiresAt,
    });
  }

  clear(res: Response) {
    const base: CookieOptions = { httpOnly: true, secure: this.secure, path: '/' };
    res.clearCookie(this.accessName, base);
    res.clearCookie(this.refreshName, { ...base, path: REFRESH_COOKIE_PATH });
    res.clearCookie(this.csrfName, base);
  }

  read(req: Request, name: string): string | undefined {
    const value = (req.cookies as Record<string, unknown> | undefined)?.[name];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  }
}

/** Clients opt into receiving tokens in the body (mobile apps, server-to-server) with this header. */
export function wantsBearerTokens(req: Request): boolean {
  return req.header('x-auth-mode')?.toLowerCase() === 'bearer';
}
