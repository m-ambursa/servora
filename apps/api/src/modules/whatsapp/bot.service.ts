import { randomBytes, randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import argon2 from 'argon2';
import {
  formatNaira,
  guessNetwork,
  maskPhone,
  nairaToKobo,
  normalizeNigerianPhone,
  SERVICE_REQUEST_SLUGS,
  SERVICE_REQUEST_TYPE_INFO,
  type ServiceRequestType,
} from '@servora/shared';
import { AppConfig } from '../../common/config/app-config.js';
import { AppError } from '../../common/errors/app-error.js';
import { JobRegistry } from '../../common/jobs/job-registry.js';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { Principal } from '../../common/security/principal.js';
import type { Conversation } from '../../generated/prisma/client.js';
import {
  type OutboundWhatsApp,
  WHATSAPP_SENDER,
  type WhatsAppSender,
} from '../../integrations/whatsapp/whatsapp.port.js';
import { AuditService } from '../audit/audit.service.js';
import { PricingService } from '../catalogue/pricing.service.js';
import { OrdersService } from '../orders/orders.service.js';
import { humanStatus } from '../service-requests/service-request-state.js';
import { PaymentsService } from '../payments/payments.service.js';
import { SupportService } from '../support/support.service.js';
import {
  CustomerVerificationService,
  maskAccountNumber,
} from '../vtu/customer-verification.service.js';
import { catalogueNetwork } from '../vtu/service-specs.js';
import { BotCatalogue, type BotProduct } from './bot-catalogue.js';
import { type ConversationState, ConversationStateStore } from './conversation-state.js';
import { WalletLinksService } from './wallet-links.service.js';

interface Ctx {
  waId: string;
  conversation: Conversation;
  wamid: string;
  /** Tapped button/row id, or the trimmed text. */
  input: string;
  text: string | null;
  profileName: string | null;
}

interface Option {
  id: string;
  title: string;
  description?: string;
}

const MENU: Array<[string, string]> = [
  ['1', 'Buy Airtime'],
  ['2', 'Buy Data'],
  ['3', 'Pay Electricity'],
  ['4', 'Pay Cable TV'],
  ['5', 'CAC Registration'],
  ['6', 'NIN Services'],
  ['7', 'Affidavit Services'],
  ['8', 'Track Transaction'],
  ['9', 'Talk to Support'],
];
const MENU_WORDS = new Set([
  'menu',
  'hi',
  'hello',
  'hey',
  'start',
  'home',
  '0',
  'good morning',
  'good afternoon',
  'good evening',
]);
const PAGE = 9;
const MAX_ERRORS = 3;
const NETWORK_LABEL: Record<string, string> = {
  MTN: 'MTN',
  AIRTEL: 'Airtel',
  GLO: 'Glo',
  '9MOBILE': '9mobile',
};
const STATUS_LABEL: Record<string, string> = {
  PENDING_PAYMENT: 'Awaiting payment',
  PAID: 'Paid — processing',
  PROCESSING: 'Processing',
  SUCCESS: 'Successful',
  FAILED: 'Failed',
  REFUND_PENDING: 'Refund in progress',
  REFUNDED: 'Refunded',
  CANCELLED: 'Cancelled',
  REQUIRES_REVIEW: 'Being checked by our team',
};

const cut = (v: string, n: number) => (v.length <= n ? v : `${v.slice(0, n - 1)}…`);

/** "ADA OBI" → "A** O**": enough to recognise, not enough to expose the account holder. */
export function maskName(name: string): string {
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 3)
    .map((w) => `${w[0] ?? ''}${'*'.repeat(Math.min(Math.max(w.length - 1, 2), 4))}`)
    .join(' ');
}

class Reprompt extends Error {}

/**
 * The WhatsApp conversation state machine. Each inbound message is handled once (outbox +
 * per-user lock). Purchases end with a hosted checkout link or a signed wallet link — the bot
 * never asks for card details, passwords or PINs (ADR-0009).
 */
@Injectable()
export class BotService implements OnModuleInit {
  private readonly logger = new Logger(BotService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jobs: JobRegistry,
    private readonly state: ConversationStateStore,
    private readonly catalogue: BotCatalogue,
    private readonly orders: OrdersService,
    private readonly payments: PaymentsService,
    private readonly verification: CustomerVerificationService,
    private readonly walletLinks: WalletLinksService,
    private readonly support: SupportService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
    private readonly pricing: PricingService,
    @Inject(WHATSAPP_SENDER) private readonly sender: WhatsAppSender,
  ) {}

  onModuleInit(): void {
    this.jobs.register<{ messageId: string }>({
      topic: 'whatsapp.inbound',
      queue: 'whatsapp',
      attempts: 6,
      backoffMs: 1_000,
      handler: (p) => this.process(p.messageId),
    });
  }

  // ── Entry ──

