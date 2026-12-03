import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ADMIN_URL =
  process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://servora:servora@localhost:5432/postgres';
export const TEMPLATE_DB = 'servora_test_template';

export function databaseUrl(dbName: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${dbName}`;
  return url.toString();
}

/** Deterministic-shape, random-value env for an isolated test run. */
export function testEnv(dbName: string): Record<string, string> {
  return {
    APP_ENV: 'test',
    DATABASE_URL: databaseUrl(dbName),
    REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379',
    REDIS_KEY_PREFIX: `test:${dbName}:`,
    JWT_ACCESS_SECRET: randomBytes(48).toString('base64'),
    ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    HMAC_KEY: randomBytes(32).toString('base64'),
    COOKIE_SECURE: 'false',
    TRUST_PROXY_HOPS: '1',
    LOG_LEVEL: 'silent',
    SMS_PROVIDER: 'mock',
    SWAGGER_ENABLED: 'false',
    STORAGE_PROVIDER: 'local',
    STORAGE_LOCAL_DIR: join(tmpdir(), 'servora-test-storage', dbName),
    SCANNER_PROVIDER: 'mock',
  };
}
