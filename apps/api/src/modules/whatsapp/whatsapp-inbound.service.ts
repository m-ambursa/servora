import { createHmac, timingSafeEqual } from 'node:crypto';
import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { AppError } from '../../common/errors/app-error.js';
import { OutboxService } from '../../common/jobs/outbox.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { DeliveryStatus } from '../../generated/prisma/client.js';

/** An inbound WhatsApp message reduced to what the bot needs. */
export interface InboundMessage {
  wamid: string;
  from: string;
  timestamp: Date;
  type: string;
  text?: string;
  /** Id of the tapped reply button / list row. */
  replyId?: string;
  replyTitle?: string;
  profileName?: string;
}

const STATUS_MAP: Record<string, DeliveryStatus> = {
  sent: 'SENT',
  delivered: 'DELIVERED',
  read: 'READ',
  failed: 'FAILED',
};

const o = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const a = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const s = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined;

/** Parses Meta's webhook envelope. Exported for tests. */
export function parseWebhook(body: unknown): {
  messages: InboundMessage[];
  statuses: Array<{ wamid: string; status: DeliveryStatus }>;
} {
  const messages: InboundMessage[] = [];
  const statuses: Array<{ wamid: string; status: DeliveryStatus }> = [];
  for (const entry of a(o(body).entry)) {
    for (const change of a(o(entry).changes)) {
      const value = o(o(change).value);
      const names = new Map<string, string>();
      for (const c of a(value.contacts)) {
        const id = s(o(c).wa_id);
        const name = s(o(o(c).profile).name);
        if (id && name) names.set(id, name);
      }
      for (const raw of a(value.messages)) {
        const m = o(raw);
        const wamid = s(m.id);
        const from = s(m.from);
        if (!wamid || !from || !/^\d{6,20}$/.test(from)) continue;
        const ts = Number(s(m.timestamp) ?? m.timestamp);
        const type = s(m.type) ?? 'unknown';
        const msg: InboundMessage = {
          wamid,
          from,
          timestamp: Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000) : new Date(),
          type,
          profileName: names.get(from)?.slice(0, 80),
        };
        if (type === 'text') msg.text = s(o(m.text).body)?.slice(0, 1000);
        if (type === 'interactive') {
          const i = o(m.interactive);
          const reply = o(i.button_reply ?? i.list_reply);
          msg.replyId = s(reply.id)?.slice(0, 256);
          msg.replyTitle = s(reply.title)?.slice(0, 100);
        }
        if (type === 'button') {
          // Quick-reply button on a template message.
          msg.text = s(o(m.button).text)?.slice(0, 100);
        }
        messages.push(msg);
      }
      for (const raw of a(value.statuses)) {
        const st = o(raw);
        const wamid = s(st.id);
        const mapped = STATUS_MAP[s(st.status) ?? ''];
        if (wamid && mapped) statuses.push({ wamid, status: mapped });
      }
    }
  }
  return { messages, statuses };
}

/**
 * Webhook intake: verify the signature over the raw body, de-duplicate by message id, store the
 * message, and queue it for the bot. Returns quickly so Meta does not retry.
 */
@Injectable()
export class WhatsAppInboundService {
  private readonly logger = new Logger(WhatsAppInboundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbox: OutboxService,
    private readonly config: AppConfig,
  ) {}

  verifyChallenge(mode: unknown, token: unknown, challenge: unknown): string {
    const expected = this.config.get('WHATSAPP_VERIFY_TOKEN');
    if (
      mode !== 'subscribe' ||
      typeof token !== 'string' ||
      typeof challenge !== 'string' ||
      !expected ||
      !safeEqual(token, expected)
    ) {
      throw AppError.forbidden('WEBHOOK_VERIFICATION_FAILED', 'Verification failed');
    }
    return challenge;
  }

  assertSignature(raw: Buffer | undefined, header: string | string[] | undefined): void {
    const secret = this.config.get('WHATSAPP_APP_SECRET');
    if (!secret) {
      throw new AppError(
        'WHATSAPP_NOT_CONFIGURED',
        'WhatsApp is not configured.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    const sig = typeof header === 'string' ? header : undefined;
    if (!raw || !sig?.startsWith('sha256='))
      throw AppError.unauthorized('INVALID_SIGNATURE', 'Invalid signature');
    const expected = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
    if (!safeEqual(sig, expected))
      throw AppError.unauthorized('INVALID_SIGNATURE', 'Invalid signature');
  }

  async receive(
    raw: Buffer | undefined,
    signature: string | string[] | undefined,
    body: unknown,
  ): Promise<{ received: number }> {
    this.assertSignature(raw, signature);
    const { messages, statuses } = parseWebhook(body);
    let accepted = 0;
    for (const m of messages) {
      if (await this.store(m)) accepted++;
    }
    for (const st of statuses) {
      // Never move backwards (Meta can deliver "sent" after "read").
      const order: DeliveryStatus[] = ['QUEUED', 'SENT', 'DELIVERED', 'READ'];
      const lower = st.status === 'FAILED' ? order : order.slice(0, order.indexOf(st.status));
      await this.prisma.message.updateMany({
        where: {
          wamid: st.wamid,
          OR: [{ deliveryStatus: null }, { deliveryStatus: { in: lower } }],
        },
        data: { deliveryStatus: st.status },
      });
    }
    return { received: accepted };
  }

  /** Stores one message; false when it was already received (Meta retries deliveries). */
  private async store(m: InboundMessage): Promise<boolean> {
    if (await this.prisma.message.findUnique({ where: { wamid: m.wamid }, select: { id: true } }))
      return false;
    try {
      await this.prisma.$transaction(async (tx) => {
        let conversation = await tx.conversation.findFirst({
          where: { waId: m.from, status: { not: 'CLOSED' } },
          orderBy: { createdAt: 'desc' },
        });
        if (!conversation) {
          const user = await tx.user.findUnique({
            where: { phone: `+${m.from}` },
            include: { customerProfile: true },
          });
          conversation = await tx.conversation.create({
            data: {
              waId: m.from,
              userId: user?.id ?? null,
              customerProfileId: user?.customerProfile?.id ?? null,
            },
          });
        }
        const message = await tx.message.create({
          data: {
            conversationId: conversation.id,
            wamid: m.wamid,
            direction: 'IN',
            type: m.type,
            contentRedacted: {
              ...(m.text !== undefined ? { text: m.text } : {}),
              ...(m.replyId !== undefined
                ? { replyId: m.replyId, title: m.replyTitle ?? null }
                : {}),
              ...(m.profileName ? { profileName: m.profileName } : {}),
              timestamp: m.timestamp.toISOString(),
            },
          },
        });
        await tx.conversation.update({
          where: { id: conversation.id },
          data: { lastInboundAt: m.timestamp },
        });
        await this.outbox.add(tx, {
          topic: 'whatsapp.inbound',
          dedupeKey: `whatsapp.inbound:${m.wamid}`,
          payload: { messageId: message.id },
        });
      });
      return true;
    } catch (err) {
      // Two deliveries of the same message racing: the unique wamid lets one win.
      if ((err as { code?: string }).code === 'P2002') return false;
      this.logger.error({ err }, 'Failed to store WhatsApp message');
      throw err;
    }
  }
}

function safeEqual(x: string, y: string): boolean {
  const a1 = Buffer.from(x);
  const b1 = Buffer.from(y);
  return a1.length === b1.length && timingSafeEqual(a1, b1);
}
