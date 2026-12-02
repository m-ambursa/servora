import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { RequestContext } from '../../common/context/request-context.js';
import { randomToken, sha256Hex } from '../../common/crypto/tokens.js';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type { Session } from '../../generated/prisma/client.js';
import { AuditService } from '../audit/audit.service.js';

export interface IssuedSession {
  session: Session;
  /** Opaque refresh token. Only its SHA-256 hash is stored. */
  refreshToken: string;
}

/**
 * Server-side sessions with rotating refresh tokens (ADR-0004).
 * - Each refresh exchanges the token for a new one in the same family.
 * - Presenting an already-rotated token means it was stolen or replayed: the whole family is revoked.
 * - A family has an absolute lifetime fixed at login; rotation never extends it.
 */
@Injectable()
export class SessionService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
  ) {}

  async create(
    userId: string,
    opts: { isStaff: boolean; mfaVerified: boolean },
    tx?: PrismaTx,
  ): Promise<IssuedSession> {
    const refreshToken = randomToken(32);
    const ctx = RequestContext.get();
    const ttlMs = opts.isStaff
      ? this.config.get('STAFF_REFRESH_TOKEN_TTL_HOURS') * 3_600_000
      : this.config.get('REFRESH_TOKEN_TTL_DAYS') * 86_400_000;
    const session = await (tx ?? this.prisma).session.create({
      data: {
        userId,
        familyId: randomUUID(),
        refreshTokenHash: sha256Hex(refreshToken),
        mfaVerified: opts.mfaVerified,
        expiresAt: new Date(Date.now() + ttlMs),
        ip: ctx?.ip ?? null,
        userAgent: ctx?.userAgent ?? null,
      },
    });
    return { session, refreshToken };
  }

  async rotate(refreshToken: string): Promise<IssuedSession> {
    const invalid = () =>
      AppError.unauthorized(
        'INVALID_REFRESH_TOKEN',
        'Your session has expired. Please sign in again.',
      );
    const current = await this.prisma.session.findUnique({
      where: { refreshTokenHash: sha256Hex(refreshToken) },
      include: { user: { select: { status: true } } },
    });
    if (
      !current ||
      current.revokedAt ||
      current.expiresAt <= new Date() ||
      current.user.status !== 'ACTIVE'
    ) {
      throw invalid();
    }
    if (current.rotatedAt) {
      await this.revokeFamily(current.familyId, 'REFRESH_TOKEN_REUSE');
      await this.audit.recordSafely({
        action: 'auth.refresh.reuse_detected',
        actorId: current.userId,
        entityType: 'session_family',
        entityId: current.familyId,
        outcome: 'DENIED',
      });
      throw invalid();
    }

    const newToken = randomToken(32);
    const ctx = RequestContext.get();
    const next = await this.prisma.$transaction(async (tx) => {
      // Compare-and-set: only one concurrent refresh with the same token can win.
      const claimed = await tx.session.updateMany({
        where: { id: current.id, rotatedAt: null, revokedAt: null },
        data: { rotatedAt: new Date() },
      });
      if (claimed.count !== 1) return null;
      return tx.session.create({
        data: {
          userId: current.userId,
          familyId: current.familyId,
          refreshTokenHash: sha256Hex(newToken),
          mfaVerified: current.mfaVerified,
          stepUpAt: current.stepUpAt,
          expiresAt: current.expiresAt,
          ip: ctx?.ip ?? null,
          userAgent: ctx?.userAgent ?? null,
        },
      });
    });
    if (!next) {
      // Lost the race to a concurrent refresh using the same token: treat as reuse.
      await this.revokeFamily(current.familyId, 'REFRESH_TOKEN_REUSE');
      throw invalid();
    }
    return { session: next, refreshToken: newToken };
  }

  async revokeFamily(familyId: string, reason: string, tx?: PrismaTx): Promise<void> {
    await (tx ?? this.prisma).session.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  async revokeAllForUser(
    userId: string,
    reason: string,
    opts: { exceptFamilyId?: string } = {},
    tx?: PrismaTx,
  ) {
    await (tx ?? this.prisma).session.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(opts.exceptFamilyId ? { familyId: { not: opts.exceptFamilyId } } : {}),
      },
      data: { revokedAt: new Date(), revokedReason: reason },
    });
  }

  async markMfaVerified(sessionId: string): Promise<void> {
    const session = await this.prisma.session.findUniqueOrThrow({ where: { id: sessionId } });
    await this.prisma.session.updateMany({
      where: { familyId: session.familyId, revokedAt: null },
      data: { mfaVerified: true, stepUpAt: new Date() },
    });
  }

  async markSteppedUp(sessionId: string): Promise<void> {
    await this.prisma.session.update({ where: { id: sessionId }, data: { stepUpAt: new Date() } });
  }
}
