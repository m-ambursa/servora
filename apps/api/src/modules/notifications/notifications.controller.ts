import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { CurrentUser } from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema, skipTake } from '../../common/validation/pagination.js';
import { ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { NotificationRenderer } from './notification-templates.js';

const listQuery = paginationSchema.extend({ unread: z.enum(['true', 'false']).optional() });

/** In-app notifications for the signed-in user. */
@ApiTags('notifications')
@Controller('notifications')
export class NotificationsController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly renderer: NotificationRenderer,
  ) {}

  @Get()
  @ApiZodQuery(listQuery)
  async list(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(listQuery)) q: z.output<typeof listQuery>,
  ) {
    const where = {
      userId: user.userId,
      channel: 'IN_APP' as const,
      ...(q.unread === 'true' ? { readAt: null } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.notification.count({ where }),
    ]);
    const items = [];
    for (const n of rows) {
      const r = await this.renderer
        .render(n.template, n.payload as Record<string, unknown>, false)
        .catch(() => null);
      if (!r) continue;
      items.push({
        id: n.id,
        template: n.template,
        ...r.inApp,
        createdAt: n.createdAt.toISOString(),
        readAt: n.readAt?.toISOString() ?? null,
      });
    }
    return paginated(items, total, q.page, q.pageSize);
  }

  @Get('unread-count')
  async unread(@CurrentUser() user: Principal) {
    return {
      count: await this.prisma.notification.count({
        where: { userId: user.userId, channel: 'IN_APP', readAt: null },
      }),
    };
  }

  @Post(':id/read')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiOperation({ summary: 'Mark one notification read' })
  async read(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    const r = await this.prisma.notification.updateMany({
      where: { id, userId: user.userId, channel: 'IN_APP' },
      data: { readAt: new Date() },
    });
    if (r.count === 0) throw AppError.notFound('NOTIFICATION_NOT_FOUND', 'Notification not found');
  }

  @Post('read-all')
  @HttpCode(HttpStatus.NO_CONTENT)
  async readAll(@CurrentUser() user: Principal) {
    await this.prisma.notification.updateMany({
      where: { userId: user.userId, channel: 'IN_APP', readAt: null },
      data: { readAt: new Date() },
    });
  }
}