  async process(messageId: string): Promise<void> {
    const message = await this.prisma.message.findUnique({
      where: { id: messageId },
      include: { conversation: true },
    });
    if (!message || message.direction !== 'IN' || !message.wamid) return;
    const content = (message.contentRedacted ?? {}) as Record<string, string | undefined>;
    const conversation = message.conversation;
    const waId = conversation.waId;

    // Meta may redeliver old messages after an outage: never act on stale input.
    const sentAt = content.timestamp ? new Date(content.timestamp) : message.createdAt;
    if (Date.now() - sentAt.getTime() > 60 * 60_000) {
      this.logger.warn({ wamid: message.wamid }, 'Ignoring stale WhatsApp message');
      return;
    }

    const lockToken = randomUUID();
    if (!(await this.state.lock(waId, lockToken))) throw new Error('Conversation busy; retrying');
    try {
      // Processed already (a retry after the reply went out)?
      const done = await this.prisma.message.count({
        where: {
          conversationId: conversation.id,
          direction: 'OUT',
          contentRedacted: { path: ['inReplyTo'], equals: message.wamid },
        },
      });
      if (done > 0) return;

      const ctx: Ctx = {
        waId,
        conversation,
        wamid: message.wamid,
        input: (content.replyId ?? content.text ?? '').trim(),
        text: content.text?.trim() ?? null,
        profileName: content.profileName ?? null,
      };

      if (conversation.status === 'HUMAN') {
        await this.forwardToSupport(ctx, message.type);
        return;
      }
      if (message.type !== 'text' && message.type !== 'interactive' && message.type !== 'button') {
        await this.reply(ctx, {
          kind: 'text',
          body: 'Sorry, I can only read text messages and menu choices here. Reply MENU to see what I can do.',
        });
        return;
      }
      try {
        await this.route(ctx);
      } catch (err) {
        await this.endFlow(ctx);
        if (err instanceof Reprompt) {
          // A rule that stops a flow before it starts (e.g. account not eligible).
          await this.reply(ctx, {
            kind: 'text',
            body: `${err.message}\n\nReply MENU to see other options.`,
          });
          return;
        }
        this.logger.error({ err, wamid: ctx.wamid }, 'WhatsApp bot error');
        await this.reply(ctx, {
          kind: 'text',
          body: 'Sorry, something went wrong on our side. Nothing was charged. Reply MENU to start again.',
        });
      }
    } finally {
      await this.state.unlock(waId, lockToken);
    }
  }

  private async route(ctx: Ctx): Promise<void> {
    const lower = ctx.input.toLowerCase();
    if (MENU_WORDS.has(lower)) {
      await this.endFlow(ctx);
      return this.menu(ctx, true);
    }
    if (lower === 'cancel' || lower === 'stop' || ctx.input === 'x:cancel') {
      await this.endFlow(ctx);
      await this.reply(ctx, { kind: 'text', body: 'Cancelled. Nothing was charged.' });
      return this.menu(ctx, false);
    }

    const st = await this.state.get(ctx.waId);
    if (!st) {
      if (ctx.conversation.lastFlow) {
        // A flow was in progress but its state expired.
        await this.prisma.conversation.update({
          where: { id: ctx.conversation.id },
          data: { lastFlow: null },
        });
        await this.reply(ctx, {
          kind: 'text',
          body: "Your previous session timed out, so nothing was ordered. Let's start again.",
        });
        return this.menu(ctx, false);
      }
      return this.menuChoice(ctx);
    }

    try {
      switch (st.flow) {
        case 'AIRTIME':
          return await this.airtime(ctx, st);
        case 'DATA':
          return await this.data(ctx, st);
        case 'ELECTRICITY':
          return await this.electricity(ctx, st);
        case 'CABLE':
          return await this.cable(ctx, st);
        case 'TRACK':
          return await this.track(ctx, st);
        case 'PAY':
          return await this.payStep(ctx, st);
      }
    } catch (err) {
      if (err instanceof Reprompt) return this.reprompt(ctx, st, err.message);
      if (err instanceof AppError) {
        // Business rule from the order/verification services: safe to show, keep the step.
        const r = err.getResponse() as {
          message?: string;
          fieldErrors?: Array<{ message: string }>;
        };
        return this.reprompt(
          ctx,
          st,
          r.fieldErrors?.[0]?.message ?? r.message ?? 'That did not work.',
        );
      }
      throw err;
    }
  }

  private async reprompt(ctx: Ctx, st: ConversationState, why: string): Promise<void> {
    const errors = (st.errors ?? 0) + 1;
    if (errors >= MAX_ERRORS) {
      await this.endFlow(ctx);
      await this.reply(ctx, { kind: 'text', body: `${why}\n\nLet's start over.` });
      return this.menu(ctx, false);
    }
    await this.save(ctx, { ...st, errors });
    await this.reply(ctx, { kind: 'text', body: `${why}\n\nTry again, or reply CANCEL to stop.` });
  }

  // ── Menu ──

  private async menu(ctx: Ctx, welcome: boolean): Promise<void> {
    const name = this.config.get('PLATFORM_NAME');
    const body = welcome
      ? `Welcome to ${name}.\n\nYour one-stop digital services platform.\n\nHow can we help you today?`
      : 'What would you like to do?';
    await this.reply(ctx, {
      kind: 'list',
      body,
      button: 'Menu',
      footer: 'Or reply with a number 1–9',
      sections: [
        { title: 'Services', rows: MENU.map(([n, t]) => ({ id: `m:${n}`, title: `${n}. ${t}` })) },
      ],
    });
  }

  private async menuChoice(ctx: Ctx): Promise<void> {
    const n = ctx.input.startsWith('m:') ? ctx.input.slice(2) : ctx.input;
    switch (n) {
      case '1':
        return this.startAirtime(ctx);
      case '2':
        return this.startData(ctx);
      case '3':
        return this.startElectricity(ctx);
      case '4':
        return this.startCable(ctx);
      case '5':
      case '6':
      case '7':
        return this.assistedInfo(ctx, Number(n) as 5 | 6 | 7);
      case '8':
        return this.startTrack(ctx);
      case '9':
        return this.startSupport(ctx);
      default:
        return this.menu(ctx, true);
    }
  }

  // ── Shared steps ──

