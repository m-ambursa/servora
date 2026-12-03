import { createHmac, randomInt } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MockWhatsAppSender } from '../src/integrations/whatsapp/mock-whatsapp.sender.js';
import {
  WHATSAPP_SENDER,
  type OutboundWhatsApp,
} from '../src/integrations/whatsapp/whatsapp.port.js';
import { LedgerService } from '../src/modules/ledger/ledger.service.js';
import { WalletService } from '../src/modules/wallets/wallet.service.js';
import { ConversationStateStore } from '../src/modules/whatsapp/conversation-state.js';
import { jobs, setSetting } from './support/commerce.js';
import { FakePaystack } from './support/fake-paystack.js';
import {
  PASSWORD,
  type TestContext,
  createCustomer,
  createStaff,
  createTestContext,
} from './support/test-app.js';

const APP_SECRET = 'wa-app-secret-for-tests';
const VERIFY_TOKEN = 'wa-verify-token-for-tests';

let ctx: TestContext;
let wa: MockWhatsAppSender;
const paystack = new FakePaystack();
type Staff = Awaited<ReturnType<typeof createStaff>>;
let staff: Staff;

const auth = (u: { accessToken: string; ip: string }) => ({
  Authorization: `Bearer ${u.accessToken}`,
  'X-Forwarded-For': u.ip,
});

/** A fresh Nigerian WhatsApp id (234 + 0803/0813… without the 0). */
const newWaId = () =>
  `23481${String(randomInt(3, 7))}${String(randomInt(0, 9_999_999)).padStart(7, '0')}`;

let seq = 0;
function payload(waId: string, msg: Record<string, unknown>, name = 'Chidi Okafor') {
  seq += 1;
  const id = `wamid.TEST${Date.now()}${seq}`;
  return {
    id,
    body: {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'WABA',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                contacts: [{ wa_id: waId, profile: { name } }],
                messages: [
                  { id, from: waId, timestamp: String(Math.floor(Date.now() / 1000)), ...msg },
                ],
              },
            },
          ],
        },
      ],
    },
  };
}

const sign = (raw: string) =>
  `sha256=${createHmac('sha256', APP_SECRET).update(raw).digest('hex')}`;

function post(body: unknown, signature?: string) {
  const raw = JSON.stringify(body);
  const req = ctx.http().post('/api/v1/whatsapp/webhook').set('Content-Type', 'application/json');
  return req.set('x-hub-signature-256', signature ?? sign(raw)).send(raw);
}

/** Sends a customer message (text, or a tapped button/row id) and returns the bot's replies. */
async function say(waId: string, input: string, opts: { tap?: boolean } = {}) {
  const before = wa.sent.length;
  const msg =
    opts.tap || /^[a-z]:/.test(input)
      ? {
          type: 'interactive',
          interactive: { type: 'list_reply', list_reply: { id: input, title: input } },
        }
      : { type: 'text', text: { body: input } };
  const p = payload(waId, msg);
  await post(p.body).expect(200);
  await jobs(ctx).drainInline();
  return wa.to(waId, before);
}

const bodyOf = (m: OutboundWhatsApp) => ('body' in m ? m.body : m.name);
const idsOf = (m: OutboundWhatsApp): string[] =>
  m.kind === 'buttons'
    ? m.buttons.map((b) => b.id)
    : m.kind === 'list'
      ? m.sections.flatMap((s) => s.rows.map((r) => r.id))
      : [];
const all = (ms: OutboundWhatsApp[]) => ms.map(bodyOf).join('\n---\n');
const last = (ms: OutboundWhatsApp[]) => ms[ms.length - 1]!;

async function conversation(waId: string) {
  return ctx.prisma.conversation.findFirstOrThrow({
    where: { waId },
    orderBy: { createdAt: 'desc' },
  });
}

async function latestOrder(waId: string) {
  const user = await ctx.prisma.user.findUniqueOrThrow({ where: { phone: `+${waId}` } });
  return ctx.prisma.order.findFirstOrThrow({
    where: { userId: user.id },
    orderBy: { createdAt: 'desc' },
  });
}

