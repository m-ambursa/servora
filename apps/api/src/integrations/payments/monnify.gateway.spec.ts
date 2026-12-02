import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MonnifyGateway, koboToNairaDecimal, monnifyAmountToKobo } from './monnify.gateway.js';

const CFG = {
  apiKey: 'MK_TEST_X',
  secretKey: 'secret',
  contractCode: '123',
  baseUrl: 'https://sandbox.monnify.com',
};

function stub(routes: Record<string, { status: number; body: unknown }>) {
  const calls: string[] = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    calls.push(`${init.method} ${url.pathname}`);
    const r = routes[url.pathname] ?? { status: 404, body: {} };
    return new Response(JSON.stringify(r.body), { status: r.status });
  }) as unknown as typeof fetch;
  return { gw: new MonnifyGateway(CFG, fetchImpl), calls };
}

const login = {
  status: 200,
  body: { requestSuccessful: true, responseBody: { accessToken: 'tok', expiresIn: 3600 } },
};

describe('Monnify amount conversion', () => {
  it('converts exactly between kobo and naira decimals', () => {
    expect(koboToNairaDecimal(150005n)).toBe('1500.05');
    expect(koboToNairaDecimal(7n)).toBe('0.07');
    expect(monnifyAmountToKobo(1500.05)).toBe(150005n);
    expect(monnifyAmountToKobo(0.1 + 0.2)).toBe(30n);
    expect(monnifyAmountToKobo('20.5')).toBe(2050n);
    expect(monnifyAmountToKobo(-1)).toBeUndefined();
    expect(monnifyAmountToKobo('abc')).toBeUndefined();
  });
});

describe('MonnifyGateway', () => {
  it('requires api key, secret and contract code', () => {
    expect(new MonnifyGateway({ ...CFG, contractCode: undefined }).isConfigured()).toBe(false);
    expect(new MonnifyGateway(CFG).isConfigured()).toBe(true);
  });

  it('caches the access token across calls', async () => {
    const query = {
      status: 200,
      body: {
        requestSuccessful: true,
        responseBody: {
          paymentReference: 'R1',
          paymentStatus: 'PAID',
          amountPaid: 1000,
          currency: 'NGN',
          transactionReference: 'MNFY|1',
        },
      },
    };
    const { gw, calls } = stub({
      '/api/v1/auth/login': login,
      '/api/v2/merchant/transactions/query': query,
    });
    await gw.verify('R1');
    await gw.verify('R1');
    expect(calls.filter((c) => c.endsWith('/login'))).toHaveLength(1);
  });

  it('maps payment statuses, including partial payment for amount checks downstream', async () => {
    const make = (paymentStatus: string, amountPaid: number) =>
      stub({
        '/api/v1/auth/login': login,
        '/api/v2/merchant/transactions/query': {
          status: 200,
          body: {
            requestSuccessful: true,
            responseBody: { paymentReference: 'R1', paymentStatus, amountPaid, currency: 'NGN' },
          },
        },
      }).gw.verify('R1');
    expect(await make('PAID', 1000)).toMatchObject({ status: 'SUCCESS', amountKobo: 100000n });
    expect(await make('PARTIALLY_PAID', 400.5)).toMatchObject({
      status: 'SUCCESS',
      amountKobo: 40050n,
    });
    expect((await make('EXPIRED', 0)).status).toBe('ABANDONED');
    expect((await make('PENDING', 0)).status).toBe('PENDING');
    await expect(make('MYSTERY', 0)).rejects.toThrow();
  });

  it('verifies the monnify-signature header', () => {
    const { gw } = stub({});
    const raw = Buffer.from('{"eventType":"SUCCESSFUL_TRANSACTION"}');
    const sig = createHmac('sha512', CFG.secretKey).update(raw).digest('hex');
    expect(gw.verifyWebhookSignature(raw, { 'monnify-signature': sig })).toBe(true);
    expect(gw.verifyWebhookSignature(raw, { 'monnify-signature': sig.replace(/.$/, '0') })).toBe(
      false,
    );
  });

  it('parses transaction and refund webhooks', () => {
    const { gw } = stub({});
    expect(
      gw.parseWebhook({
        eventType: 'SUCCESSFUL_TRANSACTION',
        eventData: { paymentReference: 'R1', transactionReference: 'T1' },
      }),
    ).toMatchObject({ kind: 'PAYMENT', reference: 'R1', eventId: 'SUCCESSFUL_TRANSACTION:T1' });
    expect(
      gw.parseWebhook({
        eventType: 'SUCCESSFUL_REFUND',
        eventData: { refundReference: 'F1', paymentReference: 'R1' },
      }),
    ).toMatchObject({ kind: 'REFUND' });
  });
});
