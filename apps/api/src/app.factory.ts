import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import cookieParser from 'cookie-parser';
import { json, raw, urlencoded } from 'express';
import { MAX_UPLOAD_BYTES } from '@servora/shared';
import helmet from 'helmet';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { AppConfig } from './common/config/app-config.js';
import type { Env } from './common/config/env.schema.js';
import { requestContextMiddleware } from './common/context/request-context.middleware.js';
import { ProblemDetailsFilter } from './common/errors/problem-details.filter.js';

export const API_PREFIX = 'api/v1';

export async function createApp(
  envOverrides: Partial<Record<keyof Env, string>> = {},
): Promise<NestExpressApplication> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule.register(envOverrides), {
    bufferLogs: true,
    bodyParser: false,
  });
  const config = app.get(AppConfig);
  app.useLogger(app.get(Logger));

  app.set('trust proxy', config.get('TRUST_PROXY_HOPS'));
  app.disable('x-powered-by');
  app.use(requestContextMiddleware);
  app.use(
    helmet({
      // The API serves JSON only; Swagger UI needs inline assets, so CSP is relaxed only on /api/docs.
      contentSecurityPolicy: false,
      crossOriginResourcePolicy: { policy: 'same-site' },
      hsts: config.isProductionLike ? { maxAge: 31_536_000, includeSubDomains: true } : false,
    }),
  );
  app.use((req: import('express').Request, res: import('express').Response, next: () => void) => {
    if (!req.path.startsWith('/api/docs')) {
      res.setHeader(
        'Content-Security-Policy',
        "default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'",
      );
    }
    res.setHeader('Cache-Control', 'no-store');
    next();
  });
  // Only /api/v1 is served. Anything else gets a plain JSON 404 here, with the headers above, rather
  // than Express's default HTML error page (which replaces them).
  app.use((req: import('express').Request, res: import('express').Response, next: () => void) => {
    if (req.path === `/${API_PREFIX}` || req.path.startsWith(`/${API_PREFIX}/`)) return next();
    res
      .status(404)
      .type('application/problem+json')
      .send(
        JSON.stringify({ type: 'about:blank', title: 'Not Found', status: 404, code: 'NOT_FOUND' }),
      );
  });
  // Development/test local document storage receives files as the raw request body.
  app.use(
    `/${API_PREFIX}/storage/local`,
    raw({ type: () => true, limit: MAX_UPLOAD_BYTES + 1024 }),
  );
  // Raw body is retained for webhook signature verification (Phase 2).
  app.use(
    json({
      limit: '100kb',
      verify: (req, _res, buf) => {
        (req as unknown as { rawBody?: Buffer }).rawBody = buf;
      },
    }),
  );
  app.use(urlencoded({ extended: false, limit: '20kb' }));
  app.use(cookieParser());
  app.enableCors({
    origin: config.corsOrigins,
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-CSRF-Token',
      'X-Auth-Mode',
      'Idempotency-Key',
      'X-Request-Id',
    ],
    exposedHeaders: ['X-Request-Id'],
    maxAge: 600,
  });

  app.setGlobalPrefix(API_PREFIX);
  app.useGlobalFilters(new ProblemDetailsFilter());
  app.enableShutdownHooks();

  if (config.swaggerEnabled) {
    const document = SwaggerModule.createDocument(
      app,
      new DocumentBuilder()
        .setTitle(`${config.get('PLATFORM_NAME')} API`)
        .setDescription(
          'Versioned REST API. Errors use application/problem+json with a stable `code`. ' +
            'Money amounts are strings of integer kobo.',
        )
        .setVersion('1.0')
        .addBearerAuth()
        .addCookieAuth(config.get('COOKIE_SECURE') ? '__Host-svr_at' : 'svr_at')
        .build(),
    );
    SwaggerModule.setup('api/docs', app, document, { jsonDocumentUrl: 'api/docs/openapi.json' });
  }
  return app;
}
