import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ConfigValidationError, parseEnv } from './env.schema.js';

const valid = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_ACCESS_SECRET: randomBytes(48).toString('base64'),
  ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  HMAC_KEY: randomBytes(32).toString('base64'),
};

/** Real messaging adapters, required outside development/test. */
const PROD_CHANNELS = {
  WHATSAPP_PROVIDER: 'meta',
  WHATSAPP_PHONE_NUMBER_ID: '1234567890',
  WHATSAPP_ACCESS_TOKEN: 'EAAG-token',
  WHATSAPP_APP_SECRET: 'app-secret',
  WHATSAPP_VERIFY_TOKEN: 'verify-token',
  EMAIL_PROVIDER: 'smtp',
  SMTP_URL: 'smtps://user:pass@smtp.example.com:465',
  STORAGE_PROVIDER: 's3',
  S3_BUCKET: 'servora-documents',
  S3_REGION: 'eu-west-2',
  S3_ACCESS_KEY_ID: 'AKIA-test',
  S3_SECRET_ACCESS_KEY: 'secret',
  SCANNER_PROVIDER: 'clamav',
};

const issues = (env: Record<string, string>) => {
  try {
    parseEnv(env);
    return [];
  } catch (e) {
    if (e instanceof ConfigValidationError) return e.issues;
    throw e;
  }
};

