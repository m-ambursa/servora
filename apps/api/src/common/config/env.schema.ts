import { z } from 'zod';

const bool = z.enum(['true', 'false', '1', '0']).transform((v) => v === 'true' || v === '1');

const base64Key32 = z
  .string()
  .refine((v) => Buffer.from(v, 'base64').length === 32, 'must be 32 bytes, base64-encoded');

const secret = (min: number) => z.string().min(min, `must be at least ${min} characters`);

export const APP_ENVS = ['development', 'test', 'staging', 'production'] as const;
export type AppEnv = (typeof APP_ENVS)[number];

/** Adapters that fabricate responses. Allowed ONLY in development/test (ADR-0006). */
export const MOCK_ADAPTER_VALUES = ['mock'] as const;

export const envSchema = z
  .object({
    APP_ENV: z.enum(APP_ENVS).default('development'),
    PLATFORM_NAME: z.string().min(1).default('Servora'),
    PORT: z.coerce.number().int().positive().default(4000),
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    API_PUBLIC_URL: z.url().default('http://localhost:4000'),
    WEB_APP_URL: z.url().default('http://localhost:3000'),
    ADMIN_APP_URL: z.url().default('http://localhost:3001'),
    CORS_ORIGINS: z.string().default('http://localhost:3000,http://localhost:3001'),

    DATABASE_URL: z.string().startsWith('postgresql://'),
    REDIS_URL: z.string().startsWith('redis').default('redis://localhost:6379'),
    REDIS_KEY_PREFIX: z.string().default('servora:'),

    JWT_ACCESS_SECRET: secret(32),
    JWT_ACCESS_KEY_ID: z.string().min(1).default('k1'),
    /** Previous signing secret, accepted for verification during key rotation. */
    JWT_ACCESS_PREVIOUS_SECRET: secret(32).optional(),
    JWT_ACCESS_PREVIOUS_KEY_ID: z.string().optional(),
    JWT_ISSUER: z.string().default('servora-api'),
    ACCESS_TOKEN_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(900),
    REFRESH_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
    STAFF_REFRESH_TOKEN_TTL_HOURS: z.coerce.number().int().min(1).max(72).default(12),
    STEP_UP_TTL_SECONDS: z.coerce.number().int().min(60).max(1800).default(300),

    /** AES-256-GCM key for field-level encryption (TOTP secrets, NIN, tokens). */
    ENCRYPTION_KEY: base64Key32,
    ENCRYPTION_KEY_ID: z.string().min(1).default('v1'),
    /** HMAC key for OTP hashing and blind indexes. */
    HMAC_KEY: base64Key32,

    COOKIE_SECURE: bool.default(true),
    COOKIE_DOMAIN: z.string().optional(),

    SWAGGER_ENABLED: bool.optional(),

    SMS_PROVIDER: z.enum(['mock', 'termii']).default('mock'),
    TERMII_API_KEY: z.string().optional(),
    TERMII_SENDER_ID: z.string().optional(),
    TERMII_BASE_URL: z.url().default('https://api.ng.termii.com'),
    TERMII_CHANNEL: z.enum(['dnd', 'generic', 'whatsapp']).default('dnd'),

    OTP_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
    LOGIN_MAX_FAILURES: z.coerce.number().int().min(3).max(20).default(5),
    LOGIN_LOCKOUT_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  })
  .superRefine((env, ctx) => {
    const realEnv = env.APP_ENV === 'staging' || env.APP_ENV === 'production';
    if (!realEnv) return;

    // ADR-0006: never fabricate provider responses outside development/test.
    if ((MOCK_ADAPTER_VALUES as readonly string[]).includes(env.SMS_PROVIDER)) {
      ctx.addIssue({
        code: 'custom',
        path: ['SMS_PROVIDER'],
        message: `mock adapters are not allowed when APP_ENV=${env.APP_ENV}`,
      });
    }
    if (env.SMS_PROVIDER === 'termii' && (!env.TERMII_API_KEY || !env.TERMII_SENDER_ID)) {
      ctx.addIssue({
        code: 'custom',
        path: ['TERMII_API_KEY'],
        message: 'Termii credentials are required',
      });
    }
    if (!env.COOKIE_SECURE) {
      ctx.addIssue({
        code: 'custom',
        path: ['COOKIE_SECURE'],
        message: 'must be true outside development/test',
      });
    }
    if (/change[-_]?me|example|placeholder/i.test(env.JWT_ACCESS_SECRET)) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_ACCESS_SECRET'],
        message: 'placeholder secret detected',
      });
    }
  });

export type Env = z.infer<typeof envSchema>;

export class ConfigValidationError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid environment configuration:\n  - ${issues.join('\n  - ')}`);
    this.name = 'ConfigValidationError';
  }
}

export function parseEnv(source: Record<string, string | undefined>): Env {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    // Never echo values: they may be secrets.
    throw new ConfigValidationError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return result.data;
}
