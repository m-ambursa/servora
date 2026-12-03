import { Injectable } from '@nestjs/common';
import { z } from 'zod';
import { AppError } from '../errors/app-error.js';
import { PrismaService, type PrismaTx } from '../prisma/prisma.service.js';

const koboString = z.string().regex(/^(0|[1-9]\d*)$/, 'integer kobo as a string');

/** Typed registry of runtime settings. Unknown keys cannot be read or written. */
export const SETTING_SCHEMAS = {
  'wallets.customer.enabled': z.boolean(),
  'wallets.agent.enabled': z.boolean(),
  'orders.payment_expiry_minutes': z.number().int().min(5).max(1440),
  'refunds.auto_approve_max_kobo': koboString,
  'refunds.default_destination': z.enum(['WALLET', 'ORIGINAL_METHOD']),
  'approvals.wallet_adjustment_threshold_kobo': koboString,
  'agents.default_pricing_model': z.enum(['DISCOUNT_AT_SALE', 'POST_SALE_COMMISSION']),
  'wallets.organization.enabled': z.boolean(),
  'commissions.hold_hours': z.number().int().min(0).max(720),
  'referrals.window_days': z.number().int().min(1).max(3650),
  'privacy.consent_version': z.string().min(1),
} as const;

export type SettingKey = keyof typeof SETTING_SCHEMAS;
export type SettingValue<K extends SettingKey> = z.output<(typeof SETTING_SCHEMAS)[K]>;

/** Fail-safe values used if a row is missing or invalid (mirrors seed defaults). */
const FALLBACKS: { [K in SettingKey]: SettingValue<K> } = {
  'wallets.customer.enabled': false,
  'wallets.agent.enabled': true,
  'orders.payment_expiry_minutes': 30,
  'refunds.auto_approve_max_kobo': '500000',
  'refunds.default_destination': 'ORIGINAL_METHOD',
  'approvals.wallet_adjustment_threshold_kobo': '0',
  'agents.default_pricing_model': 'DISCOUNT_AT_SALE',
  'wallets.organization.enabled': true,
  'commissions.hold_hours': 24,
  'referrals.window_days': 365,
  'privacy.consent_version': '2026-12',
};

export function isSettingKey(key: string): key is SettingKey {
  return Object.hasOwn(SETTING_SCHEMAS, key);
}

@Injectable()
export class SettingsService {
  constructor(private readonly prisma: PrismaService) {}

  async get<K extends SettingKey>(key: K, tx?: PrismaTx): Promise<SettingValue<K>> {
    const row = await (tx ?? this.prisma).systemSetting.findUnique({ where: { key } });
    const parsed = SETTING_SCHEMAS[key].safeParse(row?.value);
    return parsed.success ? (parsed.data as SettingValue<K>) : FALLBACKS[key];
  }

  async getKobo(
    key: 'refunds.auto_approve_max_kobo' | 'approvals.wallet_adjustment_threshold_kobo',
    tx?: PrismaTx,
  ) {
    return BigInt(await this.get(key, tx));
  }

  /** Validates and stores a value; returns before/after for auditing by the caller. */
  async set(key: string, value: unknown, actorId: string, tx: PrismaTx) {
    if (!isSettingKey(key)) throw AppError.notFound('SETTING_NOT_FOUND', `Unknown setting: ${key}`);
    const parsed = SETTING_SCHEMAS[key].safeParse(value);
    if (!parsed.success) {
      throw AppError.validation([
        { path: 'value', message: parsed.error.issues[0]?.message ?? 'Invalid value' },
      ]);
    }
    const before = await tx.systemSetting.findUnique({ where: { key } });
    await tx.systemSetting.upsert({
      where: { key },
      update: { value: parsed.data, version: { increment: 1 }, updatedById: actorId },
      create: { key, value: parsed.data, updatedById: actorId },
    });
    return { before: before?.value ?? null, after: parsed.data };
  }

  async list() {
    const rows = await this.prisma.systemSetting.findMany({ orderBy: { key: 'asc' } });
    return rows.map((r) => ({
      key: r.key,
      value: r.isSecret ? '[REDACTED]' : r.value,
      description: r.description,
      version: r.version,
      updatedAt: r.updatedAt.toISOString(),
    }));
  }
}
