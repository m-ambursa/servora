import { totp } from '../src/common/crypto/totp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createCustomer,
  createStaff,
  createTestContext,
  freshTotp,
  PASSWORD,
  stepUp,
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

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

describe('critical scenario 9: unauthorised administrator actions', () => {
  it('denies customers access to admin endpoints and audits the attempt', async () => {
    const c = await createCustomer(ctx);
    const res = await ctx.http().get('/api/v1/admin/users').set(bearer(c.accessToken)).expect(403);
    expect(res.body.code).toBe('FORBIDDEN');
    const denial = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { actorId: c.userId, action: 'authz.denied' },
    });
    expect(denial.outcome).toBe('DENIED');
    expect(denial.metadata).toMatchObject({ method: 'GET', missing: ['users:read'] });
  });

  it('denies staff actions outside their role (support cannot change roles or create staff)', async () => {
    const support = await createStaff(ctx, ['SUPPORT']);
    const target = await createCustomer(ctx);
    await ctx
      .http()
      .put(`/api/v1/admin/users/${target.userId}/roles`)
      .set(bearer(support.accessToken))
      .send({ roles: ['SUPER_ADMIN'], reason: 'privilege escalation attempt' })
      .expect(403);
    await ctx
      .http()
      .post('/api/v1/admin/staff')
      .set(bearer(support.accessToken))
      .send({ email: 'x@servora.test', firstName: 'X', lastName: 'Y', roles: ['SUPER_ADMIN'] })
      .expect(403);
    const roles = await ctx.prisma.userRole.findMany({
      where: { userId: target.userId },
      include: { role: true },
    });
    expect(roles.map((r) => r.role.code)).toEqual(['CUSTOMER']);
    expect(
      await ctx.prisma.auditLog.count({
        where: { actorId: support.userId, action: 'authz.denied' },
      }),
    ).toBe(2);
  });

  it('prevents a non-super-admin with roles:manage from granting SUPER_ADMIN', async () => {
    // A custom role holding roles:manage but not SUPER_ADMIN.
    const perm = await ctx.prisma.permission.findUniqueOrThrow({ where: { code: 'roles:manage' } });
    await ctx.prisma.role.create({
      data: {
        code: 'ROLE_MANAGER_TEST',
        name: 'Role manager',
        isStaff: true,
        isSystem: false,
        permissions: { create: { permissionId: perm.id } },
      },
    });
    const manager = await createStaff(ctx, ['OPERATIONS_ADMIN', 'ROLE_MANAGER_TEST' as never]);
    const target = await createCustomer(ctx);
    await stepUp(ctx, manager);
    const res = await ctx
      .http()
      .put(`/api/v1/admin/users/${target.userId}/roles`)
      .set(bearer(manager.accessToken))
      .send({ roles: ['SUPER_ADMIN'], reason: 'should not be allowed' })
      .expect(403);
    expect(res.body.code).toBe('SUPER_ADMIN_ONLY');
  });

  it('blocks finance admins from suspending users (missing customers:manage)', async () => {
    const finance = await createStaff(ctx, ['FINANCE_ADMIN']);
    const target = await createCustomer(ctx);
    await ctx
      .http()
      .post(`/api/v1/admin/users/${target.userId}/suspend`)
      .set(bearer(finance.accessToken))
      .send({ reason: 'not allowed' })
      .expect(403);
  });
});

describe('staff two-factor authentication', () => {
  it('requires MFA before staff can use admin endpoints', async () => {
    const support = await createStaff(ctx, ['SUPPORT'], { withMfa: false });
    const res = await ctx
      .http()
      .get('/api/v1/admin/users')
      .set(bearer(support.accessToken))
      .expect(403);
    expect(res.body.code).toBe('MFA_REQUIRED');
    const me = await ctx.http().get('/api/v1/auth/me').set(bearer(support.accessToken)).expect(200);
    expect(me.body.pending).toMatchObject({ mfaSetup: true });
  });

  it('enrols TOTP, returns recovery codes once, then grants access', async () => {
    const ops = await createStaff(ctx, ['OPERATIONS_ADMIN'], { withMfa: false });
    const setup = await ctx
      .http()
      .post('/api/v1/auth/mfa/totp/setup')
      .set(bearer(ops.accessToken))
      .expect(201);
    expect(setup.body.otpauthUri).toMatch(/^otpauth:\/\/totp\/Servora/);
    const stored = await ctx.prisma.user.findUniqueOrThrow({ where: { id: ops.userId } });
    expect(stored.totpSecretEnc).not.toContain(setup.body.secret); // encrypted at rest

    await ctx
      .http()
      .post('/api/v1/auth/mfa/totp/enable')
      .set(bearer(ops.accessToken))
      .send({ code: '000000' })
      .expect(401);
    const enabled = await ctx
      .http()
      .post('/api/v1/auth/mfa/totp/enable')
      .set(bearer(ops.accessToken))
      .send({ code: totp(setup.body.secret) })
      .expect(200);
    expect(enabled.body.recoveryCodes).toHaveLength(10);
    await ctx.http().get('/api/v1/admin/users').set(bearer(ops.accessToken)).expect(403); // ops lacks users:read
    const me = await ctx.http().get('/api/v1/auth/me').set(bearer(ops.accessToken)).expect(200);
    expect(me.body).toMatchObject({
      mfaEnabled: true,
      pending: { mfaSetup: false, mfaVerification: false },
    });

    // Recovery code works once for sign-in.
    const login = await ctx
      .http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', uniqueIp())
      .set('X-Auth-Mode', 'bearer')
      .send({ identifier: ops.email, password: PASSWORD })
      .expect(200);
    const recovery = enabled.body.recoveryCodes[0];
    await ctx
      .http()
      .post('/api/v1/auth/mfa/verify')
      .set('X-Auth-Mode', 'bearer')
      .send({ mfaToken: login.body.mfaToken, code: recovery })
      .expect(200);
    await ctx
      .http()
      .post('/api/v1/auth/mfa/verify')
      .set('X-Auth-Mode', 'bearer')
      .send({ mfaToken: login.body.mfaToken, code: recovery })
      .expect(401);
  });

  it('rejects a replayed TOTP code within the same time step', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    const code = await freshTotp(ctx, admin.userId, admin.secret);
    await ctx
      .http()
      .post('/api/v1/auth/step-up')
      .set(bearer(admin.accessToken))
      .send({ code })
      .expect(200);
    const replay = await ctx
      .http()
      .post('/api/v1/auth/step-up')
      .set(bearer(admin.accessToken))
      .send({ code })
      .expect(401);
    expect(replay.body.code).toBe('INVALID_MFA_CODE');
  });
});

