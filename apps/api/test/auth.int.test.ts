import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCustomer,
  createTestContext,
  lastOtp,
  PASSWORD,
  resetOtpThrottle,
  type TestContext,
  uniqueIp,
  uniquePhone,
} from './support/test-app.js';

let ctx: TestContext;

beforeAll(async () => {
  ctx = await createTestContext();
});
afterAll(async () => {
  await ctx.close();
});

const register = (phone: string, ip: string, extra: Record<string, unknown> = {}) =>
  ctx
    .http()
    .post('/api/v1/auth/register')
    .set('X-Forwarded-For', ip)
    .send({
      phone,
      password: PASSWORD,
      firstName: 'Ada',
      lastName: 'Obi',
      acceptTerms: true,
      ...extra,
    });

const login = (identifier: string, password: string, ip: string, bearer = true) => {
  const req = ctx.http().post('/api/v1/auth/login').set('X-Forwarded-For', ip);
  if (bearer) req.set('X-Auth-Mode', 'bearer');
  return req.send({ identifier, password });
};

describe('registration and phone verification', () => {
  it('registers, sends an OTP, verifies and signs in', async () => {
    const phone = uniquePhone();
    const ip = uniqueIp();
    const res = await register(phone, ip, { phone: `0${phone.slice(4)}` }).expect(201);
    expect(res.body).toMatchObject({ phoneVerificationRequired: true });

    const user = await ctx.prisma.user.findUniqueOrThrow({
      where: { phone },
      include: { roles: { include: { role: true } } },
    });
    expect(user.status).toBe('PENDING_VERIFICATION');
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    expect(user.roles.map((r) => r.role.code)).toEqual(['CUSTOMER']);

    // OTP is stored hashed, never in plaintext.
    const code = lastOtp(ctx, phone);
    const otpRow = await ctx.prisma.otpCode.findFirstOrThrow({ where: { destination: phone } });
    expect(otpRow.codeHash).not.toContain(code);

    const verified = await ctx
      .http()
      .post('/api/v1/auth/verify-phone')
      .set('X-Forwarded-For', ip)
      .set('X-Auth-Mode', 'bearer')
      .send({ phone, code })
      .expect(200);
    expect(verified.body.accessToken).toBeTruthy();
    expect(verified.body.refreshToken).toBeTruthy();

    const me = await ctx
      .http()
      .get('/api/v1/customers/me')
      .auth(verified.body.accessToken, { type: 'bearer' })
      .expect(200);
    expect(me.body).toMatchObject({ phone, firstName: 'Ada', phoneVerified: true });

    const audit = await ctx.prisma.auditLog.findMany({
      where: { actorId: user.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual(
      expect.arrayContaining(['auth.register', 'auth.phone_verified', 'auth.login']),
    );
  });

  it('rejects duplicate registration with a clear conflict', async () => {
    const phone = uniquePhone();
    await register(phone, uniqueIp()).expect(201);
    const res = await register(phone, uniqueIp()).expect(409);
    expect(res.body.code).toBe('ACCOUNT_EXISTS');
  });

  it('rejects unknown fields (mass assignment) and invalid input with 422 problem details', async () => {
    const res = await register(uniquePhone(), uniqueIp(), { role: 'SUPER_ADMIN' }).expect(422);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.body).toMatchObject({ code: 'VALIDATION_FAILED', status: 422 });
    expect(res.body.errors[0].message).toMatch(/Unknown field/);

    const bad = await register('12345', uniqueIp(), { password: 'short' }).expect(422);
    expect(bad.body.errors.map((e: { path: string }) => e.path).sort()).toEqual([
      'password',
      'phone',
    ]);
  });

  it('rejects common passwords', async () => {
    const res = await register(uniquePhone(), uniqueIp(), { password: 'password123' }).expect(422);
    expect(res.body.errors[0].message).toMatch(/too common/);
  });

  it('rejects wrong codes and burns the code after 5 attempts', async () => {
    const phone = uniquePhone();
    const ip = uniqueIp();
    await register(phone, ip).expect(201);
    const code = lastOtp(ctx, phone);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) {
      const r = await ctx
        .http()
        .post('/api/v1/auth/verify-phone')
        .set('X-Forwarded-For', uniqueIp())
        .send({ phone, code: wrong })
        .expect(400);
      expect(r.body.code).toBe('INVALID_OTP');
    }
    // Even the correct code no longer works.
    await ctx
      .http()
      .post('/api/v1/auth/verify-phone')
      .set('X-Forwarded-For', uniqueIp())
      .send({ phone, code })
      .expect(400);
  });

  it('throttles OTP resends per destination', async () => {
    const phone = uniquePhone();
    await register(phone, uniqueIp()).expect(201);
    const res = await ctx
      .http()
      .post('/api/v1/auth/resend-verification')
      .set('X-Forwarded-For', uniqueIp())
      .send({ phone })
      .expect(429);
    expect(res.body.code).toBe('OTP_RESEND_TOO_SOON');
  });

  it('does not allow sign-in before phone verification', async () => {
    const phone = uniquePhone();
    await register(phone, uniqueIp()).expect(201);
    await resetOtpThrottle(ctx, phone);
    const res = await login(phone, PASSWORD, uniqueIp()).expect(403);
    expect(res.body.code).toBe('PHONE_NOT_VERIFIED');
  });
});

describe('login and lockout', () => {
  it('accepts any Nigerian phone format and rejects wrong passwords generically', async () => {
    const c = await createCustomer(ctx);
    await login(`0${c.phone.slice(4)}`, PASSWORD, uniqueIp()).expect(200);
    const bad = await login(c.phone, 'wrong-password', uniqueIp()).expect(401);
    const unknown = await login(uniquePhone(), 'wrong-password', uniqueIp()).expect(401);
    expect(bad.body.code).toBe('INVALID_CREDENTIALS');
    expect(unknown.body.detail).toBe(bad.body.detail);
  });

  it('locks the account after repeated failures, even with the correct password', async () => {
    const c = await createCustomer(ctx);
    for (let i = 0; i < 5; i++) await login(c.phone, 'wrong-password', uniqueIp()).expect(401);
    const locked = await login(c.phone, PASSWORD, uniqueIp()).expect(423);
    expect(locked.body.code).toBe('ACCOUNT_LOCKED');
    const audit = await ctx.prisma.auditLog.count({
      where: { actorId: c.userId, action: 'auth.account_locked' },
    });
    expect(audit).toBe(1);
  });

  it('rate-limits login attempts per client IP', async () => {
    const ip = uniqueIp();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++)
      statuses.push((await login(uniquePhone(), 'whatever-pass', ip)).status);
    expect(statuses.slice(0, 10).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);
  });
});