  /** Sends a choice as buttons (≤3 short options) or a paged list, remembering the visible ids. */
  private async ask(
    ctx: Ctx,
    st: ConversationState,
    body: string,
    options: Option[],
    page = 0,
    label = 'Choose',
  ): Promise<void> {
    const start = page * PAGE;
    const more = options.length > start + (options.length - start > 10 ? PAGE : 10);
    const visible = options.slice(start, start + (more ? PAGE : 10));
    const shown: Option[] = more ? [...visible, { id: 'x:more', title: 'More options…' }] : visible;
    await this.save(ctx, {
      ...st,
      errors: 0,
      data: {
        ...st.data,
        opts: JSON.stringify(shown.map((o) => o.id)),
        allOpts: JSON.stringify(options),
        page: String(page),
        prompt: body,
      },
    });
    if (shown.length <= 3 && shown.every((o) => o.title.length <= 20 && !o.description)) {
      await this.reply(ctx, {
        kind: 'buttons',
        body,
        buttons: shown.map((o) => ({ id: o.id, title: o.title })),
      });
      return;
    }
    await this.reply(ctx, {
      kind: 'list',
      body,
      button: label,
      footer: 'Tap to choose, or reply with the number',
      sections: [
        {
          title: 'Options',
          rows: shown.map((o, i) => ({
            id: o.id,
            title: cut(`${i + 1}. ${o.title}`, 24),
            ...(o.description ? { description: cut(o.description, 72) } : {}),
          })),
        },
      ],
    });
  }

  /** The chosen option id, or throws Reprompt. Handles "More options…". */
  private async picked(ctx: Ctx, st: ConversationState): Promise<string | null> {
    const ids = JSON.parse(st.data.opts ?? '[]') as string[];
    let id: string | undefined = ids.includes(ctx.input) ? ctx.input : undefined;
    if (!id && /^\d{1,2}$/.test(ctx.input)) id = ids[Number(ctx.input) - 1];
    if (!id) throw new Reprompt('Please choose one of the options.');
    if (id === 'x:more') {
      const all = JSON.parse(st.data.allOpts ?? '[]') as Option[];
      await this.ask(
        ctx,
        st,
        st.data.prompt ?? 'Choose an option',
        all,
        Number(st.data.page ?? '0') + 1,
      );
      return null;
    }
    return id;
  }

  private async askPhone(ctx: Ctx, st: ConversationState, what: string): Promise<void> {
    await this.save(ctx, { ...st, step: 'phone', errors: 0 });
    await this.reply(ctx, {
      kind: 'buttons',
      body: `Which number should receive the ${what}? Type the number (e.g. 0803 123 4567) or tap "My number".`,
      buttons: [
        { id: 'x:self', title: 'My number' },
        { id: 'x:cancel', title: 'Cancel' },
      ],
    });
  }

  private readPhone(ctx: Ctx): string {
    if (ctx.input === 'x:self') {
      const own = normalizeNigerianPhone(`+${ctx.waId}`);
      if (!own)
        throw new Reprompt(
          'Your WhatsApp number is not a Nigerian mobile number. Please type the number to recharge.',
        );
      return own;
    }
    const phone = normalizeNigerianPhone(ctx.input);
    if (!phone)
      throw new Reprompt('That is not a valid Nigerian mobile number. Example: 08031234567');
    return phone;
  }

  private readAmount(ctx: Ctx, min: bigint | null, max: bigint | null): bigint {
    let kobo: bigint;
    try {
      kobo = nairaToKobo(ctx.input.replace(/^₦|^n(?=\d)/i, '').trim());
    } catch {
      throw new Reprompt('Please enter the amount in naira, e.g. 1000');
    }
    if (kobo % 100n !== 0n) throw new Reprompt('Please enter a whole naira amount, e.g. 1000');
    if (min !== null && kobo < min) throw new Reprompt(`The minimum is ${formatNaira(min)}.`);
    if (max !== null && kobo > max) throw new Reprompt(`The maximum is ${formatNaira(max)}.`);
    return kobo;
  }

  private async confirm(ctx: Ctx, st: ConversationState, lines: string[]): Promise<void> {
    const user = await this.ensureUser(ctx);
    const quote = await this.orders.quote(
      this.principal(user.id),
      st.data.productId!,
      st.data.amountKobo ? BigInt(st.data.amountKobo) : undefined,
    );
    const fee = quote.feeKobo > 0n ? `\nService fee: ${formatNaira(quote.feeKobo)}` : '';
    await this.save(ctx, {
      ...st,
      step: 'confirm',
      errors: 0,
      data: { ...st.data, totalKobo: quote.totalKobo.toString() },
    });
    await this.reply(ctx, {
      kind: 'buttons',
      body: `Please confirm:\n\n${lines.join('\n')}${fee}\n*Total: ${formatNaira(quote.totalKobo)}*\n\nBy continuing you agree to our terms: ${this.config.get('WEB_APP_URL')}/terms`,
      buttons: [
        { id: 'x:confirm', title: 'Confirm & pay' },
        { id: 'x:cancel', title: 'Cancel' },
      ],
    });
  }

