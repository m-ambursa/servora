// Prepares the e2e database through the built API: activates services, syncs the mock VTU
// catalogue, publishes prices and creates known customers. Run with the API's environment.
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASSISTED_PRICES, CUSTOMERS, STAFF } from './constants.mjs';

const apiDir = fileURLToPath(new URL('../../../api/', import.meta.url));
const requireApi = createRequire(`${apiDir}package.json`);
const load = (spec) => import(pathToFileURL(requireApi.resolve(spec)).href);
const dist = (p) => import(pathToFileURL(`${apiDir}dist/${p}`).href);

await load('reflect-metadata');
const { NestFactory } = await load('@nestjs/core');
const argon2 = (await load('argon2')).default;
const { AppModule } = await dist('app.module.js');
const { PrismaService } = await dist('common/prisma/prisma.service.js');
const { CatalogueSyncService } = await dist('modules/vtu/catalogue-sync.service.js');
const { WalletService } = await dist('modules/wallets/wallet.service.js');
const { LedgerService } = await dist('modules/ledger/ledger.service.js');
const { EncryptionService } = await dist('common/crypto/encryption.service.js');

const app = await NestFactory.createApplicationContext(AppModule.register(), { logger: ['error'] });
const prisma = app.get(PrismaService);

await prisma.service.updateMany({
  where: { code: { in: ['AIRTIME', 'DATA', 'ELECTRICITY', 'CABLE_TV'] } },
  data: { isActive: true },
});
await prisma.systemSetting.update({
  where: { key: 'wallets.customer.enabled' },
  data: { value: true },
});
const [summary] = await app.get(CatalogueSyncService).syncAll(null);
if (!summary) throw new Error('Mock catalogue sync did not run (is VTU_MOCK_ENABLED=true?)');

const products = await prisma.serviceProduct.findMany({
  where: { isActive: true, pricing: { none: {} }, service: { kind: { not: 'ASSISTED' } } },
});
await prisma.servicePricing.createMany({
  data: products.map((p) => ({
    productId: p.id,
    audience: 'CUSTOMER',
    mode: 'MARKUP_BPS',
    bps: 0,
    effectiveFrom: new Date(Date.now() - 60_000),
  })),
});

const role = await prisma.role.findUniqueOrThrow({ where: { code: 'CUSTOMER' } });
for (const c of Object.values(CUSTOMERS)) {
  const user = await prisma.user.create({
    data: {
      phone: c.phone,
      status: 'ACTIVE',
      phoneVerifiedAt: new Date(),
      passwordHash: await argon2.hash(c.password, { type: argon2.argon2id }),
      roles: { create: { roleId: role.id } },
      customerProfile: { create: { firstName: c.firstName, lastName: 'Tester' } },
    },
  });
  if (c.pin) await app.get(WalletService).setPin(user.id, c.pin, c.password);
  if (c.walletKobo) {
    await prisma.$transaction(async (tx) => {
      const w = await app.get(WalletService).getOrCreate(tx, user.id, 'CUSTOMER');
      await app.get(LedgerService).post(tx, {
        kind: 'test.funding',
        idempotencyKey: `e2e-funding-${w.id}`,
        description: 'Opening balance (e2e)',
        entries: [
          {
            accountCode: 'EQUITY:OWNER_CAPITAL',
            direction: 'DEBIT',
            amountKobo: BigInt(c.walletKobo),
          },
          { accountId: w.ledgerAccountId, direction: 'CREDIT', amountKobo: BigInt(c.walletKobo) },
        ],
      });
    });
  }
}
// Phase 6: agent prices (2% below customer prices) and commission rules on airtime.
await prisma.servicePricing.createMany({
  data: products.map((p) => ({
    productId: p.id,
    audience: 'AGENT',
    mode: 'DISCOUNT_BPS',
    bps: 200,
    effectiveFrom: new Date(Date.now() - 60_000),
  })),
});
const airtime = await prisma.service.findUniqueOrThrow({ where: { code: 'AIRTIME' } });
await prisma.commissionRule.createMany({
  data: [
    {
      serviceId: airtime.id,
      kind: 'SALE',
      name: 'Airtime sales',
      bps: 100,
      effectiveFrom: new Date(Date.now() - 60_000),
    },
    {
      serviceId: airtime.id,
      kind: 'REFERRAL',
      name: 'Airtime referrals',
      flatKobo: 500n,
      effectiveFrom: new Date(Date.now() - 60_000),
    },
  ],
});

// Assisted (business) services: open them and give every option a fixed customer price.
await prisma.service.updateMany({ where: { kind: 'ASSISTED' }, data: { isActive: true } });
const assisted = await prisma.serviceProduct.findMany({
  where: { isActive: true, service: { kind: 'ASSISTED' }, pricing: { none: {} } },
});
await prisma.servicePricing.createMany({
  data: assisted.map((p) => ({
    productId: p.id,
    audience: 'CUSTOMER',
    mode: 'FIXED',
    priceKobo: BigInt(ASSISTED_PRICES.priceKobo),
    feeKobo: BigInt(ASSISTED_PRICES.feeKobo),
    effectiveFrom: new Date(Date.now() - 60_000),
  })),
});

// A service manager and an accredited CAC agent with a portal account, both with MFA.
const crypto = app.get(EncryptionService);
const staffIds = {};
for (const [key, s] of Object.entries(STAFF)) {
  const r = await prisma.role.findUniqueOrThrow({ where: { code: s.role } });
  const user = await prisma.user.create({
    data: {
      email: s.email,
      status: 'ACTIVE',
      passwordHash: await argon2.hash(s.password, { type: argon2.argon2id }),
      roles: { create: { roleId: r.id } },
    },
  });
  await prisma.user.update({
    where: { id: user.id },
    data: {
      totpSecretEnc: crypto.encrypt(s.totpSecret, `totp:${user.id}`),
      totpEnabledAt: new Date(),
    },
  });
  staffIds[key] = user.id;
}
await prisma.partner.create({
  data: {
    type: 'CAC_AGENT',
    name: 'Adeyemi & Co (accredited agent)',
    licenceNumber: 'CAC-ACC-0099',
    licenceExpiresAt: new Date(Date.now() + 365 * 86_400_000),
    status: 'ACTIVE',
    userId: staffIds.partner,
  },
});

await app.close();
console.warn(
  `[e2e] prepared: ${products.length + assisted.length} products priced, ${Object.keys(CUSTOMERS).length} customers`,
);
