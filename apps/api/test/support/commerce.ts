import { randomBytes } from 'node:crypto';
import { FulfilmentRegistry } from '../../src/modules/orders/fulfilment.registry.js';
import { JobsService } from '../../src/common/jobs/jobs.service.js';
import { airtimeSpec, FakeVtuProvider } from './fake-vtu.js';
import type { TestContext } from './test-app.js';

export const FACE_KOBO = 100_000n; // ₦1,000 airtime
export const PRICE_KOBO = 100_000n;
export const PRIMARY_COST_KOBO = 97_000n; // 3% discount from the provider
export const BACKUP_COST_KOBO = 98_000n;

/**
 * Activates AIRTIME with one fixed ₦1,000 product, a customer price and two provider routes
 * (primary + backup), and registers scripted fake providers.
 */
export async function setupAirtime(ctx: TestContext) {
  const suffix = randomBytes(3).toString('hex').toUpperCase();
  const service = await ctx.prisma.service.update({
    where: { code: 'AIRTIME' },
    data: { isActive: true },
  });
  const primary = await ctx.prisma.serviceProvider.create({
    data: { code: `FAKE_A_${suffix}`, name: 'Fake A', status: 'ACTIVE' },
  });
  const backup = await ctx.prisma.serviceProvider.create({
    data: { code: `FAKE_B_${suffix}`, name: 'Fake B', status: 'ACTIVE' },
  });
  const product = await ctx.prisma.serviceProduct.create({
    data: {
      serviceId: service.id,
      code: `MTN_AIRTIME_1000_${suffix}`,
      name: 'MTN ₦1,000',
      networkOrBiller: 'MTN',
      faceValueKobo: FACE_KOBO,
    },
  });
  const variable = await ctx.prisma.serviceProduct.create({
    data: {
      serviceId: service.id,
      code: `MTN_AIRTIME_ANY_${suffix}`,
      name: 'MTN any amount',
      networkOrBiller: 'MTN',
      minAmountKobo: 5_000n,
      maxAmountKobo: 5_000_000n,
    },
  });
  await ctx.prisma.productProviderRoute.createMany({
    data: [
      {
        productId: product.id,
        providerId: primary.id,
        providerProductCode: 'mtn',
        costBps: 300,
        priority: 10,
      },
      {
        productId: product.id,
        providerId: backup.id,
        providerProductCode: 'MTN-VTU',
        costKobo: BACKUP_COST_KOBO,
        priority: 20,
      },
      {
        productId: variable.id,
        providerId: primary.id,
        providerProductCode: 'mtn',
        costBps: 300,
        priority: 10,
      },
    ],
  });
  await ctx.prisma.servicePricing.createMany({
    data: [
      {
        productId: product.id,
        audience: 'CUSTOMER',
        mode: 'FIXED',
        priceKobo: PRICE_KOBO,
        effectiveFrom: new Date(Date.now() - 60_000),
      },
      {
        productId: variable.id,
        audience: 'CUSTOMER',
        mode: 'DISCOUNT_BPS',
        bps: 100,
        effectiveFrom: new Date(Date.now() - 60_000),
      },
    ],
  });
  const registry = ctx.app.get(FulfilmentRegistry);
  const providerA = new FakeVtuProvider(primary.code);
  const providerB = new FakeVtuProvider(backup.code);
  registry.registerService(airtimeSpec);
  registry.registerProvider(providerA);
  registry.registerProvider(providerB);
  return { service, product, variable, primary, backup, providerA, providerB };
}

export function jobs(ctx: TestContext) {
  return ctx.app.get(JobsService);
}

export async function balance(ctx: TestContext, code: string): Promise<bigint> {
  return (await ctx.prisma.ledgerAccount.findUnique({ where: { code } }))?.balanceKobo ?? 0n;
}

export async function setSetting(ctx: TestContext, key: string, value: unknown) {
  await ctx.prisma.systemSetting.update({ where: { key }, data: { value: value as never } });
}

let keyCounter = 0;
export function idemKey(): string {
  keyCounter += 1;
  return `test-${process.pid}-${Date.now()}-${keyCounter}`;
}

export async function placeOrder(
  ctx: TestContext,
  customer: { accessToken: string; ip: string },
  productId: string,
  extra: Record<string, unknown> = {},
) {
  const res = await ctx
    .http()
    .post('/api/v1/orders')
    .set('X-Forwarded-For', customer.ip)
    .set('Idempotency-Key', idemKey())
    .auth(customer.accessToken, { type: 'bearer' })
    .send({ productId, attributes: { phone: '08031234567' }, ...extra });
  if (res.status !== 201) throw new Error(`order failed ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: string; orderNumber: string; totalKobo: string; status: string };
}