  /** On "Confirm & pay": create the order, then offer payment. */
  private async placeOrder(ctx: Ctx, st: ConversationState): Promise<void> {
    if (ctx.input !== 'x:confirm' && ctx.input.toLowerCase() !== 'yes')
      throw new Reprompt('Tap "Confirm & pay" to continue, or CANCEL to stop.');
    const user = await this.ensureUser(ctx);
    await this.prisma.customerProfile.updateMany({
      where: { userId: user.id, consentAcceptedAt: null },
      data: { consentVersion: 'whatsapp-v1', consentAcceptedAt: new Date() },
    });
    const attributes = JSON.parse(st.data.attributes ?? '{}') as Record<string, string>;
    const order = await this.orders.create(this.principal(user.id), `wa:${ctx.wamid}`, {
      productId: st.data.productId!,
      amountKobo: st.data.amountKobo ? BigInt(st.data.amountKobo) : undefined,
      attributes,
      channel: 'WHATSAPP',
    });
    if (await this.walletLinks.eligible(user.id)) {
      await this.save(ctx, { flow: 'PAY', step: 'method', data: { orderId: order.id } });
      await this.reply(ctx, {
        kind: 'buttons',
        body: `Order ${order.orderNumber} created. How would you like to pay ${formatNaira(BigInt(order.totalKobo))}?`,
        buttons: [
          { id: 'x:card', title: 'Card / transfer' },
          { id: 'x:wallet', title: 'Wallet' },
          { id: 'x:cancelorder', title: 'Cancel order' },
        ],
      });
      return;
    }
    await this.sendCheckout(ctx, user.id, order.id);
  }

  private async payStep(ctx: Ctx, st: ConversationState): Promise<void> {
    const user = await this.ensureUser(ctx);
    const orderId = st.data.orderId!;
    if (ctx.input === 'x:card') return this.sendCheckout(ctx, user.id, orderId);
    if (ctx.input === 'x:wallet') {
      const link = this.walletLinks.create(user.id, orderId);
      await this.endFlow(ctx);
      await this.reply(ctx, {
        kind: 'text',
        previewUrl: false,
        body: `Confirm the payment with your wallet PIN on our secure page:\n${link.url}\n\nThe link works once and expires in ${Math.ceil(this.config.get('WALLET_LINK_TTL_SECONDS') / 60)} minutes. Never type your PIN or password in this chat.`,
      });
      return;
    }
    if (ctx.input === 'x:cancelorder') {
      await this.orders.cancel(this.principal(user.id), orderId);
      await this.endFlow(ctx);
      await this.reply(ctx, { kind: 'text', body: 'Order cancelled. Nothing was charged.' });
      return this.menu(ctx, false);
    }
    throw new Reprompt('Please choose how to pay.');
  }

  private async sendCheckout(ctx: Ctx, userId: string, orderId: string): Promise<void> {
    await this.endFlow(ctx);
    try {
      const init = await this.payments.initializeForOrder(this.principal(userId), orderId);
      await this.reply(ctx, {
        kind: 'text',
        previewUrl: true,
        body: `Pay securely with card, bank transfer or USSD here:\n${init.checkoutUrl}\n\nWe'll confirm in this chat as soon as your payment is received. The order expires if not paid in time.`,
      });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      await this.reply(ctx, {
        kind: 'text',
        body: 'Online payment is not available right now, so the order was not charged. Please try again later.',
      });
    }
  }

  // ── 1. Airtime ──

  private async startAirtime(ctx: Ctx): Promise<void> {
    await this.ensureUser(ctx);
    const products = await this.catalogue.products('AIRTIME');
    if (products.length === 0) return this.unavailable(ctx, 'Airtime');
    await this.ask(
      ctx,
      { flow: 'AIRTIME', step: 'network', data: {} },
      'Choose the network:',
      products.map((p) => ({ id: p.id, title: NETWORK_LABEL[p.networkOrBiller ?? ''] ?? p.name })),
    );
  }

  private async airtime(ctx: Ctx, st: ConversationState): Promise<void> {
    if (st.step === 'network') {
      const id = await this.picked(ctx, st);
      if (!id) return;
      return this.askPhone(ctx, { ...st, data: { productId: id } }, 'airtime');
    }
    const product = await this.product(st.data.productId!);
    if (st.step === 'phone') {
      const phone = this.readPhone(ctx);
      await this.save(ctx, { ...st, step: 'amount', errors: 0, data: { ...st.data, phone } });
      const range =
        product.minAmountKobo && product.maxAmountKobo
          ? ` (${formatNaira(product.minAmountKobo)} – ${formatNaira(product.maxAmountKobo)})`
          : '';
      await this.reply(ctx, {
        kind: 'text',
        body: `How much airtime? Enter the amount in naira${range}.`,
      });
      return;
    }
    if (st.step === 'amount') {
      const amount = this.readAmount(ctx, product.minAmountKobo, product.maxAmountKobo);
      const data = {
        ...st.data,
        amountKobo: amount.toString(),
        attributes: JSON.stringify({ phone: st.data.phone }),
      };
      return this.confirm(ctx, { ...st, data }, [
        `${product.name}`,
        `Number: ${maskPhone(st.data.phone!)}${this.networkWarning(st.data.phone!, product)}`,
        `Airtime: ${formatNaira(amount)}`,
      ]);
    }
    return this.placeOrder(ctx, st);
  }

  // ── 2. Data ──

  private async startData(ctx: Ctx): Promise<void> {
    await this.ensureUser(ctx);
    const networks = await this.catalogue.billers('DATA');
    if (networks.length === 0) return this.unavailable(ctx, 'Data');
    await this.ask(
      ctx,
      { flow: 'DATA', step: 'network', data: {} },
      'Choose the network:',
      networks.map((n) => ({ id: `n:${n}`, title: NETWORK_LABEL[n] ?? n })),
    );
  }

