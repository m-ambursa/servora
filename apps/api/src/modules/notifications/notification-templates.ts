import { Injectable } from '@nestjs/common';
import { formatNaira } from '@servora/shared';
import { EncryptionService } from '../../common/crypto/encryption.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';

export const TEMPLATE_CODES = [
  'order.payment_received',
  'order.completed',
  'order.failed',
  'refund.completed',
  'support.reply',
  'provider.low_balance',
] as const;
export type TemplateCode = (typeof TEMPLATE_CODES)[number];

/** Rendered content per channel. A missing channel means the template is not sent there. */
export interface Rendered {
  inApp: { title: string; body: string; link?: string };
  sms?: string;
  email?: { subject: string; text: string };
  /**
   * `text` is used inside WhatsApp's 24-hour customer-service window; outside it only the
   * pre-approved `template` may be sent (names must match templates approved in Meta Business).
   */
  whatsapp?: { text: string; template: { name: string; params: string[] } };
}

/**
 * Renders notifications from live data at send/read time. Payloads hold ids only, so nothing
 * sensitive is copied into the notifications table; electricity tokens are decrypted only when
 * rendering for delivery (`withSecrets`), never for the in-app list.
 */
@Injectable()
export class NotificationRenderer {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: EncryptionService,
  ) {}

  async render(
    template: string,
    payload: Record<string, unknown>,
    withSecrets: boolean,
  ): Promise<Rendered> {
    switch (template as TemplateCode) {
      case 'order.payment_received':
      case 'order.completed':
      case 'order.failed':
        return this.order(template as TemplateCode, String(payload.orderId), withSecrets);
      case 'refund.completed':
        return this.refund(String(payload.refundId));
      case 'support.reply':
        return this.supportReply(String(payload.ticketId));
      case 'provider.low_balance':
        return this.lowBalance(payload);
      default:
        throw new Error(`Unknown notification template ${template}`);
    }
  }

  private async order(
    template: TemplateCode,
    orderId: string,
    withSecrets: boolean,
  ): Promise<Rendered> {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: {
        service: true,
        items: { include: { product: true } },
        providerTransactions: { where: { status: 'SUCCESS' } },
      },
    });
    const total = formatNaira(order.totalKobo);
    const product = order.items[0]?.product.name ?? order.service.name;
    const b = (order.beneficiary ?? {}) as Record<string, string>;
    const to = b.phone ?? b.meterNumber ?? b.smartcardNumber;
    const forWhom = to ? ` for ${to}` : '';
    const link = `/orders/${order.id}`;

    if (template === 'order.payment_received') {
      const text = `Payment of ${total} received for ${order.service.name} (${order.orderNumber}). We're delivering it now.`;
      return {
        inApp: { title: 'Payment received', body: text, link },
        email: { subject: `Payment received — ${order.orderNumber}`, text },
        whatsapp: {
          text,
          template: { name: 'payment_received', params: [order.orderNumber, total] },
        },
      };
    }

    if (template === 'order.failed') {
      const text = `We couldn't complete ${product}${forWhom} (${order.orderNumber}). Your ${total} is being refunded — you don't need to do anything.`;
      return {
        inApp: { title: `${order.service.name} not delivered`, body: text, link },
        sms: text,
        email: { subject: `Order ${order.orderNumber} could not be completed`, text },
        whatsapp: { text, template: { name: 'order_failed', params: [order.orderNumber, total] } },
      };
    }

    // order.completed
    const ptx = order.providerTransactions.find((p) => p.tokenEnc);
    const token =
      withSecrets && ptx?.tokenEnc ? this.crypto.decrypt(ptx.tokenEnc, `token:${ptx.id}`) : null;
    const units = ptx?.units ?? null;
    const base = `${product}${forWhom} was successful. Amount: ${total}. Ref: ${order.orderNumber}.`;
    const tokenLine = token ? `\nToken: ${token}${units ? ` (${units})` : ''}` : '';
    const text = `${base}${tokenLine}`;
    return {
      inApp: {
        title: `${order.service.name} successful`,
        body: ptx?.tokenEnc ? `${base} Your token is in the order details.` : base,
        link,
      },
      // SMS costs money: only for tokens, which customers must not miss.
      ...(token ? { sms: text } : {}),
      email: { subject: `Receipt — ${order.orderNumber}`, text },
      whatsapp: {
        text,
        template: token
          ? { name: 'electricity_token', params: [order.orderNumber, token, units ?? '-'] }
          : { name: 'order_completed', params: [order.service.name, total, order.orderNumber] },
      },
    };
  }

  private async refund(refundId: string): Promise<Rendered> {
    const refund = await this.prisma.refund.findUniqueOrThrow({
      where: { id: refundId },
      include: { order: true },
    });
    const amount = formatNaira(refund.amountKobo);
    const where = refund.destination === 'WALLET' ? 'your wallet' : 'your original payment method';
    const text = `${amount} has been refunded to ${where} for order ${refund.order.orderNumber}.`;
    return {
      inApp: { title: 'Refund completed', body: text, link: `/orders/${refund.orderId}` },
      sms: text,
      email: { subject: `Refund for ${refund.order.orderNumber}`, text },
      whatsapp: {
        text,
        template: { name: 'refund_completed', params: [amount, refund.order.orderNumber] },
      },
    };
  }

  private async supportReply(ticketId: string): Promise<Rendered> {
    const t = await this.prisma.supportTicket.findUniqueOrThrow({ where: { id: ticketId } });
    const text = `Our support team replied to your ticket ${t.ticketNumber}.`;
    return {
      inApp: { title: 'Support replied', body: text, link: `/support/${t.id}` },
      email: {
        subject: `Re: ${t.subject} [${t.ticketNumber}]`,
        text: `${text} Sign in to read and reply.`,
      },
    };
  }

  private async lowBalance(payload: Record<string, unknown>): Promise<Rendered> {
    const p = await this.prisma.serviceProvider.findUniqueOrThrow({
      where: { id: String(payload.providerId) },
    });
    const bal =
      typeof payload.balanceKobo === 'string'
        ? formatNaira(BigInt(payload.balanceKobo))
        : 'unknown';
    const threshold =
      p.lowBalanceThresholdKobo === null ? 'not set' : formatNaira(p.lowBalanceThresholdKobo);
    const text = `${p.code} float is low (balance ${bal}, threshold ${threshold}). Purchases may start failing over or failing until it is topped up.`;
    return {
      inApp: {
        title: `Provider float low: ${p.code}`,
        body: text,
        link: `/admin/providers/${p.id}`,
      },
      email: { subject: `[Servora] ${p.code} float low`, text },
    };
  }
}
