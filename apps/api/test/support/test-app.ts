import { expect } from 'vitest';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { RoleCode } from '@servora/shared';
import * as argon2 from 'argon2';
import type { Redis } from 'ioredis';
import request from 'supertest';
import { createApp } from '../../src/app.factory.js';
import { EncryptionService } from '../../src/common/crypto/encryption.service.js';
import { generateTotpSecret, totp } from '../../src/common/crypto/totp.js';
import { PrismaService } from '../../src/common/prisma/prisma.service.js';
import { REDIS } from '../../src/common/redis/redis.module.js';
import type { MockSmsSender } from '../../src/integrations/sms/mock-sms.sender.js';
import { SMS_SENDER } from '../../src/integrations/sms/sms.port.js';

export const PASSWORD = 'Tr0ub4dor&3-horse';

let phoneCounter = 0;
let ipCounter = 0;

/** Unique valid Nigerian number per call (0803 + 7 digits). */
export function uniquePhone(): string {
  phoneCounter += 1;
  const n = (process.pid * 1000 + phoneCounter) % 10_000_000;
  return `+234803${n.toString().padStart(7, '0')}`;
}

/** Distinct client IP per test so per-IP rate limits do not bleed between tests (trust proxy = 1). */
export function uniqueIp(): string {
  ipCounter += 1;
  return `10.${(ipCounter >> 16) & 255}.${(ipCounter >> 8) & 255}.${ipCounter & 255}`;
}

export interface TestContext {
  app: NestExpressApplication;
  prisma: PrismaService;
  redis: Redis;
  sms: MockSmsSender;
  crypto: EncryptionService;
  http: () => ReturnType<typeof request>;
  close: () => Promise<void>;
}

export async function createTestContext(
  overrides: Parameters<typeof createApp>[0] = {},
): Promise<TestContext> {
  const app = await createApp(overrides);
  await app.init();
  return {
    app,
    prisma: app.get(PrismaService),
    redis: app.get<Redis>(REDIS),
    sms: app.get<MockSmsSender>(SMS_SENDER),
    crypto: app.get(EncryptionService),
    http: () => request(app.getHttpServer()),
    close: () => app.close(),
  };
}

export function lastOtp(ctx: TestContext, phone: string): string {
  const message = ctx.sms.lastTo(phone);
  const code = message?.match(/\b(\d{6})\b/)?.[1];
  if (!code) throw new Error(`No OTP sent to ${phone}`);
  return code;
}

/** Clears per-destination OTP history so tests can request codes back-to-back. */
export async function resetOtpThrottle(ctx: TestContext, phone: string) {
  await ctx.prisma.otpCode.deleteMany({ where: { destination: phone } });
}

/** Registers, verifies and returns bearer tokens for a fresh customer. */
export async function createCustomer(ctx: TestContext) {
  const phone = uniquePhone();
  const ip = uniqueIp();
  await ctx
    .http()
    .post('/api/v1/auth/register')
    .set('X-Forwarded-For', ip)
    .send({ phone, password: PASSWORD, firstName: 'Ada', lastName: 'Obi', acceptTerms: true })
    .expect(201);
  const res = await ctx
    .http()
    .post('/api/v1/auth/verify-phone')
    .set('X-Forwarded-For', ip)
    .set('X-Auth-Mode', 'bearer')
    .send({ phone, code: lastOtp(ctx, phone) })
    .expect(200);
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { phone } });
  return {
    phone,
    ip,
    userId: user.id,
    accessToken: res.body.accessToken as string,
    refreshToken: res.body.refreshToken as string,
  };
}

/**
 * Inserts a staff user directly (bypassing the admin API) with TOTP already enrolled,
 * then signs in through the real login + MFA flow.
 */
export async function createStaff(
  ctx: TestContext,
  roles: RoleCode[],
  opts: { withMfa?: boolean } = {},
) {
  const withMfa = opts.withMfa ?? true;
  const email = `staff-${uniquePhone().slice(-7)}-${roles.join('-').toLowerCase()}@servora.test`;
  const secret = generateTotpSecret();
  const roleRows = await ctx.prisma.role.findMany({ where: { code: { in: roles } } });
  const user = await ctx.prisma.user.create({
    data: {
      email,
      passwordHash: await argon2.hash(PASSWORD, { type: argon2.argon2id }),
      status: 'ACTIVE',
      roles: { create: roleRows.map((r) => ({ roleId: r.id })) },
      customerProfile: { create: { firstName: 'Staff', lastName: roles.join(' ') } },
    },
  });
  if (withMfa) {
    await ctx.prisma.user.update({
      where: { id: user.id },
      data: {
        totpSecretEnc: ctx.crypto.encrypt(secret, `totp:${user.id}`),
        totpEnabledAt: new Date(),
      },
    });
  }
  const ip = uniqueIp();
  const login = await ctx
    .http()
    .post('/api/v1/auth/login')
    .set('X-Forwarded-For', ip)
    .set('X-Auth-Mode', 'bearer')
    .send({ identifier: email, password: PASSWORD })
    .expect(200);

  let accessToken: string = login.body.accessToken;
  if (withMfa) {
    expect(login.body.mfaRequired).toBe(true);
    const mfa = await ctx
      .http()
      .post('/api/v1/auth/mfa/verify')
      .set('X-Forwarded-For', ip)
      .set('X-Auth-Mode', 'bearer')
      .send({ mfaToken: login.body.mfaToken, code: await freshTotp(ctx, user.id, secret) })
      .expect(200);
    accessToken = mfa.body.accessToken;
  }
  return { userId: user.id, email, secret, ip, accessToken };
}

/** Current TOTP code, clearing the replay-protection marker so tests can reuse a time step. */
export async function freshTotp(ctx: TestContext, userId: string, secret: string): Promise<string> {
  const keys = await ctx.redis.keys(`${process.env.REDIS_KEY_PREFIX}totp:used:${userId}:*`);
  const prefix = process.env.REDIS_KEY_PREFIX ?? '';
  for (const k of keys) await ctx.redis.del(k.slice(prefix.length));
  return totp(secret);
}

export async function stepUp(
  ctx: TestContext,
  staff: { userId: string; secret: string; accessToken: string; ip: string },
) {
  await ctx
    .http()
    .post('/api/v1/auth/step-up')
    .set('X-Forwarded-For', staff.ip)
    .auth(staff.accessToken, { type: 'bearer' })
    .send({ code: await freshTotp(ctx, staff.userId, staff.secret) })
    .expect(200);
}