describe('environment validation', () => {
  it('treats empty values from env files as unset', () => {
    const env = parseEnv({ ...valid, VMONIE_API_URL: '', METRICS_TOKEN: '', COOKIE_DOMAIN: '' });
    expect(env.VMONIE_API_URL).toBeUndefined();
    expect(env.METRICS_TOKEN).toBeUndefined();
    expect(env.COOKIE_SECURE).toBe(true);
  });

  it('accepts a minimal development configuration with secure defaults', () => {
    const env = parseEnv(valid);
    expect(env.APP_ENV).toBe('development');
    expect(env.COOKIE_SECURE).toBe(true);
    expect(env.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
  });

  it('refuses mock adapters in production and staging (ADR-0006)', () => {
    for (const APP_ENV of ['production', 'staging']) {
      expect(issues({ ...valid, APP_ENV, SMS_PROVIDER: 'mock' })).toContainEqual(
        expect.stringMatching(/^SMS_PROVIDER: mock adapters are not allowed/),
      );
    }
    expect(
      issues({ ...valid, APP_ENV: 'test', SMS_PROVIDER: 'mock', COOKIE_SECURE: 'false' }),
    ).toEqual([]);
    for (const APP_ENV of ['production', 'staging']) {
      expect(issues({ ...valid, APP_ENV, VTU_MOCK_ENABLED: 'true' })).toContainEqual(
        expect.stringMatching(/^VTU_MOCK_ENABLED: mock adapters are not allowed/),
      );
    }
    expect(issues({ ...valid, VTU_MOCK_ENABLED: 'true' })).toEqual([]);
    const staging = issues({ ...valid, APP_ENV: 'staging' });
    expect(staging).toContainEqual(expect.stringMatching(/^WHATSAPP_PROVIDER: mock adapters/));
    expect(staging).toContainEqual(expect.stringMatching(/^EMAIL_PROVIDER: mock adapters/));
    expect(staging).toContainEqual(expect.stringMatching(/^STORAGE_PROVIDER: local storage/));
    expect(staging).toContainEqual(expect.stringMatching(/^SCANNER_PROVIDER: mock adapters/));
    expect(
      issues({ ...valid, APP_ENV: 'staging', ...PROD_CHANNELS, S3_SECRET_ACCESS_KEY: '' }),
    ).toContainEqual(expect.stringMatching(/^S3_BUCKET/));
    expect(
      issues({ ...valid, APP_ENV: 'staging', ...PROD_CHANNELS, S3_SSE: 'aws:kms' }),
    ).toContainEqual(expect.stringMatching(/^S3_KMS_KEY_ID/));
    expect(
      issues({ ...valid, APP_ENV: 'staging', ...PROD_CHANNELS, WHATSAPP_APP_SECRET: '' }),
    ).toContainEqual(expect.stringMatching(/^WHATSAPP_ACCESS_TOKEN/));
  });

  it('rejects the VTpass sandbox URL in production once a key is configured', () => {
    const prod = {
      ...valid,
      APP_ENV: 'production',
      SMS_PROVIDER: 'termii',
      ...PROD_CHANNELS,
      TERMII_API_KEY: 'k',
      TERMII_SENDER_ID: 'Servora',
    };
    expect(issues(prod)).toEqual([]);
    expect(issues({ ...prod, VTPASS_API_KEY: 'k' })).toContainEqual(
      expect.stringMatching(/^VTPASS_BASE_URL/),
    );
    expect(issues({ ...prod, VTPASS_API_KEY: 'k', VTPASS_BASE_URL: 'https://vtpass.com' })).toEqual(
      [],
    );
  });

  it('VMonie needs its base URL and webhook secret together with the key', () => {
    const found = issues({ ...valid, VMONIE_API_KEY: 'vmk_live_x' });
    expect(found).toContainEqual(expect.stringMatching(/^VMONIE_API_URL/));
    expect(found).toContainEqual(expect.stringMatching(/^VMONIE_WEBHOOK_SECRET/));
    expect(
      issues({
        ...valid,
        VMONIE_API_KEY: 'vmk_live_x',
        VMONIE_API_URL: 'https://api.vmonie.example',
        VMONIE_WEBHOOK_SECRET: 'whsec_x',
      }),
    ).toEqual([]);
  });

  it('requires real provider credentials and secure cookies in production', () => {
    const found = issues({
      ...valid,
      APP_ENV: 'production',
      SMS_PROVIDER: 'termii',
      ...PROD_CHANNELS,
      COOKIE_SECURE: 'false',
    });
    expect(found).toContainEqual(expect.stringMatching(/^TERMII_API_KEY/));
    expect(found).toContainEqual(expect.stringMatching(/^COOKIE_SECURE/));
    expect(
      issues({
        ...valid,
        APP_ENV: 'production',
        SMS_PROVIDER: 'termii',
        ...PROD_CHANNELS,
        TERMII_API_KEY: 'k',
        TERMII_SENDER_ID: 'Servora',
      }),
    ).toEqual([]);
  });

  it('rejects test payment keys and sandbox URLs in production, and parses the requery schedule', () => {
    const prod = {
      ...valid,
      APP_ENV: 'production',
      SMS_PROVIDER: 'termii',
      ...PROD_CHANNELS,
      TERMII_API_KEY: 'k',
      TERMII_SENDER_ID: 'Servora',
    };
    expect(issues({ ...prod, PAYSTACK_SECRET_KEY: 'sk_test_abc' })).toContainEqual(
      expect.stringMatching(/^PAYSTACK_SECRET_KEY/),
    );
    expect(issues({ ...prod, MONNIFY_API_KEY: 'MK_PROD_X' })).toContainEqual(
      expect.stringMatching(/^MONNIFY_BASE_URL/),
    );
    expect(
      issues({
        ...prod,
        MONNIFY_API_KEY: 'MK_PROD_X',
        MONNIFY_BASE_URL: 'https://api.monnify.com',
      }),
    ).toEqual([]);
    expect(
      parseEnv({ ...valid, REQUERY_SCHEDULE_SECONDS: '10, 20,30' }).REQUERY_SCHEDULE_SECONDS,
    ).toEqual([10, 20, 30]);
    expect(issues({ ...valid, REQUERY_SCHEDULE_SECONDS: '10,abc' })).toContainEqual(
      expect.stringMatching(/^REQUERY_SCHEDULE_SECONDS/),
    );
  });

  it('rejects weak or placeholder secrets and malformed keys without echoing values', () => {
    const weak = issues({
      ...valid,
      JWT_ACCESS_SECRET: 'short',
      ENCRYPTION_KEY: 'bm90LTMyLWJ5dGVz',
    });
    expect(weak).toContainEqual(expect.stringMatching(/^JWT_ACCESS_SECRET: must be at least 32/));
    expect(weak).toContainEqual(expect.stringMatching(/^ENCRYPTION_KEY: must be 32 bytes/));
    expect(weak.join(' ')).not.toContain('short');
    const placeholder = issues({
      ...valid,
      APP_ENV: 'production',
      SMS_PROVIDER: 'termii',
      ...PROD_CHANNELS,
      TERMII_API_KEY: 'k',
      TERMII_SENDER_ID: 's',
      JWT_ACCESS_SECRET: 'change-me-change-me-change-me-change-me',
    });
    expect(placeholder).toContainEqual(expect.stringMatching(/placeholder secret/));
  });

  it('requires a PostgreSQL database URL', () => {
    expect(issues({ ...valid, DATABASE_URL: 'mysql://x' })).toContainEqual(
      expect.stringMatching(/^DATABASE_URL/),
    );
  });
});