/** Pays the order's open Paystack transaction and delivers the signed webhook. */
async function payByCard(orderId: string) {
  const payment = await ctx.prisma.paymentRecord.findFirstOrThrow({
    where: { orderId, gateway: 'PAYSTACK' },
    orderBy: { createdAt: 'desc' },
  });
  paystack.pay(payment.reference);
  const event = paystack.chargeSuccessEvent(payment.reference);
  await ctx
    .http()
    .post('/api/v1/webhooks/paystack')
    .set('Content-Type', 'application/json')
    .set('x-paystack-signature', paystack.sign(event))
    .send(event)
    .expect(200);
  await jobs(ctx).drainInline();
}

/** A web customer with PIN and funded wallet; returns their WhatsApp id too. */
async function walletCustomer() {
  const customer = await createCustomer(ctx);
  await ctx
    .http()
    .post('/api/v1/wallet/pin')
    .set(auth(customer))
    .send({ pin: '2580', password: PASSWORD })
    .expect(204);
  await ctx.prisma.$transaction(async (tx) => {
    const w = await ctx.app.get(WalletService).getOrCreate(tx, customer.userId, 'CUSTOMER');
    await ctx.app.get(LedgerService).post(tx, {
      kind: 'test.funding',
      idempotencyKey: `test-funding-${w.id}`,
      description: 'test funding',
      entries: [
        { accountCode: 'EQUITY:OWNER_CAPITAL', direction: 'DEBIT', amountKobo: 5_000_000n },
        { accountId: w.ledgerAccountId, direction: 'CREDIT', amountKobo: 5_000_000n },
      ],
    });
  });
  return { ...customer, waId: customer.phone.slice(1) };
}

beforeAll(async () => {
  await paystack.start();
  ctx = await createTestContext({
    PAYSTACK_SECRET_KEY: paystack.secret,
    PAYSTACK_BASE_URL: paystack.url,
    VTU_MOCK_ENABLED: 'true',
    WHATSAPP_APP_SECRET: APP_SECRET,
    WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
    WEB_APP_URL: 'https://app.servora.test',
  });
  wa = ctx.app.get<MockWhatsAppSender>(WHATSAPP_SENDER);
  await setSetting(ctx, 'wallets.customer.enabled', true);
  await ctx.prisma.service.updateMany({
    where: { code: { in: ['AIRTIME', 'DATA', 'ELECTRICITY', 'CABLE_TV'] } },
    data: { isActive: true },
  });
  staff = await createStaff(ctx, ['SUPER_ADMIN']);
  await ctx.http().post('/api/v1/admin/providers/catalogue-sync').set(auth(staff)).expect(200);
  // Publish a customer price for every synced mock product (face value, no markup).
  const products = await ctx.prisma.serviceProduct.findMany({ where: { isActive: true } });
  await ctx.prisma.servicePricing.createMany({
    data: products.map((p) => ({
      productId: p.id,
      audience: 'CUSTOMER' as const,
      mode: 'MARKUP_BPS' as const,
      bps: 0,
      effectiveFrom: new Date(Date.now() - 60_000),
    })),
  });
});

afterAll(async () => {
  await ctx.close();
  await paystack.stop();
});

