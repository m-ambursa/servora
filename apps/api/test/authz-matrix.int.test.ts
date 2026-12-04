import { STAFF_ROLES } from '@servora/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type RouteInfo, concrete, listRoutes } from './support/routes.js';
import {
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
  uniqueIp,
} from './support/test-app.js';

/**
 * Authorisation matrix (Phase 7 security testing). Routes come from Nest's own metadata, so a new
 * route is covered the moment it exists, and a new public or unguarded admin route fails here
 * until someone reviews it and adds it to the lists below.
 */
let ctx: TestContext;
let routes: RouteInfo[];

/** Reviewed: everything else needs a signed-in user (the global guard fails closed). */
const PUBLIC_ROUTES = [
  'GET auth/csrf',
  'POST auth/login',
  'POST auth/mfa/verify',
  'POST auth/password/forgot',
  'POST auth/password/reset',
  'POST auth/refresh',
  'POST auth/register',
  'POST auth/resend-verification',
  'POST auth/verify-phone',
  'GET health/live',
  // Bearer METRICS_TOKEN, checked in the handler (404 when no token is configured).
  'GET health/metrics',
  'GET health/ready',
  'GET service-requests/catalogue',
  'GET services',
  'GET services/:id/products',
  'GET services/network-hint',
  // Signed, short-lived tokens (local storage driver, development and tests only).
  'GET storage/local/:token',
  'PUT storage/local/:token',
  // Authenticated by HMAC signature (and re-verified with the provider before money moves).
  'POST webhooks/monnify',
  'POST webhooks/paystack',
  'POST webhooks/vtu/:provider',
  'GET whatsapp/webhook',
  'POST whatsapp/webhook',
];

/** Admin routes open to any staff member (@StaffOnly); the handler checks the approver's permission per action. */
const ADMIN_CHECKED_IN_HANDLER = [
  'GET admin/approvals',
  'POST admin/approvals/:id/approve',
  'POST admin/approvals/:id/reject',
];

/** Actions that move money, reveal protected data or change who can do what need a fresh code. */
const MUST_STEP_UP = [
  'POST admin/wallets/:id/adjustments',
  'POST admin/refunds/:id/approve',
  'POST admin/refunds/:id/retry',
  'POST admin/approvals/:id/approve',
  'POST admin/providers/:id/float-topups',
  'POST admin/orders/:id/reverse-delivery',
  'POST admin/orders/:id/resolve',
  'GET admin/orders/:id/token',
  'POST admin/service-requests/:id/sensitive',
  'POST admin/staff',
  'PUT admin/users/:id/roles',
  'POST admin/users/:id/suspend',
  'PUT admin/settings/:key',
  'POST admin/partners/:id/portal-account',
  'POST admin/agents/:id/approve',
  'POST admin/commissions/rules',
  'POST admin/commissions/:id/reverse',
];

const key = (r: RouteInfo) => `${r.method} ${r.path}`;
type Who = { accessToken: string; ip: string };

async function call(r: RouteInfo, who?: Who) {
  const method = r.method.toLowerCase() as 'get' | 'post' | 'put' | 'patch' | 'delete';
  const agent = ctx.http();
  const req = agent[method](concrete(r)).set('X-Forwarded-For', who?.ip ?? uniqueIp());
  if (who) req.set('Authorization', `Bearer ${who.accessToken}`);
  if (r.method !== 'GET' && r.method !== 'DELETE') req.send({});
  return req;
}

beforeAll(async () => {
  ctx = await createTestContext();
  routes = listRoutes(ctx);
});

afterAll(async () => {
  await ctx.close();
});

describe('authorisation matrix', () => {
  it('finds every route', () => {
    expect(routes.length).toBeGreaterThan(150);
    expect(new Set(routes.map(key)).size).toBe(routes.length);
  });

  it('only reviewed routes are public', () => {
    expect(
      routes
        .filter((r) => r.isPublic)
        .map(key)
        .sort(),
    ).toEqual([...PUBLIC_ROUTES].sort());
  });

  it('every admin and partner route declares the permissions it needs', () => {
    const unguarded = routes
      .filter((r) => /^(admin|partner)\//.test(r.path) && r.permissions.length === 0)
      .map(key);
    expect(
      routes
        .filter((r) => r.staffOnly)
        .map(key)
        .sort(),
      'staff-only routes',
    ).toEqual([...ADMIN_CHECKED_IN_HANDLER].sort());
    expect(unguarded.sort()).toEqual([...ADMIN_CHECKED_IN_HANDLER].sort());
  });

  it('sensitive actions need step-up', () => {
    const stepUp = new Set(routes.filter((r) => r.stepUp).map(key));
    expect(MUST_STEP_UP.filter((k) => !stepUp.has(k))).toEqual([]);
  });

  it('every non-public route refuses anonymous callers with 401', async () => {
    const leaks: string[] = [];
    for (const r of routes.filter((x) => !x.isPublic)) {
      const res = await call(r);
      if (res.status !== 401) leaks.push(`${key(r)} → ${res.status}`);
    }
    expect(leaks).toEqual([]);
  });

  it('customers are refused on every admin and partner route', async () => {
    const customer = await createCustomer(ctx);
    const leaks: string[] = [];
    for (const r of routes.filter((x) => /^(admin|partner)\//.test(x.path))) {
      const res = await call(r, { ...customer, ip: uniqueIp() });
      if (res.status !== 403) leaks.push(`${key(r)} → ${res.status}`);
    }
    expect(leaks).toEqual([]);
  });

  it('each staff role is refused exactly where it lacks a permission', async () => {
    const guarded = routes.filter((r) => /^(admin|partner)\//.test(r.path) && r.permissions.length);
    const problems: string[] = [];
    for (const role of [...STAFF_ROLES, 'PARTNER' as const]) {
      const staff = await createStaff(ctx, [role]);
      const held = new Set(
        (
          await ctx.prisma.rolePermission.findMany({
            where: { role: { code: role } },
            include: { permission: true },
          })
        ).map((p) => p.permission.code),
      );
      for (const r of guarded) {
        const allowed = r.permissions.every((p) => held.has(p));
        // Only reads are replayed for allowed routes: the point is that the guard lets them
        // through, not to run every action with an empty body.
        if (allowed && r.method !== 'GET') continue;
        const res = await call(r, { ...staff, ip: uniqueIp() });
        if (!allowed && res.status !== 403)
          problems.push(`${role} ${key(r)} → ${res.status} (should be refused)`);
        // Business refusals after the guard: no fresh code yet, or a partner-role login with no
        // partner record on file.
        const businessRefusal = ['STEP_UP_REQUIRED', 'NOT_A_PARTNER'].includes(res.body.code);
        if (allowed && (res.status === 401 || (res.status === 403 && !businessRefusal)))
          problems.push(
            `${role} ${key(r)} → ${res.status} ${String(res.body.code)} (should be allowed)`,
          );
      }
    }
    expect(problems).toEqual([]);
  });
});
