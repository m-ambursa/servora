import { randomBytes } from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import type { TicketStatus } from '../../generated/prisma/client.js';
import { WHATSAPP_SENDER, type WhatsAppSender } from '../../integrations/whatsapp/whatsapp.port.js';
import { AuditService } from '../audit/audit.service.js';
import { NotificationService } from '../notifications/notification.service.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function ticketNumber(): string {
  let s = '';
  for (const b of randomBytes(8)) s += ALPHABET[b % ALPHABET.length];
  return `TKT-${s}`;
}

const OPEN_STATUSES: TicketStatus[] = ['OPEN', 'PENDING_CUSTOMER', 'ESCALATED'];

/**
 * Support tickets from the web and WhatsApp. A WhatsApp handover pauses the bot for that
 * conversation (status HUMAN); staff replies go back through the same number while the
 * 24-hour window is open. Internal notes never reach the customer.
 */
@Injectable()
export class SupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationService,
    private readonly audit: AuditService,
    @Inject(WHATSAPP_SENDER) private readonly whatsapp: WhatsAppSender,
  ) {}

  async create(userId: string, input: { subject: string; body: string; orderId?: string }) {
    if (input.orderId) {
      const order = await this.prisma.order.findFirst({ where: { id: input.orderId, userId } });
      if (!order) throw AppError.notFound('ORDER_NOT_FOUND', 'Order not found');
    }
    return this.prisma.supportTicket.create({
      data: {
        ticketNumber: ticketNumber(),
        userId,
        orderId: input.orderId ?? null,
        subject: input.subject,
        channel: 'WEB',
        messages: { create: { authorId: userId, body: input.body } },
      },
    });
  }

  /** Opens (or reuses) the ticket for a WhatsApp conversation and pauses the bot. */
  async openFromWhatsApp(
    tx: PrismaTx,
    conversationId: string,
    userId: string,
    firstMessage: string | null,
  ) {
    const existing = await tx.supportTicket.findFirst({
      where: { conversationId, status: { in: OPEN_STATUSES } },
    });
    await tx.conversation.update({
      where: { id: conversationId },
      data: { status: 'HUMAN', lastFlow: null },
    });
    if (existing) return existing;
    return tx.supportTicket.create({
      data: {
        ticketNumber: ticketNumber(),
        userId,
        conversationId,
        subject: 'WhatsApp support request',
        channel: 'WHATSAPP',
        ...(firstMessage ? { messages: { create: { authorId: userId, body: firstMessage } } } : {}),
      },
    });
  }

  /** A customer message on a ticket (web reply or WhatsApp message during handover). */
  async addCustomerMessage(ticketId: string, userId: string, body: string) {
    const ticket = await this.prisma.supportTicket.findFirst({ where: { id: ticketId, userId } });
    if (!ticket) throw AppError.notFound('TICKET_NOT_FOUND', 'Ticket not found');
    if (ticket.status === 'CLOSED') {
      throw AppError.conflict('TICKET_CLOSED', 'This ticket is closed. Please open a new one.');
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.supportTicketMessage.create({ data: { ticketId, authorId: userId, body } });
      if (ticket.status !== 'OPEN' && ticket.status !== 'ESCALATED') {
        await tx.supportTicket.update({
          where: { id: ticketId },
          data: { status: 'OPEN', resolvedAt: null },
        });
      }
    });
  }

  listMine(userId: string, skip: number, take: number) {
    return Promise.all([
      this.prisma.supportTicket.findMany({
        where: { userId },
        orderBy: { updatedAt: 'desc' },
        skip,
        take,
      }),
      this.prisma.supportTicket.count({ where: { userId } }),
    ]);
  }

  async getMine(userId: string, id: string) {
    const t = await this.prisma.supportTicket.findFirst({
      where: { id, userId },
      include: { messages: { where: { isInternal: false }, orderBy: { createdAt: 'asc' } } },
    });
    if (!t) throw AppError.notFound('TICKET_NOT_FOUND', 'Ticket not found');
    return t;
  }

  // ── Staff ──

  async staffReply(staffId: string, ticketId: string, body: string, internal: boolean) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      include: { conversation: true },
    });
    if (!ticket) throw AppError.notFound('TICKET_NOT_FOUND', 'Ticket not found');
    if (ticket.status === 'CLOSED')
      throw AppError.conflict('TICKET_CLOSED', 'This ticket is closed.');

    const viaWhatsApp =
      !internal && ticket.channel === 'WHATSAPP' && ticket.conversation?.status === 'HUMAN';
    if (viaWhatsApp) {
      const c = ticket.conversation!;
      if (!c.lastInboundAt || Date.now() - c.lastInboundAt.getTime() > 24 * 3_600_000) {
        throw new AppError(
          'WHATSAPP_WINDOW_CLOSED',
          'The customer has not messaged in 24 hours, so WhatsApp only allows approved templates. Reply by phone or email, or wait for the customer to write.',
          HttpStatus.UNPROCESSABLE_ENTITY,
        );
      }
      const { wamid } = await this.whatsapp.send(c.waId, {
        kind: 'text',
        body: `Support: ${body}`,
      });
      await this.prisma.message.create({
        data: {
          conversationId: c.id,
          wamid,
          direction: 'OUT',
          type: 'text',
          contentRedacted: { text: body.slice(0, 1000), staff: true },
          deliveryStatus: 'SENT',
        },
      });
    }
    await this.prisma.$transaction(async (tx) => {
      await tx.supportTicketMessage.create({
        data: { ticketId, authorId: staffId, body, isInternal: internal },
      });
      if (!internal) {
        await tx.supportTicket.update({
          where: { id: ticketId },
          data: { status: 'PENDING_CUSTOMER', assigneeId: ticket.assigneeId ?? staffId },
        });
        if (!viaWhatsApp) {
          await this.notifications.notifyUser(tx, {
            userId: ticket.userId,
            template: 'support.reply',
            payload: { ticketId },
            dedupeKey: `support.reply:${ticketId}:${Date.now()}`,
          });
        }
      }
    });
    return { delivered: viaWhatsApp ? 'WHATSAPP' : internal ? 'INTERNAL' : 'NOTIFICATION' };
  }

  async assign(actorId: string, ticketId: string, assigneeId: string | null) {
    const r = await this.prisma.supportTicket.updateMany({
      where: { id: ticketId },
      data: { assigneeId },
    });
    if (r.count === 0) throw AppError.notFound('TICKET_NOT_FOUND', 'Ticket not found');
    await this.audit.recordSafely({
      action: 'support.assign',
      actorId,
      entityType: 'support_ticket',
      entityId: ticketId,
      after: { assigneeId },
    });
  }

  async setStatus(
    actorId: string,
    ticketId: string,
    status: 'RESOLVED' | 'CLOSED' | 'ESCALATED' | 'OPEN',
  ) {
    const ticket = await this.prisma.supportTicket.findUnique({
      where: { id: ticketId },
      include: { conversation: true },
    });
    if (!ticket) throw AppError.notFound('TICKET_NOT_FOUND', 'Ticket not found');
    const done = status === 'RESOLVED' || status === 'CLOSED';
    await this.prisma.$transaction(async (tx) => {
      await tx.supportTicket.update({
        where: { id: ticketId },
        data: { status, resolvedAt: done ? new Date() : null },
      });
      // Hand the chat back to the bot.
      if (done && ticket.conversation?.status === 'HUMAN') {
        await tx.conversation.update({
          where: { id: ticket.conversation.id },
          data: { status: 'BOT' },
        });
      }
    });
    if (done && ticket.conversation?.status === 'HUMAN') {
      const c = ticket.conversation;
      if (c.lastInboundAt && Date.now() - c.lastInboundAt.getTime() < 24 * 3_600_000) {
        await this.whatsapp
          .send(c.waId, {
            kind: 'text',
            body: `Your support chat (${ticket.ticketNumber}) has ended. Reply MENU any time to continue.`,
          })
          .catch(() => undefined);
      }
    }
    await this.audit.recordSafely({
      action: 'support.status',
      actorId,
      entityType: 'support_ticket',
      entityId: ticketId,
      before: { status: ticket.status },
      after: { status },
    });
  }
}