  private async data(ctx: Ctx, st: ConversationState): Promise<void> {
    if (st.step === 'network') {
      const id = await this.picked(ctx, st);
      if (!id) return;
      const network = id.slice(2);
      const plans = await this.catalogue.products('DATA', network);
      if (plans.length === 0)
        throw new Reprompt('No plans are available on that network right now.');
      return this.ask(
        ctx,
        { ...st, step: 'plan', data: { network } },
        `Choose a ${NETWORK_LABEL[network] ?? network} data plan:`,
        plans.map((p) => ({
          id: p.id,
          title: p.name,
          description: p.faceValueKobo !== null ? formatNaira(p.faceValueKobo) : undefined,
        })),
        0,
        'Plans',
      );
    }
    if (st.step === 'plan') {
      const id = await this.picked(ctx, st);
      if (!id) return;
      return this.askPhone(
        ctx,
        { ...st, data: { network: st.data.network!, productId: id } },
        'data',
      );
    }
    const product = await this.product(st.data.productId!);
    if (st.step === 'phone') {
      const phone = this.readPhone(ctx);
      const data = { ...st.data, phone, attributes: JSON.stringify({ phone }) };
      return this.confirm(ctx, { ...st, data }, [
        `${product.name}`,
        `Number: ${maskPhone(phone)}${this.networkWarning(phone, product)}`,
      ]);
    }
    return this.placeOrder(ctx, st);
  }

  // ── 3. Electricity ──

  private async startElectricity(ctx: Ctx): Promise<void> {
    await this.ensureUser(ctx);
    const discos = await this.catalogue.billers('ELECTRICITY');
    if (discos.length === 0) return this.unavailable(ctx, 'Electricity');
    const products = await this.catalogue.products('ELECTRICITY');
    const label = (biller: string) => {
      const n = products.find((p) => p.networkOrBiller === biller)?.name ?? biller;
      return n.replace(/\s+(Prepaid|Postpaid).*$/i, '').replace(/\s*\(mock\)$/i, '');
    };
    await this.ask(
      ctx,
      { flow: 'ELECTRICITY', step: 'disco', data: {} },
      'Choose your electricity company:',
      discos.map((d) => ({ id: `b:${d}`, title: label(d), description: d })),
      0,
      'Companies',
    );
  }

  private async electricity(ctx: Ctx, st: ConversationState): Promise<void> {
    if (st.step === 'disco') {
      const id = await this.picked(ctx, st);
      if (!id) return;
      const disco = id.slice(2);
      const products = await this.catalogue.products('ELECTRICITY', disco);
      // Prepaid first: it is what most customers buy.
      const options = products
        .map((p) => ({
          id: p.id,
          title: p.attributes.meterType === 'postpaid' ? 'Postpaid' : 'Prepaid',
        }))
        .sort((a, b) => (a.title === b.title ? 0 : a.title === 'Prepaid' ? -1 : 1));
      if (options.length === 1) {
        await this.save(ctx, {
          ...st,
          step: 'meter',
          errors: 0,
          data: { disco, productId: options[0]!.id },
        });
        await this.reply(ctx, {
          kind: 'text',
          body: `Enter your ${options[0]!.title.toLowerCase()} meter number:`,
        });
        return;
      }
      return this.ask(
        ctx,
        { ...st, step: 'type', data: { disco } },
        'Is your meter prepaid or postpaid?',
        options,
      );
    }
    if (st.step === 'type') {
      const id = await this.picked(ctx, st);
      if (!id) return;
      await this.save(ctx, {
        ...st,
        step: 'meter',
        errors: 0,
        data: { ...st.data, productId: id },
      });
      await this.reply(ctx, { kind: 'text', body: 'Enter your meter number:' });
      return;
    }
    const product = await this.product(st.data.productId!);
    if (st.step === 'meter') {
      const v = await this.verification.verify(product.id, ctx.input);
      const min = [product.minAmountKobo, v.minimumAmountKobo]
        .filter((x): x is bigint => x !== null)
        .reduce((m, x) => (x > m ? x : m), 0n);
      await this.save(ctx, {
        ...st,
        step: 'amount',
        errors: 0,
        data: {
          ...st.data,
          meter: v.identifier,
          customer: maskName(v.customerName),
          min: min.toString(),
        },
      });
      await this.reply(ctx, {
        kind: 'text',
        body: `Meter ${maskAccountNumber(v.identifier)} — customer ${maskName(v.customerName)}.\n\nHow much would you like to pay? Enter the amount in naira${min > 0n ? ` (minimum ${formatNaira(min)})` : ''}.`,
      });
      return;
    }
    if (st.step === 'amount') {
      const amount = this.readAmount(
        ctx,
        st.data.min ? BigInt(st.data.min) : product.minAmountKobo,
        product.maxAmountKobo,
      );
      const user = await this.ensureUser(ctx);
      const data = {
        ...st.data,
        amountKobo: amount.toString(),
        attributes: JSON.stringify({ meterNumber: st.data.meter, phone: user.phone ?? '' }),
      };
      return this.confirm(ctx, { ...st, data }, [
        `${product.name}`,
        `Meter: ${maskAccountNumber(st.data.meter!)} (${st.data.customer})`,
        `Amount: ${formatNaira(amount)}`,
      ]);
    }
    return this.placeOrder(ctx, st);
  }

  // ── 4. Cable TV ──

  private async startCable(ctx: Ctx): Promise<void> {
    await this.ensureUser(ctx);
    const billers = await this.catalogue.billers('CABLE_TV');
    if (billers.length === 0) return this.unavailable(ctx, 'Cable TV');
    const names: Record<string, string> = { DSTV: 'DStv', GOTV: 'GOtv', STARTIMES: 'StarTimes' };
    await this.ask(
      ctx,
      { flow: 'CABLE', step: 'biller', data: {} },
      'Choose your TV provider:',
      billers.map((b) => ({ id: `b:${b}`, title: names[b] ?? b })),
    );
  }

