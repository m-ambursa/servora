import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import type { NotificationChannel } from '../../generated/prisma/client.js';
import { AppConfig } from '../../common/config/app-config.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { PrismaService, type PrismaTx } from '../../common/prisma/prisma.service.js';
import { EMAIL_SENDER, type EmailSender } from '../../integrations/email/email.port.js';
import { SMS_SENDER, type SmsSender } from '../../integrations/sms/sms.port.js';
import { WHATSAPP_SENDER, type WhatsAppSender } from '../../integrations/whatsapp/whatsapp.port.js';
import { NotificationRenderer, type TemplateCode } from './notification-templates.js';

const WINDOW_MS = 24 * 3_600_000;

export function waIdFromPhone(e164: string): string {
  return e164.replace(/^\+/, '');
}

/**
 * Notifications: one row per (event, channel) with a unique dedupe key, created in the same
 * transaction as an outbox event, then delivered by the `notifications` queue with retries.
 * In-app rows are complete on creation. Channel choice follows the customer's preferences.
 */
@Injectable()
export class NotificationService implements OnModuleInit {
  private readonly logger = new Logger(NotificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobRegistry,
    private readonly outbox: OutboxService,
    private readonly renderer: NotificationRenderer,
    private readonly config: AppConfig,
    @Inject(SMS_SENDER) private readonly sms: SmsSender,
    @Inject(EMAIL_SENDER) private readonly email: EmailSender,
    @Inject(WHATSAPP_SENDER) private readonly whatsapp: WhatsAppSender,
  ) {}

  onModuleInit(): void {
    this.jobs.register<{ notificationId: string }>({
      topic: 'notification.send',
      queue: 'notifications',
      attempts: 5,
      backoffMs: 10_000,
      handler: (p) => this.deliver(p.notificationId),
      onExhausted: async (p, err) => {
        await this.prisma.notification.update({
          where: { id: p.notificationId },
          data: { status: 'FAILED', lastError: err.message.slice(0, 500) },
        });
      },
    });
    for (const topic of ['order.payment_received', 'order.completed', 'order.failed'] as const) {
      this.jobs.register<{ orderId: string }>({
        topic,
        queue: 'notifications',
        handler: async (p) => {
          const order = await this.prisma.order.findUniqueOrThrow({ where: { id: p.orderId } });
          await this.notifyUser(null, {
            userId: order.userId,
            template: topic,
            payload: { orderId: order.id },
            dedupeKey: `${topic}:${order.id}`,
            preferWhatsapp: order.channel === 'WHATSAPP',
          });
        },
      });
    }
    this.jobs.register<{ refundId: string; orderId: string }>({
      topic: 'refund.completed',
      queue: 'notifications',
      handler: async (p) => {
        const order = await this.prisma.order.findUniqueOrThrow({ where: { id: p.orderId } });
        await this.notifyUser(null, {
          userId: order.userId,
          template: 'refund.completed',
          payload: { refundId: p.refundId },
          dedupeKey: `refund.completed:${p.refundId}`,
          preferWhatsapp: order.channel === 'WHATSAPP',
        });
      },
    });
  }

  /** Is the customer inside WhatsApp's 24-hour window (free-form messages allowed)? */
  async inWhatsAppWindow(waId: string): Promise<boolean> {
    const c = await this.prisma.conversation.findFirst({
      where: { waId, lastInboundAt: { gt: new Date(Date.now() - WINDOW_MS) } },
      select: { id: true },
    });
    return c !== null;
  }

  async notifyUser(
    tx: PrismaTx | null,
    input: {
      userId: string;
      template: TemplateCode;
      payload: Record<string, string>;
      dedupeKey: string;
      preferWhatsapp?: boolean;
    },
  ): Promise<void> {
    const db = tx ?? this.prisma;
    const user = await db.user.findUnique({
      where: { id: input.userId },
      include: { customerProfile: true },
    });
    if (!user || user.status === 'CLOSED') return;
    const prefs = user.customerProfile ?? {
      notifyWhatsapp: true,
      notifySms: true,
      notifyEmail: true,
    };
    const rendered = await this.renderer.render(input.template, input.payload, false);
    const channels: Array<{ channel: NotificationChannel; recipient: string }> = [
      { channel: 'IN_APP', recipient: user.id },
    ];
    let whatsapp = false;
    if (rendered.whatsapp && user.phone && prefs.notifyWhatsapp) {
      const waId = waIdFromPhone(user.phone);
      // WhatsApp only for customers who use it: they ordered there or have chatted with us.
      const chatted =
        input.preferWhatsapp || (await db.conversation.count({ where: { waId } })) > 0;
      if (chatted) {
        channels.push({ channel: 'WHATSAPP', recipient: waId });
        whatsapp = true;
      }
    }
    if (rendered.sms && user.phone && prefs.notifySms && !whatsapp)
      channels.push({ channel: 'SMS', recipient: user.phone });
    if (rendered.email && user.email && prefs.notifyEmail)
      channels.push({ channel: 'EMAIL', recipient: user.email });
    await this.create(tx, input.userId, input.template, input.payload, input.dedupeKey, channels);
  }

