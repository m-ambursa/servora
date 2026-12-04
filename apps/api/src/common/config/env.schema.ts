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
    /** Bearer token for GET /api/v1/health/metrics (Prometheus). Unset: the endpoint returns 404. */
    METRICS_TOKEN: secret(32).optional(),

    SMS_PROVIDER: z.enum(['mock', 'termii']).default('mock'),
    TERMII_API_KEY: z.string().optional(),
    TERMII_SENDER_ID: z.string().optional(),
    TERMII_BASE_URL: z.url().default('https://api.ng.termii.com'),
    TERMII_CHANNEL: z.enum(['dnd', 'generic', 'whatsapp']).default('dnd'),

    // ── Payments (ADR-0006: no fabricated gateway; unset keys = gateway not configured) ──
    PAYSTACK_SECRET_KEY: z.string().optional(),
    PAYSTACK_BASE_URL: z.url().default('https://api.paystack.co'),
    MONNIFY_API_KEY: z.string().optional(),
    MONNIFY_SECRET_KEY: z.string().optional(),
    MONNIFY_CONTRACT_CODE: z.string().optional(),
    MONNIFY_BASE_URL: z.url().default('https://sandbox.monnify.com'),
    DEFAULT_PAYMENT_GATEWAY: z.enum(['PAYSTACK', 'MONNIFY']).default('PAYSTACK'),
    /** Where the gateway sends the customer after checkout (web app page that calls /payments/:ref/verify). */
    PAYMENT_CALLBACK_URL: z.url().default('http://localhost:3000/payments/callback'),
    /** Gateways require an email; customers without one get <user-id>@<this domain>. */
    PAYMENT_FALLBACK_EMAIL_DOMAIN: z.string().min(3).default('customers.servora.ng'),

    // ── VTU / bills providers (ADR-0006: the mock is development/test only) ──
    VTPASS_API_KEY: z.string().optional(),
    VTPASS_SECRET_KEY: z.string().optional(),
    VTPASS_PUBLIC_KEY: z.string().optional(),
    VTPASS_BASE_URL: z.url().default('https://sandbox.vtpass.com'),
    /** VMonie Business API: base URL from VMonie at account setup (no sandbox: real money). */
    VMONIE_API_URL: z.url().optional(),
    VMONIE_API_KEY: z.string().optional(),
    /** `whsec_…` signing secret for VMonie webhooks (Dashboard → Webhooks). */
    VMONIE_WEBHOOK_SECRET: z.string().optional(),
    VTU_MOCK_ENABLED: bool.default(false),
    PROVIDER_BALANCE_CHECK_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
    CATALOGUE_SYNC_HOURS: z.coerce.number().int().min(1).max(168).default(24),
    /** Customer verification (meter / smartcard) is reused for this long when placing the order. */
    CUSTOMER_VERIFICATION_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(1800),

    // ── WhatsApp Cloud API (mock = development/test only) ──
    WHATSAPP_PROVIDER: z.enum(['mock', 'meta']).default('mock'),
    WHATSAPP_PHONE_NUMBER_ID: z.string().optional(),
    WHATSAPP_ACCESS_TOKEN: z.string().optional(),
    /** Meta app secret: signs webhook deliveries (X-Hub-Signature-256). */
    WHATSAPP_APP_SECRET: z.string().optional(),
    /** Echoed by Meta when the webhook URL is registered. */
    WHATSAPP_VERIFY_TOKEN: z.string().optional(),
    WHATSAPP_GRAPH_URL: z.url().default('https://graph.facebook.com/v21.0'),
    WHATSAPP_TEMPLATE_LANGUAGE: z.string().min(2).default('en'),
    /** A chat with no reply for this long starts again from the menu. */
    WHATSAPP_SESSION_TTL_SECONDS: z.coerce.number().int().min(60).max(86_400).default(900),
    /** Single-use web links for paying an order from the wallet (ADR-0009). */
    WALLET_LINK_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),

    // ── Email (mock = development/test only) ──
    EMAIL_PROVIDER: z.enum(['mock', 'smtp']).default('mock'),
    /** smtps://user:pass@host:465 or smtp://user:pass@host:587 */
    SMTP_URL: z.string().startsWith('smtp').optional(),
    EMAIL_FROM: z.string().min(3).default('Servora <no-reply@servora.ng>'),

    // ── Documents: storage and malware scanning (local/mock = development/test only) ──
    STORAGE_PROVIDER: z.enum(['local', 's3']).default('local'),
    STORAGE_LOCAL_DIR: z.string().min(1).default('./var/storage'),
    /** Base URL for local-storage links (default API_PUBLIC_URL; the web origin when proxied). */
    STORAGE_PUBLIC_URL: z.url().optional(),
    S3_BUCKET: z.string().min(3).optional(),
    S3_REGION: z.string().min(2).optional(),
    /** For S3-compatible stores (R2, MinIO, Spaces). Default: AWS S3 in S3_REGION. */
    S3_ENDPOINT: z.url().optional(),
    S3_ACCESS_KEY_ID: z.string().optional(),
    S3_SECRET_ACCESS_KEY: z.string().optional(),
    S3_FORCE_PATH_STYLE: bool.default(false),
    S3_SSE: z.enum(['AES256', 'aws:kms']).optional(),
    S3_KMS_KEY_ID: z.string().optional(),
    SCANNER_PROVIDER: z.enum(['mock', 'clamav']).default('mock'),
    CLAMAV_HOST: z.string().min(1).default('localhost'),
    CLAMAV_PORT: z.coerce.number().int().positive().default(3310),
    UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),
    DOWNLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(30).max(3600).default(300),

    // ── Background jobs ──
    OUTBOX_POLL_MS: z.coerce.number().int().min(20).max(60_000).default(1000),
    /** Delays between provider requery attempts for an unresolved transaction. */
    REQUERY_SCHEDULE_SECONDS: z
      .string()
      .default('30,120,300,900,3600')
      .transform((v) => v.split(',').map((n) => Number(n.trim())))
      .pipe(z.array(z.number().int().positive()).min(1).max(20)),
    PAYMENT_VERIFY_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(6),
    SWEEPER_INTERVAL_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),

    OTP_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(300),
    LOGIN_MAX_FAILURES: z.coerce.number().int().min(3).max(20).default(5),
    LOGIN_LOCKOUT_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  })
  .superRefine((env, ctx) => {
    const realEnv = env.APP_ENV === 'staging' || env.APP_ENV === 'production';
    // VMonie has no sandbox: a key is always a live key, in every environment.
    if (env.VMONIE_API_KEY && !env.VMONIE_API_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['VMONIE_API_URL'],
        message: 'required when VMONIE_API_KEY is set',
      });
    }
    if (env.VMONIE_API_KEY && !env.VMONIE_WEBHOOK_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['VMONIE_WEBHOOK_SECRET'],
        message: 'required when VMONIE_API_KEY is set (bill outcomes arrive by webhook)',
      });
    }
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
    for (const key of ['WHATSAPP_PROVIDER', 'EMAIL_PROVIDER'] as const) {
      if ((MOCK_ADAPTER_VALUES as readonly string[]).includes(env[key])) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `mock adapters are not allowed when APP_ENV=${env.APP_ENV}`,
        });
      }
    }
    if (
      env.WHATSAPP_PROVIDER === 'meta' &&
      (!env.WHATSAPP_PHONE_NUMBER_ID ||
        !env.WHATSAPP_ACCESS_TOKEN ||
        !env.WHATSAPP_APP_SECRET ||
        !env.WHATSAPP_VERIFY_TOKEN)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['WHATSAPP_ACCESS_TOKEN'],
        message: 'WhatsApp phone number id, access token, app secret and verify token are required',
      });
    }
    if (env.STORAGE_PROVIDER === 'local') {
      ctx.addIssue({
        code: 'custom',
        path: ['STORAGE_PROVIDER'],
        message: `local storage is not allowed when APP_ENV=${env.APP_ENV}`,
      });
    }
    if (env.SCANNER_PROVIDER === 'mock') {
      ctx.addIssue({
        code: 'custom',
        path: ['SCANNER_PROVIDER'],
        message: `mock adapters are not allowed when APP_ENV=${env.APP_ENV}`,
      });
    }
    if (
      env.STORAGE_PROVIDER === 's3' &&
      (!env.S3_BUCKET || !env.S3_REGION || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['S3_BUCKET'],
        message: 'S3 bucket, region, access key id and secret access key are required',
      });
    }
    if (env.S3_SSE === 'aws:kms' && !env.S3_KMS_KEY_ID) {
      ctx.addIssue({ code: 'custom', path: ['S3_KMS_KEY_ID'], message: 'required for aws:kms' });
    }
    if (env.EMAIL_PROVIDER === 'smtp' && !env.SMTP_URL) {
      ctx.addIssue({ code: 'custom', path: ['SMTP_URL'], message: 'SMTP_URL is required' });
    }
    if (env.VTU_MOCK_ENABLED) {
      ctx.addIssue({
        code: 'custom',
        path: ['VTU_MOCK_ENABLED'],
        message: `mock adapters are not allowed when APP_ENV=${env.APP_ENV}`,
      });
    }
    if (
      env.APP_ENV === 'production' &&
      env.VTPASS_API_KEY &&
      env.VTPASS_BASE_URL.includes('sandbox')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['VTPASS_BASE_URL'],
        message: 'sandbox URL configured in production',
      });
    }
    if (env.PAYSTACK_SECRET_KEY?.startsWith('sk_test_') && env.APP_ENV === 'production') {
      ctx.addIssue({
        code: 'custom',
        path: ['PAYSTACK_SECRET_KEY'],
        message: 'test key configured in production',
      });
    }
    if (
      env.APP_ENV === 'production' &&
      env.MONNIFY_API_KEY &&
      env.MONNIFY_BASE_URL.includes('sandbox')
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['MONNIFY_BASE_URL'],
        message: 'sandbox URL configured in production',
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
  // `KEY=` in an env file means "not set" (Docker and dotenv both pass it as an empty string).
  const cleaned = Object.fromEntries(Object.entries(source).filter(([, v]) => v !== ''));
  const result = envSchema.safeParse(cleaned);
  if (!result.success) {
    // Never echo values: they may be secrets.
    throw new ConfigValidationError(
      result.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`),
    );
  }
  return result.data;
}