  private async cable(ctx: Ctx, st: ConversationState): Promise<void> {
    if (st.step === 'biller') {
      const id = await this.picked(ctx, st);
      if (!id) return;
      await this.save(ctx, { ...st, step: 'card', errors: 0, data: { biller: id.slice(2) } });
      await this.reply(ctx, { kind: 'text', body: 'Enter your smartcard / IUC number:' });
      return;
    }
    const products = await this.catalogue.products('CABLE_TV', st.data.biller);
    const renew = products.find((p) => p.attributes.subscriptionType === 'renew');
    const bouquets = products.filter((p) => p !== renew);
    if (st.step === 'card') {
      const first = renew ?? bouquets[0];
      if (!first) throw new Reprompt('This provider is unavailable right now.');
      const v = await this.verification.verify(first.id, ctx.input);
      const data = { ...st.data, card: v.identifier, customer: maskName(v.customerName) };
      const current = v.details.currentBouquet
        ? `\nCurrent bouquet: ${cut(v.details.currentBouquet, 60)}`
        : '';
      const options: Option[] = [];
      if (renew && v.renewalAmountKobo !== null)
        options.push({
          id: 'x:renew',
          title: cut(`Renew ${formatNaira(v.renewalAmountKobo).replace('.00', '')}`, 20),
        });
      if (bouquets.length > 0) options.push({ id: 'x:change', title: 'Change bouquet' });
      if (options.length === 0) throw new Reprompt('This card cannot be paid for right now.');
      return this.ask(
        ctx,
        {
          ...st,
          step: 'action',
          data: { ...data, renewKobo: v.renewalAmountKobo?.toString() ?? '' },
        },
        `Card ${maskAccountNumber(v.identifier)} — ${maskName(v.customerName)}.${current}\n\nWhat would you like to do?`,
        options,
      );
    }
    if (st.step === 'action') {
      const id = await this.picked(ctx, st);
      if (!id) return;
      if (id === 'x:renew' && renew) {
        const amount = BigInt(st.data.renewKobo!);
        const user = await this.ensureUser(ctx);
        const data = {
          ...st.data,
          productId: renew.id,
          amountKobo: amount.toString(),
          attributes: JSON.stringify({ smartcardNumber: st.data.card, phone: user.phone ?? '' }),
        };
        return this.confirm(ctx, { ...st, data }, [
          `${renew.name}`,
          `Card: ${maskAccountNumber(st.data.card!)} (${st.data.customer})`,
          `Amount: ${formatNaira(amount)}`,
        ]);
      }
      return this.ask(
        ctx,
        { ...st, step: 'bouquet' },
        'Choose a bouquet:',
        bouquets.map((p) => ({
          id: p.id,
          title: p.name,
          description: p.faceValueKobo !== null ? formatNaira(p.faceValueKobo) : undefined,
        })),
        0,
        'Bouquets',
      );
    }
    if (st.step === 'bouquet') {
      const id = await this.picked(ctx, st);
      if (!id) return;
      const product = await this.product(id);
      // Verification is cached per product: confirm the card against the chosen bouquet too.
      await this.verification.verify(product.id, st.data.card!);
      const user = await this.ensureUser(ctx);
      const data = {
        ...st.data,
        productId: product.id,
        attributes: JSON.stringify({ smartcardNumber: st.data.card, phone: user.phone ?? '' }),
      };
      return this.confirm(ctx, { ...st, data }, [
        `${product.name}`,
        `Card: ${maskAccountNumber(st.data.card!)} (${st.data.customer})`,
      ]);
    }
    return this.placeOrder(ctx, st);
  }

  // ── 8. Track ──

