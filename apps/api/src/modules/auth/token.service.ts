import { Injectable } from '@nestjs/common';
import { decodeProtectedHeader, jwtVerify, SignJWT } from 'jose';
import { AppConfig } from '../../common/config/app-config.js';
import { randomToken } from '../../common/crypto/tokens.js';

const ALG = 'HS512';
const ACCESS_AUDIENCE = 'servora-api';
const MFA_AUDIENCE = 'servora-mfa';
const MFA_CHALLENGE_TTL_SECONDS = 300;

export interface AccessClaims {
  userId: string;
  sessionId: string;
}

/**
 * Signs and verifies JWTs. The algorithm is pinned (no `alg` negotiation), every token carries a
 * `kid`, and a previous key can be configured so keys rotate without logging everyone out.
 */
@Injectable()
export class TokenService {
  private readonly keys = new Map<string, Uint8Array>();
  private readonly activeKid: string;
  private readonly issuer: string;
  private readonly accessTtl: number;

  constructor(config: AppConfig) {
    this.activeKid = config.get('JWT_ACCESS_KEY_ID');
    this.issuer = config.get('JWT_ISSUER');
    this.accessTtl = config.get('ACCESS_TOKEN_TTL_SECONDS');
    this.keys.set(this.activeKid, new TextEncoder().encode(config.get('JWT_ACCESS_SECRET')));
    const prevSecret = config.get('JWT_ACCESS_PREVIOUS_SECRET');
    const prevKid = config.get('JWT_ACCESS_PREVIOUS_KEY_ID');
    if (prevSecret && prevKid && prevKid !== this.activeKid) {
      this.keys.set(prevKid, new TextEncoder().encode(prevSecret));
    }
  }

  get accessTokenTtlSeconds(): number {
    return this.accessTtl;
  }

  signAccessToken(claims: AccessClaims): Promise<string> {
    return this.sign({ sid: claims.sessionId }, claims.userId, ACCESS_AUDIENCE, this.accessTtl);
  }

  async verifyAccessToken(token: string): Promise<AccessClaims | null> {
    const payload = await this.verify(token, ACCESS_AUDIENCE);
    if (!payload || typeof payload.sid !== 'string' || typeof payload.sub !== 'string') return null;
    return { userId: payload.sub, sessionId: payload.sid };
  }

  /** Short-lived proof that the password step succeeded; exchanged for a session after TOTP. */
  signMfaChallenge(userId: string): Promise<string> {
    return this.sign({}, userId, MFA_AUDIENCE, MFA_CHALLENGE_TTL_SECONDS);
  }

  async verifyMfaChallenge(token: string): Promise<string | null> {
    const payload = await this.verify(token, MFA_AUDIENCE);
    return typeof payload?.sub === 'string' ? payload.sub : null;
  }

  private sign(claims: Record<string, unknown>, subject: string, audience: string, ttl: number) {
    return new SignJWT(claims)
      .setProtectedHeader({ alg: ALG, kid: this.activeKid, typ: 'JWT' })
      .setSubject(subject)
      .setIssuer(this.issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setJti(randomToken(16))
      .setExpirationTime(`${ttl}s`)
      .sign(this.keys.get(this.activeKid)!);
  }

  private async verify(token: string, audience: string) {
    try {
      const { kid } = decodeProtectedHeader(token);
      const key = kid ? this.keys.get(kid) : undefined;
      if (!key) return null;
      const { payload } = await jwtVerify(token, key, {
        algorithms: [ALG],
        issuer: this.issuer,
        audience,
        clockTolerance: 5,
      });
      return payload;
    } catch {
      return null;
    }
  }
}
