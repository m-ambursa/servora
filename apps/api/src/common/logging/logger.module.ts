import { LoggerModule as PinoLoggerModule } from 'nestjs-pino';
import type { IncomingMessage } from 'node:http';
import { AppConfig } from '../config/app-config.js';

/** Fields that must never appear in logs (NDPA, PCI, credential hygiene). */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-csrf-token"]',
  'req.headers["x-paystack-signature"]',
  'req.headers["monnify-signature"]',
  'req.headers["x-hub-signature-256"]',
  'res.headers["set-cookie"]',
  '*.password',
  '*.newPassword',
  '*.currentPassword',
  '*.pin',
  '*.code',
  '*.token',
  '*.accessToken',
  '*.refreshToken',
  '*.mfaToken',
  '*.nin',
  '*.secret',
];

export const LoggerModule = PinoLoggerModule.forRootAsync({
  inject: [AppConfig],
  useFactory: (config: AppConfig) => ({
    pinoHttp: {
      level: config.get('LOG_LEVEL'),
      genReqId: (req: IncomingMessage) =>
        (req as IncomingMessage & { id?: string }).id ?? 'unknown',
      customAttributeKeys: { reqId: 'correlationId' },
      redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
      autoLogging: {
        ignore: (req: IncomingMessage) => req.url?.startsWith('/api/v1/health') ?? false,
      },
      serializers: {
        req: (req: { id: string; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          // Strip query strings: they can carry tokens or personal data.
          url: req.url?.split('?')[0],
        }),
      },
      ...(config.get('APP_ENV') === 'development' && prettyAvailable()
        ? { transport: { target: 'pino-pretty', options: { singleLine: true } } }
        : {}),
    },
  }),
});

/** pino-pretty is a dev dependency; production bundles log JSON even if APP_ENV is misconfigured. */
function prettyAvailable(): boolean {
  try {
    import.meta.resolve('pino-pretty');
    return true;
  } catch {
    return false;
  }
}
