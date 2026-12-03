// Prepares the e2e database through the built API: activates services, syncs the mock VTU
// catalogue, publishes prices and creates known customers. Run with the API's environment.
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CUSTOMERS } from './constants.mjs';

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
  where: { isActive: true, pricing: { none: {} } },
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
  if (c.walletKobo) {
    await app.get(WalletService).setPin(user.id, c.pin, c.password);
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
await app.close();
console.warn(
  `[e2e] prepared: ${products.length} products priced, ${Object.keys(CUSTOMERS).length} customers`,
);