describe('sessions and refresh tokens', () => {
  it('rotates refresh tokens and revokes the family when an old token is replayed', async () => {
    const c = await createCustomer(ctx);
    const first = await ctx
      .http()
      .post('/api/v1/auth/refresh')
      .set('X-Forwarded-For', c.ip)
      .send({ refreshToken: c.refreshToken })
      .expect(200);
    expect(first.body.refreshToken).not.toBe(c.refreshToken);
    await ctx
      .http()
      .get('/api/v1/auth/me')
      .auth(first.body.accessToken, { type: 'bearer' })
      .expect(200);

    // Replay of the rotated token = theft signal → whole family revoked.
    const replay = await ctx
      .http()
      .post('/api/v1/auth/refresh')
      .set('X-Forwarded-For', c.ip)
      .send({ refreshToken: c.refreshToken })
      .expect(401);
    expect(replay.body.code).toBe('INVALID_REFRESH_TOKEN');
    await ctx
      .http()
      .get('/api/v1/auth/me')
      .auth(first.body.accessToken, { type: 'bearer' })
      .expect(401);
    await ctx
      .http()
      .post('/api/v1/auth/refresh')
      .set('X-Forwarded-For', c.ip)
      .send({ refreshToken: first.body.refreshToken })
      .expect(401);
    expect(
      await ctx.prisma.auditLog.count({
        where: { actorId: c.userId, action: 'auth.refresh.reuse_detected' },
      }),
    ).toBe(1);
  });

  it('allows only one of two concurrent refreshes with the same token', async () => {
    const c = await createCustomer(ctx);
    const results = await Promise.all(
      [0, 1].map(() =>
        ctx
          .http()
          .post('/api/v1/auth/refresh')
          .set('X-Forwarded-For', c.ip)
          .send({ refreshToken: c.refreshToken }),
      ),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 401]);
  });

  it('revokes the session on logout immediately', async () => {
    const c = await createCustomer(ctx);
    await ctx
      .http()
      .post('/api/v1/auth/logout')
      .auth(c.accessToken, { type: 'bearer' })
      .expect(204);
    const res = await ctx
      .http()
      .get('/api/v1/auth/me')
      .auth(c.accessToken, { type: 'bearer' })
      .expect(401);
    expect(res.body.code).toBe('SESSION_INVALID');
  });

  it('rejects tampered or foreign access tokens', async () => {
    const c = await createCustomer(ctx);
    const [h, p] = c.accessToken.split('.');
    await ctx
      .http()
      .get('/api/v1/auth/me')
      .auth(`${h}.${p}.invalidsignature`, { type: 'bearer' })
      .expect(401);
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url')}.${p}.`;
    await ctx.http().get('/api/v1/auth/me').auth(unsigned, { type: 'bearer' }).expect(401);
  });
});