describe('webhook security', () => {
  it('answers the verification challenge only with the right token', async () => {
    const ok = await ctx
      .http()
      .get('/api/v1/whatsapp/webhook')
      .query({
        'hub.mode': 'subscribe',
        'hub.verify_token': VERIFY_TOKEN,
        'hub.challenge': '1158201444',
      })
      .expect(200);
    expect(ok.text).toBe('1158201444');
    expect(ok.headers['content-type']).toMatch(/text\/plain/);
    await ctx
      .http()
      .get('/api/v1/whatsapp/webhook')
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' })
      .expect(403);
  });

  it('rejects a bad or missing signature and stores nothing', async () => {
    const waId = newWaId();
    const p = payload(waId, { type: 'text', text: { body: 'hi' } });
    await post(p.body, 'sha256=deadbeef').expect(401);
    await ctx
      .http()
      .post('/api/v1/whatsapp/webhook')
      .set('Content-Type', 'application/json')
      .send(JSON.stringify(p.body))
      .expect(401);
    // Signed over different bytes than were sent.
    await post(p.body, sign(JSON.stringify({ ...p.body, object: 'x' }))).expect(401);
    expect(await ctx.prisma.message.count({ where: { wamid: p.id } })).toBe(0);
  });

  it('a redelivered message is processed once', async () => {
    const waId = newWaId();
    const p = payload(waId, { type: 'text', text: { body: 'hi' } });
    const before = wa.sent.length;
    await post(p.body).expect(200);
    await post(p.body).expect(200);
    await jobs(ctx).drainInline();
    await post(p.body).expect(200);
    await jobs(ctx).drainInline();
    expect(await ctx.prisma.message.count({ where: { wamid: p.id } })).toBe(1);
    expect(wa.to(waId, before)).toHaveLength(1);
  });

  it('records delivery statuses without moving backwards', async () => {
    const waId = newWaId();
    await say(waId, 'hi');
    const out = await ctx.prisma.message.findFirstOrThrow({
      where: { direction: 'OUT', conversation: { waId } },
    });
    const status = (s: string) => ({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ value: { statuses: [{ id: out.wamid, status: s }] } }] }],
    });
    await post(status('read')).expect(200);
    await post(status('delivered')).expect(200);
    expect(
      (await ctx.prisma.message.findUniqueOrThrow({ where: { id: out.id } })).deliveryStatus,
    ).toBe('READ');
  });
});

describe('menu and session handling', () => {
  it('greets with the 9-item menu; unknown input shows the menu', async () => {
    const waId = newWaId();
    const r = await say(waId, 'Hello');
    expect(r).toHaveLength(1);
    expect(r[0]!.kind).toBe('list');
    expect(bodyOf(r[0]!)).toContain('How can we help you today?');
    expect(idsOf(r[0]!)).toEqual(['m:1', 'm:2', 'm:3', 'm:4', 'm:5', 'm:6', 'm:7', 'm:8', 'm:9']);
    const again = await say(waId, 'what is this');
    expect(again[0]!.kind).toBe('list');
  });

  it('CAC, NIN and affidavit: support until priced, then price, documents and the form link', async () => {
    const waId = newWaId();
    for (const n of ['5', '6', '7']) {
      const r = await say(waId, n);
      expect(bodyOf(r[0]!)).toMatch(/not open yet. Talk to our support team/);
      expect(idsOf(r[0]!)).toEqual(['m:9', 'menu']);
    }
    await ctx.prisma.service.update({
      where: { code: 'CAC_BUSINESS_NAME' },
      data: { isActive: true },
    });
    const bn = await ctx.prisma.serviceProduct.findUniqueOrThrow({ where: { code: 'CAC-BN' } });
    await ctx.prisma.servicePricing.create({
      data: {
        productId: bn.id,
        audience: 'CUSTOMER',
        mode: 'FIXED',
        priceKobo: 2_500_000n,
        feeKobo: 0n,
        effectiveFrom: new Date(Date.now() - 60_000),
      },
    });
    const r = await say(waId, '5');
    const body = bodyOf(r[0]!);
    expect(body).toMatch(/Business name registration\* — from ₦25,000/);
    expect(body).toMatch(/valid id, passport photograph, signature/);
    expect(body).toContain('https://app.servora.test/requests/new/cac-business-name');
    expect(body).toMatch(/We are not Corporate Affairs Commission/);
    expect(body).not.toMatch(/limited company/i); // LTD has no price yet

    // Tracking by request number.
    const user = await ctx.prisma.user.create({
      data: { phone: `+${waId}`, passwordHash: 'x', status: 'ACTIVE' },
    });
    const sr = await ctx.prisma.serviceRequest.create({
      data: {
        requestNumber: `SR-WA${Date.now().toString().slice(-8)}`,
        userId: user.id,
        serviceId: bn.serviceId,
        type: 'CAC_BUSINESS_NAME',
        status: 'UNDER_REVIEW',
      },
    });
    await say(waId, '8');
    const t = await say(waId, sr.requestNumber);
    expect(all(t)).toMatch(/Status: under review/);
    expect(all(t)).toContain(`/requests/${sr.id}`);
  });

  it('an expired session says so and restarts; CANCEL clears the flow', async () => {
    const waId = newWaId();
    await say(waId, '1');
    expect((await conversation(waId)).lastFlow).toBe('AIRTIME');
    // Simulate the Redis TTL elapsing.
    await ctx.app.get(ConversationStateStore).clear(waId);
    const r = await say(waId, '1');
    expect(all(r)).toMatch(/timed out/);
    expect(last(r).kind).toBe('list');
    expect((await conversation(waId)).lastFlow).toBeNull();

    await say(waId, '1');
    const c = await say(waId, 'cancel');
    expect(all(c)).toMatch(/Cancelled\. Nothing was charged/);
    expect(await ctx.app.get(ConversationStateStore).get(waId)).toBeNull();
  });

  it('three invalid answers return to the menu', async () => {
    const waId = newWaId();
    await say(waId, '1');
    expect(all(await say(waId, '99'))).toMatch(/choose one of the options/);
    await say(waId, 'banana');
    const r = await say(waId, 'nope');
    expect(all(r)).toMatch(/start over/);
    expect(last(r).kind).toBe('list');
    expect(await ctx.app.get(ConversationStateStore).get(waId)).toBeNull();
  });

  it('non-text messages get a polite explanation', async () => {
    const waId = newWaId();
    const before = wa.sent.length;
    const p = payload(waId, { type: 'image', image: { id: 'media-1', mime_type: 'image/jpeg' } });
    await post(p.body).expect(200);
    await jobs(ctx).drainInline();
    expect(bodyOf(wa.to(waId, before)[0]!)).toMatch(/only read text messages/);
  });
});

