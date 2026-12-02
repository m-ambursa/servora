import { HttpStatus, Injectable } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { AppConfig } from '../../common/config/app-config.js';
import { EncryptionService } from '../../common/crypto/encryption.service.js';
import { randomToken, sha256Hex } from '../../common/crypto/tokens.js';
import { generateTotpSecret, totpUri, verifyTotp } from '../../common/crypto/totp.js';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { InjectRedis } from '../../common/redis/redis.module.js';

const RECOVERY_CODE_COUNT = 10;

/** TOTP two-factor authentication for staff (mandatory) and, later, optionally for customers. */
@Injectable()
export class MfaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: EncryptionService,
    private readonly config: AppConfig,
    @InjectRedis() private readonly redis: Redis,
  ) {}

  /** Starts (or restarts) enrolment. The secret is stored encrypted but not active until confirmed. */
  async beginEnrolment(userId: string): Promise<{ secret: string; otpauthUri: string }> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.totpEnabledAt) {
      throw AppError.conflict(
        'MFA_ALREADY_ENABLED',
        'Two-factor authentication is already enabled.',
      );
    }
    const secret = generateTotpSecret();
    await this.prisma.user.update({
      where: { id: userId },
      data: { totpSecretEnc: this.crypto.encrypt(secret, `totp:${userId}`) },
    });
    const account = user.email ?? user.phone ?? userId;
    return { secret, otpauthUri: totpUri(secret, account, this.config.get('PLATFORM_NAME')) };
  }

  /** Confirms enrolment with a valid code; returns one-time recovery codes (shown once). */
  async confirmEnrolment(userId: string, code: string): Promise<string[]> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.totpEnabledAt) {
      throw AppError.conflict(
        'MFA_ALREADY_ENABLED',
        'Two-factor authentication is already enabled.',
      );
    }
    if (!user.totpSecretEnc) {
      throw new AppError(
        'MFA_NOT_STARTED',
        'Start two-factor setup first.',
        HttpStatus.BAD_REQUEST,
      );
    }
    await this.assertTotp(userId, user.totpSecretEnc, code);
    const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () =>
      formatRecoveryCode(randomToken(8)),
    );
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        totpEnabledAt: new Date(),
        totpRecoveryCodes: recoveryCodes.map((c) => sha256Hex(normalize(c))),
      },
    });
    return recoveryCodes;
  }

  /** Verifies a TOTP code or consumes a recovery code. Throws INVALID_MFA_CODE on failure. */
  async verify(
    userId: string,
    code: string,
    opts: { allowRecoveryCode: boolean },
  ): Promise<'totp' | 'recovery'> {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    if (!user.totpEnabledAt || !user.totpSecretEnc) {
      throw new AppError(
        'MFA_NOT_ENABLED',
        'Two-factor authentication is not enabled.',
        HttpStatus.BAD_REQUEST,
      );
    }
    if (/^\d{6}$/.test(code)) {
      await this.assertTotp(userId, user.totpSecretEnc, code);
      return 'totp';
    }
    if (opts.allowRecoveryCode) {
      const hash = sha256Hex(normalize(code));
      if (user.totpRecoveryCodes.includes(hash)) {
        // Optimistic concurrency: only succeeds if the code list is unchanged since we read it.
        const updated = await this.prisma.user.updateMany({
          where: { id: userId, totpRecoveryCodes: { equals: user.totpRecoveryCodes } },
          data: { totpRecoveryCodes: user.totpRecoveryCodes.filter((h) => h !== hash) },
        });
        if (updated.count === 1) return 'recovery';
      }
    }
    throw invalidCode();
  }

  private async assertTotp(userId: string, secretEnc: string, code: string): Promise<void> {
    const secret = this.crypto.decrypt(secretEnc, `totp:${userId}`);
    const step = verifyTotp(secret, code);
    if (step === null) throw invalidCode();
    // Replay protection: each time step can be used once per user.
    const fresh = await this.redis.set(`totp:used:${userId}:${step}`, '1', 'EX', 120, 'NX');
    if (fresh !== 'OK') throw invalidCode();
  }
}

function invalidCode() {
  return new AppError(
    'INVALID_MFA_CODE',
    'The authentication code is invalid.',
    HttpStatus.UNAUTHORIZED,
  );
}

function normalize(code: string): string {
  return code
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function formatRecoveryCode(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .padEnd(10, '0')
    .slice(0, 10);
  return `${clean.slice(0, 5)}-${clean.slice(5)}`;
}