describe('bootstrap super admin first sign-in', () => {
  it('forces password change, then TOTP enrolment, before any admin access', async () => {
    const role = await ctx.prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
    const argon2 = await import('argon2');
    const email = 'bootstrap@servora.test';
    await ctx.prisma.user.create({
      data: {
        email,
        passwordHash: await argon2.hash('Initial-Bootstrap-Pass', { type: argon2.argon2id }),
        status: 'ACTIVE',
        mustChangePassword: true,
        roles: { create: { roleId: role.id } },
      },
    });
    const login = await ctx
      .http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', uniqueIp())
      .set('X-Auth-Mode', 'bearer')
      .send({ identifier: email, password: 'Initial-Bootstrap-Pass' })
      .expect(200);
    expect(login.body.pending).toEqual({ mfaSetup: true, passwordChange: true });
    const token = login.body.accessToken;

    const blocked = await ctx.http().get('/api/v1/admin/users').set(bearer(token)).expect(403);
    expect(blocked.body.code).toBe('PASSWORD_CHANGE_REQUIRED');
    // TOTP setup is not allowed until the password is changed.
    await ctx.http().post('/api/v1/auth/mfa/totp/setup').set(bearer(token)).expect(403);

    await ctx
      .http()
      .post('/api/v1/auth/password/change')
      .set(bearer(token))
      .send({ currentPassword: 'Initial-Bootstrap-Pass', newPassword: 'A-much-better-passphrase' })
      .expect(204);
    const mfaBlocked = await ctx.http().get('/api/v1/admin/users').set(bearer(token)).expect(403);
    expect(mfaBlocked.body.code).toBe('MFA_REQUIRED');

    const setup = await ctx
      .http()
      .post('/api/v1/auth/mfa/totp/setup')
      .set(bearer(token))
      .expect(201);
    await ctx
      .http()
      .post('/api/v1/auth/mfa/totp/enable')
      .set(bearer(token))
      .send({ code: totp(setup.body.secret) })
      .expect(200);
    await ctx.http().get('/api/v1/admin/users').set(bearer(token)).expect(200);
  });
});

