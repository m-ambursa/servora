// Starts everything the e2e suite needs: a fresh database, fake Paystack, the API and the
// worker (built output). Playwright waits for the API health check, then starts Next.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { startFakePaystack } from './fake-paystack.mjs';
import { PORTS } from './constants.mjs';

const apiDir = fileURLToPath(new URL('../../../api/', import.meta.url));
const adminUrl = new URL(
  process.env.TEST_DATABASE_ADMIN_URL ?? 'postgresql://servora:servora@localhost:5432/postgres',
);
const dbUrl = new URL(adminUrl);
dbUrl.pathname = '/servora_e2e';
const paystackSecret = `sk_test_e2e_${randomBytes(8).toString('hex')}`;

const env = {
  ...process.env,
  APP_ENV: 'test',
  PORT: String(PORTS.api),
  DATABASE_URL: dbUrl.toString(),
  REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379',
  REDIS_KEY_PREFIX: `e2e-${Date.now()}:`,
  JWT_ACCESS_SECRET: randomBytes(48).toString('base64'),
  ENCRYPTION_KEY: randomBytes(32).toString('base64'),
  HMAC_KEY: randomBytes(32).toString('base64'),
  COOKIE_SECURE: 'false',
  TRUST_PROXY_HOPS: '1',
  LOG_LEVEL: process.env.E2E_API_LOG_LEVEL ?? 'warn',
  SMS_PROVIDER: 'mock',
  EMAIL_PROVIDER: 'mock',
  WHATSAPP_PROVIDER: 'mock',
  VTU_MOCK_ENABLED: 'true',
  SWAGGER_ENABLED: 'false',
  WEB_APP_URL: `http://localhost:${PORTS.web}`,
  CORS_ORIGINS: `http://localhost:${PORTS.web}`,
  PAYSTACK_SECRET_KEY: paystackSecret,
  PAYSTACK_BASE_URL: `http://127.0.0.1:${PORTS.paystack}`,
  PAYMENT_CALLBACK_URL: `http://localhost:${PORTS.web}/payments/callback`,
  // Documents: local signed URLs through the web origin (as the browser sees it), mock scanner.
  STORAGE_PROVIDER: 'local',
  STORAGE_LOCAL_DIR: mkdtempSync(join(tmpdir(), 'servora-e2e-storage-')),
  STORAGE_PUBLIC_URL: `http://localhost:${PORTS.web}`,
  SCANNER_PROVIDER: 'mock',
};

function run(cmd, args) {
  const r = spawnSync(cmd, args, { cwd: apiDir, env, stdio: 'inherit' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed`);
}

// A dedicated throwaway database, recreated each run (same approach as the integration tests).
const requireApi = createRequire(`${apiDir}package.json`);
const pg = (await import(pathToFileURL(requireApi.resolve('pg')).href)).default;
const admin = new pg.Client({ connectionString: adminUrl.toString() });
await admin.connect();
await admin.query('DROP DATABASE IF EXISTS servora_e2e WITH (FORCE)');
await admin.query('CREATE DATABASE servora_e2e');
await admin.end();

run('npx', ['prisma', 'migrate', 'deploy']);
run('npx', ['prisma', 'db', 'seed']);
run('node', [fileURLToPath(new URL('./prepare.mjs', import.meta.url))]);

await startFakePaystack({
  port: PORTS.paystack,
  secret: paystackSecret,
  webhookUrl: `http://127.0.0.1:${PORTS.api}/api/v1/webhooks/paystack`,
});

const children = ['dist/main.js', 'dist/worker.js'].map((entry) =>
  spawn('node', ['--enable-source-maps', entry], { cwd: apiDir, env, stdio: 'inherit' }),
);
const stop = () => {
  for (const c of children) c.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
for (const c of children) c.on('exit', (code) => code && code !== 0 && process.exit(code));
console.warn('[e2e] stack running');