describe('purchases', () => {
  it('airtime: card checkout link, paid by webhook, completion sent on WhatsApp', async () => {
    const waId = newWaId();
    const networks = await say(waId, '1');
    expect(last(networks).kind).toBe('list');
    expect(bodyOf(last(networks))).toMatch(/Choose the network/);
    const phone = await say(waId, '1'); // MTN
    expect(idsOf(last(phone))).toEqual(['x:self', 'x:cancel']);
    expect(all(await say(waId, '0803 123'))).toMatch(/not a valid Nigerian mobile number/);
    const amount = await say(waId, 'x:self');
    expect(all(amount)).toMatch(/How much airtime/);
    expect(all(await say(waId, '20.50'))).toMatch(/whole naira/);
    const confirm = await say(waId, '500');
    expect(all(confirm)).toMatch(/Total: ₦500\.00/);
    expect(all(confirm)).toMatch(/terms/);
    expect(idsOf(last(confirm))).toEqual(['x:confirm', 'x:cancel']);

    const pay = await say(waId, 'x:confirm');
    // A WhatsApp-only customer has no wallet PIN: straight to the hosted checkout.
    expect(all(pay)).toContain('https://checkout.paystack.test/');
    expect(all(pay)).not.toMatch(/PIN:|password:/i);

    const order = await latestOrder(waId);
    expect(order).toMatchObject({
      channel: 'WHATSAPP',
      status: 'PENDING_PAYMENT',
      totalKobo: 50_000n,
    });
    expect(JSON.stringify(order.beneficiary)).toContain(waId.slice(-3));
    const user = await ctx.prisma.user.findUniqueOrThrow({
      where: { phone: `+${waId}` },
      include: { customerProfile: true },
    });
    expect(user.status).toBe('ACTIVE');
    expect(user.customerProfile).toMatchObject({
      firstName: 'Chidi',
      lastName: 'Okafor',
      whatsappWaId: waId,
      consentVersion: 'whatsapp-v1',
    });

    const before = wa.sent.length;
    await payByCard(order.id);
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'SUCCESS',
    );
    const notices = all(wa.to(waId, before));
    expect(notices).toMatch(/payment.*received/i);
    expect(notices).toContain(order.orderNumber);
    expect(notices).toMatch(/successful|delivered|completed/i);

    // In-app notifications are created too.
    const inApp = await ctx.prisma.notification.count({
      where: { userId: user.id, channel: 'IN_APP' },
    });
    expect(inApp).toBeGreaterThanOrEqual(2);
  });

  it('data: wallet payment through a signed one-time link', async () => {
    const c = await walletCustomer();
    await say(c.waId, '2');
    const plans = await say(c.waId, 'n:AIRTEL');
    expect(idsOf(last(plans)).length).toBe(2);
    await say(c.waId, '1');
    const confirm = await say(c.waId, '08031234567');
    expect(all(confirm)).toMatch(/This number looks like MTN/);
    const method = await say(c.waId, 'x:confirm');
    expect(idsOf(last(method))).toEqual(['x:card', 'x:wallet', 'x:cancelorder']);
    const link = await say(c.waId, 'x:wallet');
    const url = /https:\/\/app\.servora\.test\/pay\/wallet\?t=(\S+)/.exec(all(link));
    expect(url).not.toBeNull();
    expect(all(link)).toMatch(/Never type your PIN/);
    const token = decodeURIComponent(url![1]!);
    const order = await latestOrder(c.waId);

    // Another account cannot use the link.
    const other = await createCustomer(ctx);
    const wrong = await ctx
      .http()
      .post('/api/v1/wallet-links/describe')
      .set(auth(other))
      .send({ token });
    expect(wrong.status).toBe(403);
    expect(wrong.body.code).toBe('LINK_WRONG_ACCOUNT');
    // Tampered token.
    const bad = await ctx
      .http()
      .post('/api/v1/wallet-links/describe')
      .set(auth(c))
      .send({ token: `${token.slice(0, -2)}xx` });
    expect(bad.body.code).toBe('LINK_INVALID');

    const desc = await ctx
      .http()
      .post('/api/v1/wallet-links/describe')
      .set(auth(c))
      .send({ token })
      .expect(200);
    expect(desc.body).toMatchObject({ orderNumber: order.orderNumber });

    const wrongPin = await ctx
      .http()
      .post('/api/v1/wallet-links/confirm')
      .set(auth(c))
      .set('Idempotency-Key', `wl-bad-${order.id}`)
      .send({ token, pin: '1111' });
    expect(wrongPin.status).toBeGreaterThanOrEqual(400);

    await ctx
      .http()
      .post('/api/v1/wallet-links/confirm')
      .set(auth(c))
      .set('Idempotency-Key', `wl-${order.id}`)
      .send({ token, pin: '2580' })
      .expect(200);
    await jobs(ctx).drainInline();
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'SUCCESS',
    );

    const reuse = await ctx
      .http()
      .post('/api/v1/wallet-links/confirm')
      .set(auth(c))
      .set('Idempotency-Key', `wl-again-${order.id}`)
      .send({ token, pin: '2580' });
    expect(reuse.status).toBe(410);
    expect(reuse.body.code).toBe('LINK_USED');
  });

  it('electricity: meter verified, name masked, minimum enforced', async () => {
    const waId = newWaId();
    await say(waId, '3');
    const type = await say(waId, '1'); // IKEDC
    expect(bodyOf(last(type))).toMatch(/prepaid or postpaid/);
    expect(all(await say(waId, '1'))).toMatch(/meter number/);
    expect(all(await say(waId, '45000000000'))).toMatch(/could not|not found|verify/i);
    const verified = await say(waId, '45012345678');
    expect(all(verified)).toContain('M*** C****');
    expect(all(verified)).not.toContain('MOCK CUSTOMER');
    expect(all(verified)).not.toContain('Mock Street');
    expect(all(await say(waId, '500'))).toMatch(/minimum is ₦1,000/);
    const confirm = await say(waId, '2000');
    expect(all(confirm)).toMatch(/Total: ₦2,000\.00/);
    await say(waId, 'x:confirm');
    const order = await latestOrder(waId);
    expect(JSON.stringify(order.beneficiary)).toContain('5678');

    const before = wa.sent.length;
    await payByCard(order.id);
    expect((await ctx.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe(
      'SUCCESS',
    );
    // The token goes to the owner's own WhatsApp number.
    expect(all(wa.to(waId, before))).toMatch(/MOCK-\d{4}-\d{4}/);
  });

  it('cable: verify card, renew at the quoted amount', async () => {
    const waId = newWaId();
    await say(waId, '4');
    expect(all(await say(waId, '1'))).toMatch(/smartcard/i);
    const action = await say(waId, '7012345678');
    expect(all(action)).toMatch(/Current bouquet: Mock Compact/);
    expect(idsOf(last(action))).toEqual(['x:renew', 'x:change']);
    const confirm = await say(waId, 'x:renew');
    expect(all(confirm)).toMatch(/Total: ₦10,500\.00/);
    await say(waId, 'x:confirm');
    expect(await latestOrder(waId)).toMatchObject({
      totalKobo: 1_050_000n,
      status: 'PENDING_PAYMENT',
    });
  });

  it('cable: change bouquet', async () => {
    const waId = newWaId();
    await say(waId, '4');
    await say(waId, '1');
    await say(waId, '7012345678');
    const bouquets = await say(waId, 'x:change');
    expect(all(bouquets)).toMatch(/Choose a bouquet/);
    const confirm = await say(waId, '1');
    expect(all(confirm)).toMatch(/DStv Padi/);
    await say(waId, 'x:confirm');
    expect(await latestOrder(waId)).toMatchObject({ totalKobo: 360_000n });
  });
});

