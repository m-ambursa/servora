import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { PERMISSIONS } from '@servora/shared';
import { z } from 'zod';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { CurrentUser, RequirePermissions } from '../../common/security/decorators.js';
import type { Principal } from '../../common/security/principal.js';
import { paginated, paginationSchema, skipTake } from '../../common/validation/pagination.js';
import { ApiZodBody, ApiZodQuery, ZodPipe } from '../../common/validation/zod.js';
import { SupportService } from './support.service.js';

const createSchema = z.strictObject({
  subject: z.string().trim().min(4).max(200),
  body: z.string().trim().min(5).max(4000),
  orderId: z.uuid().optional(),
});
const messageSchema = z.strictObject({ body: z.string().trim().min(1).max(4000) });
const staffReplySchema = messageSchema.extend({ internal: z.boolean().default(false) });
const assignSchema = z.strictObject({ assigneeId: z.uuid().nullable() });
const statusSchema = z.strictObject({
  status: z.enum(['OPEN', 'ESCALATED', 'RESOLVED', 'CLOSED']),
});
const adminList = paginationSchema.extend({
  status: z.enum(['OPEN', 'PENDING_CUSTOMER', 'ESCALATED', 'RESOLVED', 'CLOSED']).optional(),
  channel: z.enum(['WEB', 'WHATSAPP']).optional(),
  assignedToMe: z.enum(['true', 'false']).optional(),
});

function ticketDto(t: {
  id: string;
  ticketNumber: string;
  subject: string;
  status: string;
  priority: string;
  channel: string;
  orderId: string | null;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: t.id,
    ticketNumber: t.ticketNumber,
    subject: t.subject,
    status: t.status,
    priority: t.priority,
    channel: t.channel,
    orderId: t.orderId,
    createdAt: t.createdAt.toISOString(),
    updatedAt: t.updatedAt.toISOString(),
  };
}

@ApiTags('support')
@Controller('support/tickets')
export class SupportController {
  constructor(private readonly support: SupportService) {}

  @Post()
  @ApiOperation({ summary: 'Open a support ticket' })
  @ApiZodBody(createSchema)
  async create(
    @CurrentUser() user: Principal,
    @Body(new ZodPipe(createSchema)) body: z.output<typeof createSchema>,
  ) {
    return ticketDto(await this.support.create(user.userId, body));
  }

  @Get()
  @ApiZodQuery(paginationSchema)
  async list(
    @CurrentUser() user: Principal,
    @Query(new ZodPipe(paginationSchema)) q: z.output<typeof paginationSchema>,
  ) {
    const { skip, take } = skipTake(q.page, q.pageSize);
    const [rows, total] = await this.support.listMine(user.userId, skip, take);
    return paginated(rows.map(ticketDto), total, q.page, q.pageSize);
  }

  @Get(':id')
  async get(@CurrentUser() user: Principal, @Param('id', new ParseUUIDPipe()) id: string) {
    const t = await this.support.getMine(user.userId, id);
    return {
      ...ticketDto(t),
      messages: t.messages.map((m) => ({
        id: m.id,
        body: m.body,
        fromSupport: m.authorId !== user.userId,
        createdAt: m.createdAt.toISOString(),
      })),
    };
  }

  @Post(':id/messages')
  @HttpCode(HttpStatus.NO_CONTENT)
  @ApiZodBody(messageSchema)
  async reply(
    @CurrentUser() user: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(messageSchema)) body: z.output<typeof messageSchema>,
  ) {
    await this.support.addCustomerMessage(id, user.userId, body.body);
  }
}

/** Support inbox for staff: web tickets and WhatsApp handovers in one place. */
@ApiTags('admin')
@Controller('admin/support/tickets')
export class AdminSupportController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly support: SupportService,
  ) {}

  @Get()
  @RequirePermissions(PERMISSIONS.SUPPORT_READ)
  @ApiZodQuery(adminList)
  async list(
    @CurrentUser() actor: Principal,
    @Query(new ZodPipe(adminList)) q: z.output<typeof adminList>,
  ) {
    const where = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.channel ? { channel: q.channel } : {}),
      ...(q.assignedToMe === 'true' ? { assigneeId: actor.userId } : {}),
    };
    const [rows, total] = await Promise.all([
      this.prisma.supportTicket.findMany({
        where,
        orderBy: [{ priority: 'desc' }, { updatedAt: 'desc' }],
        ...skipTake(q.page, q.pageSize),
      }),
      this.prisma.supportTicket.count({ where }),
    ]);
    return paginated(
      rows.map((t) => ({ ...ticketDto(t), assigneeId: t.assigneeId, userId: t.userId })),
      total,
      q.page,
      q.pageSize,
    );
  }

  @Get(':id')
  @RequirePermissions(PERMISSIONS.SUPPORT_READ)
  async get(@Param('id', new ParseUUIDPipe()) id: string) {
    const t = await this.prisma.supportTicket.findUnique({
      where: { id },
      include: {
        messages: { orderBy: { createdAt: 'asc' } },
        user: {
          select: {
            id: true,
            phone: true,
            email: true,
            customerProfile: { select: { firstName: true, lastName: true } },
          },
        },
        conversation: { include: { messages: { orderBy: { createdAt: 'desc' }, take: 50 } } },
      },
    });
    if (!t) throw AppError.notFound('TICKET_NOT_FOUND', 'Ticket not found');
    return {
      ...ticketDto(t),
      assigneeId: t.assigneeId,
      customer: {
        id: t.user.id,
        phone: t.user.phone,
        email: t.user.email,
        name: t.user.customerProfile
          ? `${t.user.customerProfile.firstName} ${t.user.customerProfile.lastName}`.trim()
          : null,
      },
      messages: t.messages.map((m) => ({
        id: m.id,
        authorId: m.authorId,
        body: m.body,
        internal: m.isInternal,
        createdAt: m.createdAt.toISOString(),
      })),
      whatsapp: t.conversation
        ? {
            status: t.conversation.status,
            lastInboundAt: t.conversation.lastInboundAt?.toISOString() ?? null,
            transcript: t.conversation.messages.reverse().map((m) => ({
              direction: m.direction,
              type: m.type,
              content: m.contentRedacted,
              at: m.createdAt.toISOString(),
            })),
          }
        : null,
    };
  }

  @Post(':id/messages')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PERMISSIONS.SUPPORT_RESPOND)
  @ApiZodBody(staffReplySchema)
  reply(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(staffReplySchema)) body: z.output<typeof staffReplySchema>,
  ) {
    return this.support.staffReply(actor.userId, id, body.body, body.internal);
  }

  @Patch(':id/assignee')
  @RequirePermissions(PERMISSIONS.SUPPORT_RESPOND)
  @ApiZodBody(assignSchema)
  async assign(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(assignSchema)) body: z.output<typeof assignSchema>,
  ) {
    await this.support.assign(actor.userId, id, body.assigneeId);
    return { id, assigneeId: body.assigneeId };
  }

  @Patch(':id/status')
  @RequirePermissions(PERMISSIONS.SUPPORT_RESPOND)
  @ApiZodBody(statusSchema)
  async status(
    @CurrentUser() actor: Principal,
    @Param('id', new ParseUUIDPipe()) id: string,
    @Body(new ZodPipe(statusSchema)) body: z.output<typeof statusSchema>,
  ) {
    if (body.status === 'ESCALATED' && !actor.permissions.has(PERMISSIONS.SUPPORT_ESCALATE)) {
      throw AppError.forbidden();
    }
    await this.support.setStatus(actor.userId, id, body.status);
    return { id, status: body.status };
  }
}
