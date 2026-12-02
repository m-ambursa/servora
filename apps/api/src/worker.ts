import 'dotenv/config';
import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { Logger } from 'nestjs-pino';
import { AppModule } from './app.module.js';
import { ConfigValidationError } from './common/config/env.schema.js';
import { JobsService } from './common/jobs/jobs.service.js';

/** Background worker process: outbox relay, BullMQ consumers and repeatable schedules. */
async function bootstrap(): Promise<void> {
  const app = await NestFactory.createApplicationContext(AppModule.register(), {
    bufferLogs: true,
  });
  app.useLogger(app.get(Logger));
  app.enableShutdownHooks();
  await app.get(JobsService).startWorkers();
}

bootstrap().catch((err: unknown) => {
  console.error(err instanceof ConfigValidationError ? err.message : err);
  process.exit(1);
});
