import { Controller, Get, HttpCode, HttpStatus, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PERMISSIONS } from '@servora/shared';
import { AuditService } from '../../modules/audit/audit.service.js';
import { AppError } from '../errors/app-error.js';
import { RequirePermissions } from '../security/decorators.js';
import { JobsService } from './jobs.service.js';

/** Minimal queue console (in place of Bull Board: no extra UI surface or auth integration to secure). */
@ApiTags('admin')
@Controller('admin/jobs')
export class JobsController {
  constructor(
    private readonly jobs: JobsService,
    private readonly audit: AuditService,
  ) {}

  @Get('queues')
  @RequirePermissions(PERMISSIONS.JOBS_READ)
  @ApiOperation({ summary: 'Queue depths and pending outbox events' })
  queues() {
    return this.jobs.queueStats();
  }

  @Get('dead-letter')
  @RequirePermissions(PERMISSIONS.JOBS_READ)
  @ApiOperation({ summary: 'Jobs that exhausted their retries' })
  async deadLetters() {
    return { items: await this.jobs.deadLetters() };
  }

  @Post('dead-letter/:id/retry')
  @HttpCode(HttpStatus.ACCEPTED)
  @RequirePermissions(PERMISSIONS.JOBS_MANAGE)
  @ApiOperation({ summary: 'Re-enqueue a dead-lettered job' })
  async retry(@Param('id') id: string) {
    if (!/^[\w-]{1,64}$/.test(id)) throw AppError.notFound('JOB_NOT_FOUND', 'Job not found');
    const ok = await this.jobs.retryDeadLetter(id);
    if (!ok) throw AppError.notFound('JOB_NOT_FOUND', 'Job not found');
    await this.audit.record({ action: 'jobs.dead_letter.retry', entityType: 'job', entityId: id });
    return { retried: true };
  }
}