describe('tracking and support', () => {
  it('tracks recent orders by list or by typed order number', async () => {
    const fresh = newWaId();
    expect(all(await say(fresh, '8'))).toMatch(/no orders yet/);

    await say(fresh, '1');
    await say(fresh, '1');
    await say(fresh, 'x:self');
    await say(fresh, '100');
    await say(fresh, 'x:confirm');
    const order = await latestOrder(fresh);
    const list = await say(fresh, '8');
    expect(idsOf(last(list))).toEqual([`o:${order.id}`]);
    const detail = await say(fresh, '1');
    expect(all(detail)).toContain(order.orderNumber);
    expect(all(detail)).toMatch(/Awaiting payment/);

    await say(fresh, '8');
    const typed = await say(fresh, order.orderNumber.toLowerCase());
    expect(all(typed)).toContain(order.orderNumber);
  });

  it('hands over to a human, relays both ways, and returns to the bot when resolved', async () => {
    const waId = newWaId();
    const open = await say(waId, '9');
    expect(all(open)).toMatch(/connected to our support team \(ticket TKT-/);
    expect((await conversation(waId)).status).toBe('HUMAN');

    // While HUMAN, messages go to the ticket — the bot stays quiet, even for "1".
    expect(await say(waId, 'My data did not arrive')).toHaveLength(0);
    expect(await say(waId, '1')).toHaveLength(0);
    const ticket = await ctx.prisma.supportTicket.findFirstOrThrow({
      where: { conversation: { waId } },
      include: { messages: { orderBy: { createdAt: 'asc' } } },
    });
    expect(ticket.channel).toBe('WHATSAPP');
    expect(ticket.messages.map((m) => m.body)).toEqual(['My data did not arrive', '1']);

    const inbox = await ctx
      .http()
      .get('/api/v1/admin/support/tickets')
      .query({ channel: 'WHATSAPP' })
      .set(auth(staff))
      .expect(200);
    expect(JSON.stringify(inbox.body)).toContain(ticket.ticketNumber);

    const before = wa.sent.length;
    await ctx
      .http()
      .post(`/api/v1/admin/support/tickets/${ticket.id}/messages`)
      .set(auth(staff))
      .send({ body: 'Sorry about that — checking now.' })
      .expect(200);
    expect(all(wa.to(waId, before))).toContain('Support: Sorry about that — checking now.');

    // Internal notes never reach the customer.
    const before2 = wa.sent.length;
    await ctx
      .http()
      .post(`/api/v1/admin/support/tickets/${ticket.id}/messages`)
      .set(auth(staff))
      .send({ body: 'internal: check provider logs', internal: true })
      .expect(200);
    expect(wa.to(waId, before2)).toHaveLength(0);

    await ctx
      .http()
      .patch(`/api/v1/admin/support/tickets/${ticket.id}/status`)
      .set(auth(staff))
      .send({ status: 'RESOLVED' })
      .expect(200);
    expect((await conversation(waId)).status).toBe('BOT');
    expect(last(await say(waId, 'hi')).kind).toBe('list');
  });

  it('staff cannot message outside the 24-hour window', async () => {
    const waId = newWaId();
    await say(waId, '9');
    const c = await conversation(waId);
    await ctx.prisma.conversation.update({
      where: { id: c.id },
      data: { lastInboundAt: new Date(Date.now() - 25 * 3_600_000) },
    });
    const ticket = await ctx.prisma.supportTicket.findFirstOrThrow({
      where: { conversationId: c.id },
    });
    const res = await ctx
      .http()
      .post(`/api/v1/admin/support/tickets/${ticket.id}/messages`)
      .set(auth(staff))
      .send({ body: 'Hello?' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('WHATSAPP_WINDOW_CLOSED');
  });

  it('web customers open tickets and see replies; others cannot read them', async () => {
    const c = await createCustomer(ctx);
    const t = await ctx
      .http()
      .post('/api/v1/support/tickets')
      .set(auth(c))
      .send({ subject: 'Wrong number', body: 'I typed the wrong number for my airtime.' })
      .expect(201);
    await ctx
      .http()
      .post(`/api/v1/admin/support/tickets/${t.body.id}/messages`)
      .set(auth(staff))
      .send({ body: 'We can help.' })
      .expect(200);
    const mine = await ctx
      .http()
      .get(`/api/v1/support/tickets/${t.body.id}`)
      .set(auth(c))
      .expect(200);
    expect(JSON.stringify(mine.body)).toContain('We can help.');
    await jobs(ctx).drainInline();
    const notes = await ctx.http().get('/api/v1/notifications').set(auth(c)).expect(200);
    expect(JSON.stringify(notes.body)).toMatch(/support/i);

    const other = await createCustomer(ctx);
    await ctx.http().get(`/api/v1/support/tickets/${t.body.id}`).set(auth(other)).expect(404);
  });
});

describe('receipts and CSRF bootstrap', () => {
  it('a paid order has a PDF receipt; an unpaid one does not', async () => {
    const c = await walletCustomer();
    const products = await ctx.prisma.serviceProduct.findFirstOrThrow({
      where: { code: 'AIRTIME_MTN' },
    });
    const created = await ctx
      .http()
      .post('/api/v1/orders')
      .set(auth(c))
      .set('Idempotency-Key', `rcpt-${c.userId}`)
      .send({ productId: products.id, amountKobo: '20000', attributes: { phone: '08031234567' } })
      .expect(201);
    await ctx.http().get(`/api/v1/orders/${created.body.id}/receipt.pdf`).set(auth(c)).expect(409);
    await ctx
      .http()
      .post(`/api/v1/orders/${created.body.id}/pay-with-wallet`)
      .set(auth(c))
      .set('Idempotency-Key', `rcpt-pay-${c.userId}`)
      .send({ pin: '2580' })
      .expect(200);
    await jobs(ctx).drainInline();
    const pdf = await ctx
      .http()
      .get(`/api/v1/orders/${created.body.id}/receipt.pdf`)
      .set(auth(c))
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on('data', (d: Buffer) => chunks.push(d));
        res.on('end', () => cb(null, Buffer.concat(chunks)));
      })
      .expect(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    const text = (pdf.body as Buffer).toString('latin1');
    expect(text.startsWith('%PDF-1.4')).toBe(true);
    expect(text).toContain(created.body.orderNumber);
    expect(text).toContain('NGN 200.00');
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);

    const other = await createCustomer(ctx);
    await ctx
      .http()
      .get(`/api/v1/orders/${created.body.id}/receipt.pdf`)
      .set(auth(other))
      .expect(404);
  });

  it('GET /auth/csrf returns the cookie session token', async () => {
    const empty = await ctx.http().get('/api/v1/auth/csrf').expect(200);
    expect(empty.body).toEqual({ csrfToken: null });
    const c = await createCustomer(ctx);
    const login = await ctx
      .http()
      .post('/api/v1/auth/login')
      .set('X-Forwarded-For', c.ip)
      .send({ identifier: c.phone, password: PASSWORD })
      .expect(200);
    const cookies = login.headers['set-cookie'] as unknown as string[];
    const res = await ctx.http().get('/api/v1/auth/csrf').set('Cookie', cookies).expect(200);
    expect(res.body.csrfToken).toBe(login.body.csrfToken);
  });
});