  private async startTrack(ctx: Ctx): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { phone: `+${ctx.waId}` } });
    const orders = user
      ? await this.prisma.order.findMany({
          where: { userId: user.id },
          include: { service: true },
          orderBy: { createdAt: 'desc' },
          take: 5,
        })
      : [];
    if (orders.length === 0) {
      // Requests (SR-…) can exist without a paid order: still accept a typed number.
      await this.save(ctx, { flow: 'TRACK', step: 'pick', errors: 0, data: {} });
      await this.reply(ctx, {
        kind: 'text',
        body: 'You have no orders yet. If you have a request number (SR-…), type it now, or reply MENU.',
      });
      return;
    }
    await this.ask(
      ctx,
      { flow: 'TRACK', step: 'pick', data: {} },
      'Your recent orders — choose one, or type an order or request number (e.g. SVR-ABC123… or SR-ABC123…):',
      orders.map((o) => ({
        id: `o:${o.id}`,
        title: o.orderNumber,
        description: `${o.service.name} · ${STATUS_LABEL[o.status] ?? o.status} · ${formatNaira(o.totalKobo)}`,
      })),
      0,
      'Orders',
    );
  }

  private async track(ctx: Ctx, st: ConversationState): Promise<void> {
    if (!st.data.opts && !/^(SR|SVR)-[A-Z0-9]{6,20}$/i.test(ctx.input)) {
      // No order list was offered (customer has no orders): treat anything else as a menu choice.
      await this.endFlow(ctx);
      return this.menuChoice(ctx);
    }
    const user = await this.prisma.user.findUnique({ where: { phone: `+${ctx.waId}` } });
    if (!user) return this.endAndMenu(ctx);
    if (/^SR-[A-Z0-9]{6,20}$/i.test(ctx.input)) return this.trackRequest(ctx, user.id);
    const typed = /^SVR-[A-Z0-9]{6,20}$/i.test(ctx.input) ? ctx.input.toUpperCase() : null;
    let id: string | null = null;
    if (!typed) {
      id = await this.picked(ctx, st);
      if (!id) return;
    }
    const order = await this.prisma.order.findFirst({
      where: { userId: user.id, ...(typed ? { orderNumber: typed } : { id: id!.slice(2) }) },
      include: { service: true, items: { include: { product: true } } },
    });
    if (!order) throw new Reprompt('I could not find that order on your account.');
    await this.endFlow(ctx);
    const b = (order.beneficiary ?? {}) as Record<string, string>;
    const to = b.phone ?? b.meterNumber ?? b.smartcardNumber;
    const lines = [
      `*${order.orderNumber}*`,
      `${order.items[0]?.product.name ?? order.service.name}${to ? ` for ${to}` : ''}`,
      `Status: ${STATUS_LABEL[order.status] ?? order.status}`,
      `Total: ${formatNaira(order.totalKobo)}`,
      `Placed: ${order.createdAt.toLocaleString('en-NG', { timeZone: 'Africa/Lagos', dateStyle: 'medium', timeStyle: 'short' })}`,
    ];
    if (order.status === 'SUCCESS' && order.service.code === 'ELECTRICITY') {
      lines.push(
        'Your token was sent with the receipt and is shown on the order page on our website.',
      );
    }
    if (order.status === 'REQUIRES_REVIEW')
      lines.push('Our team is confirming the result with the provider. You will be notified here.');
    lines.push(`\nDetails: ${this.config.get('WEB_APP_URL')}/orders/${order.id}`);
    await this.reply(ctx, { kind: 'text', body: lines.join('\n') });
  }

  // ── 5–7. Assisted services ──

  /**
   * CAC, NIN and affidavit requests need forms and identity documents, which are collected on the
   * website (documents are scanned and stored securely). The chat explains what is needed and
   * links to the form; progress updates come back here.
   */
  private async assistedInfo(ctx: Ctx, n: 5 | 6 | 7): Promise<void> {
    const types: Record<5 | 6 | 7, ServiceRequestType[]> = {
      5: ['CAC_BUSINESS_NAME', 'CAC_LIMITED_COMPANY'],
      6: ['NIN_ENROLMENT', 'NIN_MODIFICATION'],
      7: ['AFFIDAVIT'],
    };
    const web = this.config.get('WEB_APP_URL');
    const lines: string[] = [];
    for (const type of types[n]) {
      const info = SERVICE_REQUEST_TYPE_INFO[type];
      const from = await this.lowestPrice(type);
      if (from === null) continue;
      const docs = info.documents
        .filter((d) => d.min > 0)
        .map((d) => d.label.toLowerCase())
        .join(', ');
      lines.push(
        `*${info.title}* — from ${formatNaira(from)}\n${info.summary}\nYou will need: ${docs}.\nStart here: ${web}/requests/new/${SERVICE_REQUEST_SLUGS[type]}`,
      );
    }
    const what = MENU[n - 1]![1];
    if (lines.length === 0) {
      await this.reply(ctx, {
        kind: 'buttons',
        body: `${what} requests are not open yet. Talk to our support team and they will guide you.`,
        buttons: [
          { id: 'm:9', title: 'Talk to support' },
          { id: 'menu', title: 'Main menu' },
        ],
      });
      return;
    }
    const authority = SERVICE_REQUEST_TYPE_INFO[types[n][0]!].authority;
    await this.reply(ctx, {
      kind: 'buttons',
      body:
        `${lines.join('\n\n')}\n\nForms and documents are completed securely on our website. ` +
        `We are not ${authority}: accredited partners do the official work, and we keep you ` +
        `updated here. Track any request by replying 8 and its number (SR-…).`,
      buttons: [
        { id: 'm:9', title: 'Talk to support' },
        { id: 'menu', title: 'Main menu' },
      ],
    });
  }

  private async lowestPrice(type: ServiceRequestType): Promise<bigint | null> {
    const info = SERVICE_REQUEST_TYPE_INFO[type];
    const products = await this.prisma.serviceProduct.findMany({
      where: { isActive: true, service: { code: info.serviceCode, isActive: true } },
    });
    let best: bigint | null = null;
    for (const p of products) {
      if ((p.attributes as Record<string, unknown>).requestType !== type) continue;
      const q = await this.pricing.quote(p.id, { audience: 'CUSTOMER' }).catch(() => null);
      if (q && (best === null || q.totalKobo < best)) best = q.totalKobo;
    }
    return best;
  }

  private async trackRequest(ctx: Ctx, userId: string): Promise<void> {
    const r = await this.prisma.serviceRequest.findFirst({
      where: { userId, requestNumber: ctx.input.toUpperCase() },
    });
    if (!r) throw new Reprompt('I could not find that request on your account.');
    await this.endFlow(ctx);
    const info = SERVICE_REQUEST_TYPE_INFO[r.type as ServiceRequestType];
    await this.reply(ctx, {
      kind: 'text',
      body: [
        `*${r.requestNumber}*`,
        info.title,
        `Status: ${humanStatus(r.status)}`,
        `\nDetails: ${this.config.get('WEB_APP_URL')}/requests/${r.id}`,
      ].join('\n'),
    });
  }

  // ── 9. Support ──

  private async startSupport(ctx: Ctx): Promise<void> {
    const user = await this.ensureUser(ctx);
    await this.state.clear(ctx.waId);
    const ticket = await this.prisma.$transaction((tx) =>
      this.support.openFromWhatsApp(tx, ctx.conversation.id, user.id, null),
    );
    await this.reply(ctx, {
      kind: 'text',
      body: `You're now connected to our support team (ticket ${ticket.ticketNumber}). Tell us how we can help and a team member will reply here.\n\nPlease never share your PIN, password or card details.`,
    });
  }

  private async forwardToSupport(ctx: Ctx, type: string): Promise<void> {
    const ticket = await this.prisma.supportTicket.findFirst({
      where: {
        conversationId: ctx.conversation.id,
        status: { in: ['OPEN', 'PENDING_CUSTOMER', 'ESCALATED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (!ticket) {
      // Handover ended without returning the conversation to the bot: recover.
      await this.prisma.conversation.update({
        where: { id: ctx.conversation.id },
        data: { status: 'BOT' },
      });
      return this.menu(ctx, false);
    }
    const body = ctx.text ?? (ctx.input || `[${type} message — view in WhatsApp]`);
    await this.support.addCustomerMessage(ticket.id, ticket.userId, body);
  }

  // ── Helpers ──

  private networkWarning(phone: string, product: BotProduct): string {
    const guess = guessNetwork(phone);
    if (!guess || !product.networkOrBiller || catalogueNetwork(guess) === product.networkOrBiller)
      return '';
    return `\n⚠️ This number looks like ${NETWORK_LABEL[catalogueNetwork(guess)] ?? guess}. Ported numbers are fine — just make sure the network is right.`;
  }

  private async product(id: string): Promise<BotProduct> {
    const p = await this.prisma.serviceProduct.findUniqueOrThrow({ where: { id } });
    return { ...p, attributes: (p.attributes ?? {}) as Record<string, unknown> };
  }

  private async unavailable(ctx: Ctx, what: string): Promise<void> {
    await this.reply(ctx, {
      kind: 'text',
      body: `${what} is not available right now. Please try again later.`,
    });
    return this.menu(ctx, false);
  }

  private async endAndMenu(ctx: Ctx): Promise<void> {
    await this.endFlow(ctx);
    return this.menu(ctx, false);
  }

  private async save(ctx: Ctx, st: ConversationState): Promise<void> {
    await this.state.set(ctx.waId, st);
    if (ctx.conversation.lastFlow !== st.flow) {
      await this.prisma.conversation.update({
        where: { id: ctx.conversation.id },
        data: { lastFlow: st.flow },
      });
      ctx.conversation.lastFlow = st.flow;
    }
  }

  private async endFlow(ctx: Ctx): Promise<void> {
    await this.state.clear(ctx.waId);
    if (ctx.conversation.lastFlow) {
      await this.prisma.conversation.update({
        where: { id: ctx.conversation.id },
        data: { lastFlow: null },
      });
      ctx.conversation.lastFlow = null;
    }
  }

  private async reply(ctx: Ctx, message: OutboundWhatsApp): Promise<void> {
    const { wamid } = await this.sender.send(ctx.waId, message);
    const summary =
      message.kind === 'text' || message.kind === 'buttons' || message.kind === 'list'
        ? message.body.slice(0, 500)
        : message.name;
    await this.prisma.message.create({
      data: {
        conversationId: ctx.conversation.id,
        wamid,
        direction: 'OUT',
        type: message.kind,
        contentRedacted: { text: summary, inReplyTo: ctx.wamid },
        deliveryStatus: 'SENT',
      },
    });
  }

  private principal(userId: string): Principal {
    return {
      userId,
      sessionId: 'whatsapp',
      sessionFamilyId: 'whatsapp',
      roles: ['CUSTOMER'],
      permissions: new Set(),
      isStaff: false,
      mfaVerified: true,
      mustChangePassword: false,
      stepUpAt: null,
      authMethod: 'bearer',
    };
  }

  /**
   * The customer account for this WhatsApp number, created on first use. WhatsApp has verified
   * possession of the number; the account gets an unusable random password, so signing in on the
   * web first needs a password reset by SMS OTP.
   */
  private async ensureUser(ctx: Ctx): Promise<{ id: string; phone: string | null }> {
    const phone = normalizeNigerianPhone(`+${ctx.waId}`);
    if (!phone)
      throw new Reprompt(
        'Sorry, purchases are only available for Nigerian WhatsApp numbers for now.',
      );
    let user = await this.prisma.user.findUnique({ where: { phone } });
    if (user?.status === 'SUSPENDED' || user?.status === 'CLOSED') {
      throw new Reprompt('This account cannot place orders. Please contact support.');
    }
    if (!user) {
      const role = await this.prisma.role.findUniqueOrThrow({ where: { code: 'CUSTOMER' } });
      const [first, ...rest] = (ctx.profileName ?? 'WhatsApp customer').split(/\s+/);
      try {
        user = await this.prisma.user.create({
          data: {
            phone,
            phoneVerifiedAt: new Date(),
            status: 'ACTIVE',
            passwordHash: await argon2.hash(randomBytes(32).toString('base64'), {
              type: argon2.argon2id,
            }),
            roles: { create: { roleId: role.id } },
            customerProfile: {
              create: {
                firstName: (first ?? 'WhatsApp').slice(0, 80),
                lastName: rest.join(' ').slice(0, 80) || '-',
                whatsappWaId: ctx.waId,
              },
            },
          },
        });
        await this.audit.recordSafely({
          action: 'auth.register_whatsapp',
          actorId: user.id,
          entityType: 'user',
          entityId: user.id,
        });
      } catch (err) {
        if ((err as { code?: string }).code !== 'P2002') throw err;
        user = await this.prisma.user.findUniqueOrThrow({ where: { phone } });
      }
    }
    if (user.status === 'PENDING_VERIFICATION') {
      // Registered on the web but never verified: WhatsApp has now proven the number.
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: { status: 'ACTIVE', phoneVerifiedAt: new Date() },
      });
    }
    if (!ctx.conversation.userId) {
      const profile = await this.prisma.customerProfile.findUnique({ where: { userId: user.id } });
      await this.prisma.conversation.update({
        where: { id: ctx.conversation.id },
        data: { userId: user.id, customerProfileId: profile?.id ?? null },
      });
      ctx.conversation.userId = user.id;
    }
    return { id: user.id, phone: user.phone };
  }
}
