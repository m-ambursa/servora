import { ALL_PERMISSIONS, DEFAULT_ROLE_PERMISSIONS, ROLE_CODES } from '@servora/shared';
import * as argon2 from 'argon2';
import type { PrismaClient } from '../generated/prisma/client.js';
import {
  ASSISTED_PRODUCTS,
  DEFAULT_SETTINGS,
  ROLE_DEFINITIONS,
  SERVICE_CATALOGUE,
  SYSTEM_LEDGER_ACCOUNTS,
} from './seed-data.js';

export interface SeedOptions {
  bootstrapAdmin?: { email: string; password: string; firstName?: string; lastName?: string };
  log?: (msg: string) => void;
}

/** Idempotent reference-data seed. Safe to run on every deploy. */
export async function seed(prisma: PrismaClient, opts: SeedOptions = {}): Promise<void> {
  const log = opts.log ?? (() => undefined);

  for (const code of ALL_PERMISSIONS) {
    await prisma.permission.upsert({ where: { code }, update: {}, create: { code } });
  }
  const permissions = await prisma.permission.findMany();
  const permissionId = new Map(permissions.map((p) => [p.code, p.id]));

  for (const code of ROLE_CODES) {
    const def = ROLE_DEFINITIONS[code];
    const role = await prisma.role.upsert({
      where: { code },
      update: { name: def.name, description: def.description, isStaff: def.isStaff },
      create: { code, ...def, isSystem: true },
    });
    // System roles are reconciled to the code-defined matrix.
    const wanted = DEFAULT_ROLE_PERMISSIONS[code].map((p) => permissionId.get(p)!);
    await prisma.$transaction([
      prisma.rolePermission.deleteMany({
        where: { roleId: role.id, permissionId: { notIn: wanted } },
      }),
      prisma.rolePermission.createMany({
        data: wanted.map((pid) => ({ roleId: role.id, permissionId: pid })),
        skipDuplicates: true,
      }),
    ]);
  }
  log(`roles: ${ROLE_CODES.length}, permissions: ${ALL_PERMISSIONS.length}`);

  for (const acct of SYSTEM_LEDGER_ACCOUNTS) {
    const normalSide = acct.type === 'ASSET' || acct.type === 'EXPENSE' ? 'DEBIT' : 'CREDIT';
    await prisma.ledgerAccount.upsert({
      where: { code: acct.code },
      update: { name: acct.name },
      create: {
        code: acct.code,
        name: acct.name,
        type: acct.type,
        normalSide,
        allowNegative: acct.allowNegative ?? false,
        isSystem: true,
      },
    });
  }
  log(`system ledger accounts: ${SYSTEM_LEDGER_ACCOUNTS.length}`);

  for (const group of SERVICE_CATALOGUE) {
    const category = await prisma.serviceCategory.upsert({
      where: { code: group.category.code },
      update: { name: group.category.name, sortOrder: group.category.sortOrder },
      create: group.category,
    });
    let order = 0;
    for (const svc of group.services) {
      await prisma.service.upsert({
        where: { code: svc.code },
        update: { name: svc.name, categoryId: category.id },
        // Services start inactive; they are enabled once a provider and pricing exist.
        create: { ...svc, categoryId: category.id, isActive: false, sortOrder: order++ },
      });
    }
  }
  for (const [i, p] of ASSISTED_PRODUCTS.entries()) {
    const service = await prisma.service.findUniqueOrThrow({ where: { code: p.serviceCode } });
    await prisma.serviceProduct.upsert({
      where: { code: p.code },
      update: { name: p.name, attributes: p.attributes },
      create: {
        serviceId: service.id,
        code: p.code,
        name: p.name,
        faceValueKobo: 0n,
        attributes: p.attributes,
        sortOrder: i,
      },
    });
  }
  log('service catalogue seeded');

  for (const s of DEFAULT_SETTINGS) {
    await prisma.systemSetting.upsert({
      where: { key: s.key },
      update: { description: s.description },
      create: { key: s.key, value: s.value as never, description: s.description },
    });
  }

  if (opts.bootstrapAdmin) {
    const existing = await prisma.userRole.count({ where: { role: { code: 'SUPER_ADMIN' } } });
    if (existing === 0) {
      const { email, password } = opts.bootstrapAdmin;
      if (password.length < 12)
        throw new Error('BOOTSTRAP_ADMIN_PASSWORD must be at least 12 characters');
      const role = await prisma.role.findUniqueOrThrow({ where: { code: 'SUPER_ADMIN' } });
      const user = await prisma.user.create({
        data: {
          email: email.toLowerCase(),
          passwordHash: await argon2.hash(password, {
            type: argon2.argon2id,
            memoryCost: 19_456,
            timeCost: 2,
            parallelism: 1,
          }),
          status: 'ACTIVE',
          mustChangePassword: true,
          roles: { create: { roleId: role.id } },
          customerProfile: {
            create: {
              firstName: opts.bootstrapAdmin.firstName ?? 'Super',
              lastName: opts.bootstrapAdmin.lastName ?? 'Admin',
            },
          },
        },
      });
      await prisma.auditLog.create({
        data: {
          action: 'system.bootstrap_admin_created',
          actorType: 'SYSTEM',
          entityType: 'user',
          entityId: user.id,
        },
      });
      log(
        `bootstrap super admin created (${email}); password change and 2FA enrolment are required at first login`,
      );
    } else {
      log('super admin already exists; bootstrap skipped');
    }
  }
}