  /** In-app + email to every active staff member holding `permission`. */
  async notifyStaff(
    permission: string,
    template: TemplateCode,
    payload: Record<string, string>,
    dedupeKey: string,
  ): Promise<void> {
    const staff = await this.prisma.user.findMany({
      where: {
        status: 'ACTIVE',
        roles: {
          some: {
            role: { isStaff: true, permissions: { some: { permission: { code: permission } } } },
          },
        },
      },
      select: { id: true, email: true },
    });
    for (const s of staff) {
      const channels: Array<{ channel: NotificationChannel; recipient: string }> = [
        { channel: 'IN_APP', recipient: s.id },
      ];
      if (s.email) channels.push({ channel: 'EMAIL', recipient: s.email });
      await this.create(null, s.id, template, payload, `${dedupeKey}:${s.id}`, channels);
    }
  }

  private async create(
    tx: PrismaTx | null,
    userId: string,
    template: string,
    payload: Record<string, string>,
    dedupeKey: string,
    channels: Array<{ channel: NotificationChannel; recipient: string }>,
  ): Promise<void> {
    const write = async (db: PrismaTx) => {
      for (const c of channels) {
        const key = `${dedupeKey}:${c.channel}`.slice(0, 160);
        const inApp = c.channel === 'IN_APP';
        const row = await db.notification.upsert({
          where: { dedupeKey: key },
          create: {
            userId,
            channel: c.channel,
            template,
            recipient: c.recipient,
            payload,
            dedupeKey: key,
            status: inApp ? 'SENT' : 'QUEUED',
            sentAt: inApp ? new Date() : null,
          },
          update: {},
        });
        if (!inApp && row.status === 'QUEUED') {
          await this.outbox.add(db, {
            topic: 'notification.send',
            dedupeKey: `notification.send:${row.id}`,
            payload: { notificationId: row.id },
          });
        }
      }
    };
    if (tx) await write(tx);
    else await this.prisma.$transaction(write);
  }

  async deliver(notificationId: string): Promise<void> {
    const n = await this.prisma.notification.findUnique({ where: { id: notificationId } });
    if (!n || n.status !== 'QUEUED') return;
    const rendered = await this.renderer.render(
      n.template,
      n.payload as Record<string, unknown>,
      true,
    );
    try {
      switch (n.channel) {
        case 'SMS':
          if (!rendered.sms) break;
          await this.sms.send(n.recipient, rendered.sms);
          break;
        case 'EMAIL':
          if (!rendered.email) break;
          await this.email.send({ to: n.recipient, ...rendered.email });
          break;
        case 'WHATSAPP': {
          if (!rendered.whatsapp) break;
          const open = await this.inWhatsAppWindow(n.recipient);
          const message = open
            ? ({ kind: 'text', body: rendered.whatsapp.text } as const)
            : ({
                kind: 'template',
                name: rendered.whatsapp.template.name,
                language: this.config.get('WHATSAPP_TEMPLATE_LANGUAGE'),
                bodyParams: rendered.whatsapp.template.params,
              } as const);
          const { wamid } = await this.whatsapp.send(n.recipient, message);
          const conversation = await this.prisma.conversation.findFirst({
            where: { waId: n.recipient },
            orderBy: { createdAt: 'desc' },
          });
          if (conversation) {
            await this.prisma.message.create({
              data: {
                conversationId: conversation.id,
                wamid,
                direction: 'OUT',
                type: message.kind,
                // Transcripts never keep tokens.
                contentRedacted: { notification: n.template, mode: open ? 'text' : 'template' },
                deliveryStatus: 'SENT',
              },
            });
          }
          break;
        }
        case 'IN_APP':
          break;
      }
    } catch (err) {
      await this.prisma.notification.update({
        where: { id: n.id },
        data: { attempts: { increment: 1 }, lastError: (err as Error).message.slice(0, 500) },
      });
      this.logger.warn(
        { err, notificationId: n.id, channel: n.channel },
        'Notification delivery failed',
      );
      throw err;
    }
    await this.prisma.notification.update({
      where: { id: n.id },
      data: { status: 'SENT', sentAt: new Date(), attempts: { increment: 1 }, lastError: null },
    });
  }
}