describe('admin user management', () => {
  it('requires step-up for creating staff, then creates a staff account that must change password', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    // Make sure no recent step-up exists on this session, so the requirement is exercised.
    await ctx.prisma.session.updateMany({
      where: { userId: admin.userId },
      data: { stepUpAt: new Date(Date.now() - 10 * 60_000) },
    });
    const body = {
      email: 'new.support@servora.test',
      firstName: 'Ngozi',
      lastName: 'Eze',
      roles: ['SUPPORT'],
    };
    const noStepUp = await ctx
      .http()
      .post('/api/v1/admin/staff')
      .set(bearer(admin.accessToken))
      .send(body)
      .expect(403);
    expect(noStepUp.body.code).toBe('STEP_UP_REQUIRED');

    await stepUp(ctx, admin);
    const created = await ctx
      .http()
      .post('/api/v1/admin/staff')
      .set(bearer(admin.accessToken))
      .send(body)
      .expect(201);
    expect(created.body.user).toMatchObject({
      email: 'new.support@servora.test',
      roles: ['SUPPORT'],
      status: 'ACTIVE',
    });
    expect(created.body.temporaryPassword).toBeTruthy();

    const login = await ctx
      .http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', uniqueIp())
      .set('X-Auth-Mode', 'bearer')
      .send({ identifier: body.email, password: created.body.temporaryPassword })
      .expect(200);
    expect(login.body.pending).toEqual({ mfaSetup: true, passwordChange: true });

    const nonStaffRole = await ctx
      .http()
      .post('/api/v1/admin/staff')
      .set(bearer(admin.accessToken))
      .send({ ...body, email: 'x2@servora.test', roles: ['CUSTOMER'] })
      .expect(422);
    expect(nonStaffRole.body.code).toBe('VALIDATION_FAILED');
  });

  it('changes roles with step-up, revokes the target sessions and audits before/after', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    const target = await createCustomer(ctx);
    await stepUp(ctx, admin);
    const res = await ctx
      .http()
      .put(`/api/v1/admin/users/${target.userId}/roles`)
      .set(bearer(admin.accessToken))
      .send({ roles: ['CUSTOMER', 'AGENT'], reason: 'Approved as reseller' })
      .expect(200);
    expect(res.body.roles).toEqual(['AGENT', 'CUSTOMER']);
    await ctx.http().get('/api/v1/auth/me').set(bearer(target.accessToken)).expect(401);
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({
      where: { action: 'admin.roles_changed', entityId: target.userId },
    });
    expect(audit).toMatchObject({
      actorId: admin.userId,
      before: { roles: ['CUSTOMER'] },
      after: { roles: ['AGENT', 'CUSTOMER'] },
    });
  });

  it('prevents admins from changing their own roles', async () => {
    // Combined with "only super admins can remove SUPER_ADMIN", this means at least one super admin
    // always remains; AdminUsersService also re-checks that invariant inside the transaction.
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    await stepUp(ctx, admin);
    const self = await ctx
      .http()
      .put(`/api/v1/admin/users/${admin.userId}/roles`)
      .set(bearer(admin.accessToken))
      .send({ roles: ['SUPPORT'], reason: 'self demotion' })
      .expect(403);
    expect(self.body.code).toBe('SELF_ROLE_CHANGE');
    const self2 = await ctx
      .http()
      .post(`/api/v1/admin/users/${admin.userId}/suspend`)
      .set(bearer(admin.accessToken))
      .send({ reason: 'self suspension' })
      .expect(403);
    expect(self2.body.code).toBe('SELF_STATUS_CHANGE');
  });

  it('suspends a customer, revoking access immediately', async () => {
    const support = await createStaff(ctx, ['SUPER_ADMIN']);
    const target = await createCustomer(ctx);
    await stepUp(ctx, support);
    await ctx
      .http()
      .post(`/api/v1/admin/users/${target.userId}/suspend`)
      .set(bearer(support.accessToken))
      .send({ reason: 'Fraud investigation' })
      .expect(200);
    await ctx.http().get('/api/v1/customers/me').set(bearer(target.accessToken)).expect(401);
    const relogin = await ctx
      .http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', uniqueIp())
      .set('X-Auth-Mode', 'bearer')
      .send({ identifier: target.phone, password: PASSWORD })
      .expect(403);
    expect(relogin.body.code).toBe('ACCOUNT_INACTIVE');
  });

  it('lists and searches users with pagination, and exposes the audit trail to auditors only', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    const c = await createCustomer(ctx);
    const list = await ctx
      .http()
      .get('/api/v1/admin/users')
      .query({ search: c.phone.slice(-7), pageSize: 5 })
      .set(bearer(admin.accessToken))
      .expect(200);
    expect(list.body).toMatchObject({ page: 1, pageSize: 5 });
    expect(list.body.data.map((u: { id: string }) => u.id)).toContain(c.userId);
    expect(list.body.data[0]).not.toHaveProperty('passwordHash');

    const audit = await ctx
      .http()
      .get('/api/v1/admin/audit-logs')
      .query({ action: 'auth.', pageSize: 10 })
      .set(bearer(admin.accessToken))
      .expect(200);
    expect(audit.body.total).toBeGreaterThan(0);
    const support = await createStaff(ctx, ['SUPPORT']);
    await ctx.http().get('/api/v1/admin/audit-logs').set(bearer(support.accessToken)).expect(403);

    const badQuery = await ctx
      .http()
      .get('/api/v1/admin/users')
      .query({ pageSize: 1000 })
      .set(bearer(admin.accessToken))
      .expect(422);
    expect(badQuery.body.code).toBe('VALIDATION_FAILED');
  });

  it('exposes role definitions consistent with the permission matrix', async () => {
    const admin = await createStaff(ctx, ['SUPER_ADMIN']);
    const res = await ctx
      .http()
      .get('/api/v1/admin/roles')
      .set(bearer(admin.accessToken))
      .expect(200);
    const byCode = Object.fromEntries(res.body.map((r: { code: string }) => [r.code, r]));
    expect(byCode.CUSTOMER.permissions).toEqual([]);
    expect(byCode.FINANCE_ADMIN.permissions).toContain('refunds:approve');
    expect(byCode.SUPPORT.permissions).not.toContain('refunds:approve');
    expect(byCode.SUPER_ADMIN.permissions).toHaveLength(43);
  });
});

describe('phone uniqueness helper', () => {
  it('generates valid unique numbers', () => {
    expect(uniquePhone()).toMatch(/^\+234803\d{7}$/);
  });
});
