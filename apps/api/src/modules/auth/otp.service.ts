import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { EncryptionService } from '../../common/crypto/encryption.service.js';
import { randomNumericCode, safeEqual } from '../../common/crypto/tokens.js';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { OtpPurpose } from '../../generated/prisma/client.js';
import { SMS_SENDER, type SmsSender } from '../../integrations/sms/sms.port.js';

const RESEND_INTERVAL_MS = 60_000;
const MAX_PER_HOUR = 5;

const MESSAGES: Record<OtpPurpose, (code: string, platform: string, minutes: number) => string> = {
  PHONE_VERIFICATION: (c, p, m) =>
    `${c} is your ${p} verification code. It expires in ${m} minutes. Do not share it with anyone.`,
  PASSWORD_RESET: (c, p, m) =>
    `${c} is your ${p} password reset code. It expires in ${m} minutes. If you did not request this, ignore this message.`,
  LOGIN: (c, p, m) =>
    `${c} is your ${p} sign-in code. It expires in ${m} minutes. Do not share it with anyone.`,
  WALLET_CONFIRMATION: (c, p, m) =>
    `${c} is your ${p} payment confirmation code. It expires in ${m} minutes. ${p} staff will never ask for it.`,
};

/** One-time codes: HMAC-hashed at rest, short expiry, attempt-limited, resend-throttled, single use. */
@Injectable()
export class OtpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: EncryptionService,
    private readonly config: AppConfig,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
  ) {}

  async issue(destination: string, purpose: OtpPurpose): Promise<void> {
    const now = Date.now();
    const recent = await this.prisma.otpCode.findMany({
      where: { destination, purpose, createdAt: { gte: new Date(now - 3_600_000) } },
      select: { createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    if (recent[0] && now - recent[0].createdAt.getTime() < RESEND_INTERVAL_MS) {
      throw new AppError(
        'OTP_RESEND_TOO_SOON',
        'Please wait a minute before requesting another code.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (recent.length >= MAX_PER_HOUR) {
      throw new AppError(
        'OTP_LIMIT_REACHED',
        'Too many codes requested. Please try again later.',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const code = randomNumericCode(6);
    const ttl = this.config.get('OTP_TTL_SECONDS');
    await this.prisma.$transaction([
      // Only the newest code is ever valid.
      this.prisma.otpCode.updateMany({
        where: { destination, purpose, consumedAt: null },
        data: { consumedAt: new Date() },
      }),
      this.prisma.otpCode.create({
        data: {
          destination,
          purpose,
          codeHash: this.hash(destination, purpose, code),
          expiresAt: new Date(now + ttl * 1000),
        },
      }),
    ]);
    const message = MESSAGES[purpose](code, this.config.get('PLATFORM_NAME'), Math.ceil(ttl / 60));
    await this.sms.send(destination, message);
  }

  /** Throws INVALID_OTP on any failure (wrong, expired, consumed, too many attempts). */
  async verify(destination: string, purpose: OtpPurpose, code: string): Promise<void> {
    const invalid = () =>
      new AppError('INVALID_OTP', 'The code is invalid or has expired.', HttpStatus.BAD_REQUEST);
    const otp = await this.prisma.otpCode.findFirst({
      where: { destination, purpose, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp) throw invalid();

    // Count the attempt atomically before comparing, so parallel guesses cannot exceed the limit.
    const counted = await this.prisma.otpCode.updateMany({
      where: { id: otp.id, consumedAt: null, attempts: { lt: otp.maxAttempts } },
      data: { attempts: { increment: 1 } },
    });
    if (counted.count !== 1) throw invalid();

    if (!safeEqual(otp.codeHash, this.hash(destination, purpose, code))) throw invalid();

    const consumed = await this.prisma.otpCode.updateMany({
      where: { id: otp.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (consumed.count !== 1) throw invalid();
  }

  private hash(destination: string, purpose: string, code: string): string {
    return this.crypto.hmac('otp', destination, purpose, code);
  }
}
