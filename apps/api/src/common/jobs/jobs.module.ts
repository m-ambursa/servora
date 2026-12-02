import { Global, Module } from '@nestjs/common';
import { JobRegistry } from './job-registry.js';
import { JobsController } from './jobs.controller.js';
import { JobsService } from './jobs.service.js';
import { OutboxService } from './outbox.service.js';

@Global()
@Module({
  controllers: [JobsController],
  providers: [JobRegistry, JobsService, OutboxService],
  exports: [JobRegistry, JobsService, OutboxService],
})
export class JobsModule {}
