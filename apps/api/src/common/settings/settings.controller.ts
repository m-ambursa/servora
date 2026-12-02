import { Body, Controller, Get, Param, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { AuditService } from '../../modules/audit/audit.service.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { CurrentUser, RequirePermissions, RequireStepUp } from '../security/decorators.js';
import type { Principal } from '../security/principal.js';
import { ApiZodBody, ZodPipe } from '../validation/zod.js';
import { SettingsService } from './settings.service.js';

const setSchema = z.strictObject({ value: z.unknown(), reason: z.string().trim().min(5).max(500) });

@ApiTags('admin')
@Controller('admin/settings')
export class SettingsController {
  constructor(
    private readonly settings: SettingsService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  @RequirePermissions(PERMISSIONS.SETTINGS_READ)
  async list() {
    return { settings: await this.settings.list() };
  }

  @Put(':key')
  @RequirePermissions(PERMISSIONS.SETTINGS_MANAGE)
  @RequireStepUp()
  @ApiZodBody(setSchema)
  async set(
    @CurrentUser() actor: Principal,
    @Param('key') key: string,
    @Body(new ZodPipe(setSchema)) body: z.output<typeof setSchema>,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const { before, after } = await this.settings.set(key, body.value, actor.userId, tx);
      await this.audit.record(
        {
          action: 'settings.update',
          entityType: 'system_setting',
          entityId: key,
          before: before as never,
          after,
          metadata: { reason: body.reason },
        },
        tx,
      );
      return { key, value: after };
    });
  }
}
