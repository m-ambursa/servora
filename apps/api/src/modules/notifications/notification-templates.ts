import { Injectable } from '@nestjs/common';
import { formatNaira, SERVICE_REQUEST_TYPE_INFO } from '@servora/shared';
import { EncryptionService } from '../../common/crypto/encryption.service.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';

export const TEMPLATE_CODES = [
  'order.payment_received',
  'order.completed',
  'order.failed',
  'refund.completed',
  'support.reply',
  'provider.low_balance',
  'service_request.updated',
  'service_request.staff_attention',
  'partner.assignment_offered',
  'agent.application_received',
  'agent.status_changed',
  'organization.application_received',
  'organization.status_changed',
  'organization.member_added',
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
      case 'service_request.updated':
        return this.requestUpdated(payload);
      case 'service_request.staff_attention':
        return this.requestAttention(payload);
      case 'partner.assignment_offered':
        return this.assignmentOffered(payload);
      case 'agent.application_received':
      case 'agent.status_changed':
        return this.agent(template as TemplateCode, String(payload.agentId));
      case 'organization.application_received':
      case 'organization.status_changed':
      case 'organization.member_added':
        return this.organization(template as TemplateCode, String(payload.organizationId));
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

  /**
   * Customer updates on assisted-service requests. Only the request number, service name and
   * status: never names, NINs or document contents.
   */
  private async requestUpdated(payload: Record<string, unknown>): Promise<Rendered> {
    const r = await this.prisma.serviceRequest.findUniqueOrThrow({
      where: { id: String(payload.serviceRequestId) },
    });
    const title = SERVICE_REQUEST_TYPE_INFO[r.type].title;
    const ref = `${title} (${r.requestNumber})`;
    const status = String(payload.status);
    const lines: Record<string, { title: string; body: string }> = {
      SUBMITTED: {
        title: 'Request received',
        body: `We received your payment and your request ${ref}. Our team will review it shortly.`,
      },
      UNDER_REVIEW: { title: 'Request under review', body: `Our team is reviewing ${ref}.` },
      AWAITING_CUSTOMER_INFO: {
        title: 'We need more information',
        body: `We need more information to continue with ${ref}. Please open the request to reply.`,
      },
      ASSIGNED: {
        title: 'Partner assigned',
        body: `An accredited partner has been assigned to ${ref}.`,
      },
      IN_PROGRESS: { title: 'Work started', body: `Work has started on ${ref}.` },
      SUBMITTED_TO_AUTHORITY: {
        title: 'Submitted to the authority',
        body: `${ref} has been submitted to the authority. We will update you when they respond.`,
      },
      COMPLETED: {
        title: 'Request completed',
        body: `${ref} is complete. Your documents are ready to download.`,
      },
      REJECTED: {
        title: 'Request rejected',
        body: `${ref} could not be completed. Open the request for the reason and refund details.`,
      },
      CANCELLED: { title: 'Request cancelled', body: `${ref} was cancelled.` },
    };
    const line =
      payload.kind === 'note'
        ? { title: 'New message on your request', body: `There is a new message on ${ref}.` }
        : (lines[status] ?? { title: 'Request updated', body: `${ref} was updated.` });
    const important = ['AWAITING_CUSTOMER_INFO', 'COMPLETED', 'REJECTED'].includes(status);
    return {
      inApp: { ...line, link: `/requests/${r.id}` },
      ...(important && payload.kind !== 'note' ? { sms: line.body } : {}),
      email: { subject: `${line.title} — ${r.requestNumber}`, text: line.body },
      whatsapp: {
        text: line.body,
        template: { name: 'service_request_update', params: [r.requestNumber, line.title] },
      },
    };
  }

  private async requestAttention(payload: Record<string, unknown>): Promise<Rendered> {
    const r = await this.prisma.serviceRequest.findUniqueOrThrow({
      where: { id: String(payload.serviceRequestId) },
    });
    const text = `${r.requestNumber}: ${typeof payload.reason === 'string' ? payload.reason : 'needs attention'}.`;
    const link =
      payload.audience === 'partner'
        ? `/partner/requests/${r.id}`
        : `/admin/service-requests/${r.id}`;
    return {
      inApp: { title: `Request ${r.requestNumber}`, body: text, link },
      email: { subject: `[Servora] ${r.requestNumber} needs attention`, text },
    };
  }

  private async assignmentOffered(payload: Record<string, unknown>): Promise<Rendered> {
    const r = await this.prisma.serviceRequest.findUniqueOrThrow({
      where: { id: String(payload.serviceRequestId) },
    });
    const title = SERVICE_REQUEST_TYPE_INFO[r.type].title;
    const text = `A new ${title.toLowerCase()} request (${r.requestNumber}) has been offered to you. Sign in to the partner portal to accept or decline it.`;
    return {
      inApp: { title: 'New assignment', body: text, link: `/partner/requests/${r.id}` },
      email: { subject: `New assignment — ${r.requestNumber}`, text },
    };
  }

  private async agent(template: TemplateCode, agentId: string): Promise<Rendered> {
    const a = await this.prisma.agent.findUniqueOrThrow({ where: { id: agentId } });
    if (template === 'agent.application_received') {
      const text = `New agent application from ${a.businessName}. Review it in the admin portal.`;
      return {
        inApp: { title: 'Agent application', body: text, link: `/admin/agents/${a.id}` },
        email: { subject: '[Servora] New agent application', text },
      };
    }
    const reason = a.statusReason ? ` Reason: ${a.statusReason}` : '';
    const text =
      a.status === 'APPROVED'
        ? `Your agent account for ${a.businessName} is active (${a.tier.toLowerCase()} tier). Fund your agent wallet and start selling at agent prices.`
        : a.status === 'REJECTED'
          ? `Your agent application for ${a.businessName} was not approved.${reason}`
          : a.status === 'SUSPENDED'
            ? `Your agent account for ${a.businessName} has been suspended.${reason} Contact support if you have questions.`
            : `Your agent application for ${a.businessName} is being reviewed.`;
    return {
      inApp: { title: 'Agent account', body: text, link: '/agent' },
      sms: text,
      email: { subject: 'Your Servora agent account', text },
    };
  }

  private async organization(template: TemplateCode, organizationId: string): Promise<Rendered> {
    const o = await this.prisma.organization.findUniqueOrThrow({ where: { id: organizationId } });
    const link = `/business/${o.id}`;
    if (template === 'organization.application_received') {
      const text = `New business account to verify: ${o.name}${o.rcNumber ? ` (${o.rcNumber})` : ''}.`;
      return {
        inApp: { title: 'Business account', body: text, link: `/admin/organizations/${o.id}` },
        email: { subject: '[Servora] Business account to verify', text },
      };
    }
    if (template === 'organization.member_added') {
      const text = `You have been added to the business account ${o.name} on Servora.`;
      return {
        inApp: { title: 'Business account', body: text, link },
        email: { subject: `You were added to ${o.name}`, text },
      };
    }
    const reason = o.statusReason ? ` Reason: ${o.statusReason}` : '';
    const text =
      o.status === 'ACTIVE'
        ? `${o.name} is verified. Members can now buy with the business wallet.`
        : o.status === 'REJECTED'
          ? `We could not verify ${o.name}.${reason}`
          : o.status === 'SUSPENDED'
            ? `${o.name} has been suspended.${reason}`
            : `${o.name} is waiting for verification.`;
    return {
      inApp: { title: 'Business account', body: text, link },
      email: { subject: `${o.name} — business account update`, text },
    };
  }
}
