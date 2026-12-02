import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PaystackGateway } from './paystack.gateway.js';

const SECRET = 'sk_test_unit';

function stub(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    calls.push({ url: url.toString(), init });
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return {
    gw: new PaystackGateway({ secretKey: SECRET, baseUrl: 'https://api.paystack.co' }, fetchImpl),
    calls,
  };
}

describe('PaystackGateway', () => {
  it('is unconfigured without a secret key', () => {
    expect(new PaystackGateway({ secretKey: undefined, baseUrl: 'https://x' }).isConfigured()).toBe(
      false,
    );
  });

  it('initializes with kobo amounts and bearer auth', async () => {
    const { gw, calls } = stub(200, {
      status: true,
      data: { authorization_url: 'https://checkout/abc', reference: 'R1' },
    });
    const res = await gw.initialize({
      reference: 'R1',
      amountKobo: 150050n,
      email: 'a@b.ng',
      callbackUrl: 'https://cb',
      description: 'x',
      metadata: {},
    });
    expect(res.checkoutUrl).toBe('https://checkout/abc');
    expect(JSON.parse(calls[0]!.init.body as string).amount).toBe('150050');
    expect((calls[0]!.init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${SECRET}`,
    );
  });

  it('maps verify responses and strips PII', async () => {
    const { gw } = stub(200, {
      status: true,
      data: {
        id: 9,
        reference: 'R1',
        status: 'success',
        amount: 100000,
        currency: 'NGN',
        fees: 1500,
        customer: { email: 'x@y' },
        authorization: { last4: '1234' },
      },
    });
    const v = await gw.verify('R1');
    expect(v).toMatchObject({
      status: 'SUCCESS',
      amountKobo: 100000n,
      currency: 'NGN',
      gatewayReference: '9',
      feeKobo: 1500n,
    });
    expect(JSON.stringify(v.redacted)).not.toContain('x@y');
    expect(JSON.stringify(v.redacted)).not.toContain('1234');
  });

  it('treats unknown references as NOT_FOUND', async () => {
    const { gw } = stub(404, { status: false, message: 'Transaction reference not found' });
    expect((await gw.verify('NOPE')).status).toBe('NOT_FOUND');
  });

  it('throws (outcome unknown) on 5xx, garbage, mismatched references and unknown statuses', async () => {
    await expect(stub(502, { status: false }).gw.verify('R1')).rejects.toThrow();
    await expect(stub(200, '<html>').gw.verify('R1')).rejects.toThrow();
    await expect(
      stub(200, {
        status: true,
        data: { reference: 'OTHER', status: 'success', amount: 1 },
      }).gw.verify('R1'),
    ).rejects.toThrow();
    await expect(
      stub(200, { status: true, data: { reference: 'R1', status: 'weird' } }).gw.verify('R1'),
    ).rejects.toThrow();
    await expect(
      stub(200, {
        status: true,
        data: { reference: 'R1', status: 'success', amount: 1.5 },
      }).gw.verify('R1'),
    ).rejects.toThrow();
  });

  it('verifies webhook HMAC-SHA512 over the raw body in constant time', () => {
    const { gw } = stub(200, {});
    const raw = Buffer.from('{"event":"charge.success","data":{"reference":"R1"}}');
    const sig = createHmac('sha512', SECRET).update(raw).digest('hex');
    expect(gw.verifyWebhookSignature(raw, { 'x-paystack-signature': sig })).toBe(true);
    expect(
      gw.verifyWebhookSignature(Buffer.from(raw.toString().replace('R1', 'R2')), {
        'x-paystack-signature': sig,
      }),
    ).toBe(false);
    expect(gw.verifyWebhookSignature(raw, { 'x-paystack-signature': 'abc' })).toBe(false);
    expect(gw.verifyWebhookSignature(raw, {})).toBe(false);
  });

  it('parses webhook kinds', () => {
    const { gw } = stub(200, {});
    expect(
      gw.parseWebhook({ event: 'charge.success', data: { id: 1, reference: 'R1' } }),
    ).toMatchObject({ kind: 'PAYMENT', reference: 'R1' });
    expect(
      gw.parseWebhook({ event: 'refund.processed', data: { id: 7, transaction_reference: 'R1' } }),
    ).toMatchObject({ kind: 'REFUND', reference: 'R1' });
    expect(gw.parseWebhook({ event: 'subscription.create', data: {} }).kind).toBe('OTHER');
  });

  it('maps refund states; a 4xx rejection is a definitive failure', async () => {
    expect(
      (
        await stub(200, { status: true, data: { id: 5, status: 'pending' } }).gw.refund({
          transactionReference: 'R1',
          amountKobo: 1n,
          refundReference: 'x',
          reason: 'r',
          currency: 'NGN',
        })
      ).state,
    ).toBe('PENDING');
    expect(
      (
        await stub(400, {
          status: false,
          message: 'Transaction has been fully reversed',
        }).gw.refund({
          transactionReference: 'R1',
          amountKobo: 1n,
          refundReference: 'x',
          reason: 'r',
          currency: 'NGN',
        })
      ).state,
    ).toBe('FAILED');
    await expect(
      stub(500, {}).gw.refund({
        transactionReference: 'R1',
        amountKobo: 1n,
        refundReference: 'x',
        reason: 'r',
        currency: 'NGN',
      }),
    ).rejects.toThrow();
  });
});