describe('browser cookie mode and CSRF', () => {
  it('sets HttpOnly cookies, requires a CSRF token for mutations, and refreshes via cookie', async () => {
    const c = await createCustomer(ctx);
    const agent = (await import('supertest')).default.agent(ctx.app.getHttpServer());
    const res = await agent
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', uniqueIp())
      .send({ identifier: c.phone, password: PASSWORD })
      .expect(200);
    expect(res.body.accessToken).toBeUndefined();
    expect(res.body.csrfToken).toBeTruthy();
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(cookies.find((h) => h.startsWith('svr_at='))).toMatch(/HttpOnly/);
    expect(cookies.find((h) => h.startsWith('svr_rt='))).toMatch(
      /Path=\/api\/v1\/auth.*HttpOnly.*SameSite=Strict/,
    );

    await agent.get('/api/v1/customers/me').expect(200);
    const noCsrf = await agent
      .patch('/api/v1/customers/me')
      .send({ firstName: 'Chioma' })
      .expect(403);
    expect(noCsrf.body.code).toBe('CSRF_TOKEN_INVALID');
    await agent
      .patch('/api/v1/customers/me')
      .set('X-CSRF-Token', 'forged')
      .send({ firstName: 'Chioma' })
      .expect(403);
    const ok = await agent
      .patch('/api/v1/customers/me')
      .set('X-CSRF-Token', res.body.csrfToken)
      .send({ firstName: 'Chioma' })
      .expect(200);
    expect(ok.body.firstName).toBe('Chioma');

    await agent.post('/api/v1/auth/refresh').send({}).expect(403);
    const refreshed = await agent
      .post('/api/v1/auth/refresh')
      .set('X-CSRF-Token', res.body.csrfToken)
      .send({})
      .expect(200);
    expect(refreshed.body.csrfToken).toBeTruthy();
    await agent.get('/api/v1/customers/me').expect(200);
  });
});

describe('password reset', () => {
  it('always accepts reset requests (no account enumeration)', async () => {
    await ctx
      .http()
      .post('/api/v1/auth/password/forgot')
      .set('X-Forwarded-For', uniqueIp())
      .send({ phone: uniquePhone() })
      .expect(202);
  });

  it('resets the password and signs out all sessions', async () => {
    const c = await createCustomer(ctx);
    await ctx
      .http()
      .post('/api/v1/auth/password/forgot')
      .set('X-Forwarded-For', uniqueIp())
      .send({ phone: c.phone })
      .expect(202);
    const code = lastOtp(ctx, c.phone);
    await ctx
      .http()
      .post('/api/v1/auth/password/reset')
      .set('X-Forwarded-For', uniqueIp())
      .send({ phone: c.phone, code, newPassword: 'A-brand-new-passphrase' })
      .expect(204);
    await ctx.http().get('/api/v1/auth/me').auth(c.accessToken, { type: 'bearer' }).expect(401);
    await login(c.phone, PASSWORD, uniqueIp()).expect(401);
    await login(c.phone, 'A-brand-new-passphrase', uniqueIp()).expect(200);
  });
});

describe('platform behaviour', () => {
  it('returns problem details for malformed JSON and unknown routes, and echoes request ids', async () => {
    const bad = await ctx
      .http()
      .post('/api/v1/auth/login')
      .set('Content-Type', 'application/json')
      .set('X-Request-Id', 'test-correlation-123')
      .send('{"identifier":')
      .expect(400);
    expect(bad.body).toMatchObject({ code: 'BAD_REQUEST', correlationId: 'test-correlation-123' });
    expect(bad.headers['x-request-id']).toBe('test-correlation-123');
    const missing = await ctx.http().get('/api/v1/nope').expect(404);
    expect(missing.body.code).toBe('NOT_FOUND');
  });

  it('reports readiness of dependencies', async () => {
    const res = await ctx.http().get('/api/v1/health/ready').expect(200);
    expect(res.body).toEqual({ status: 'ok', checks: { database: 'up', redis: 'up' } });
  });
});
