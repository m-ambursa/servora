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

describe('MonnifyGateway reserved accounts', () => {
  const reserved = {
    accountReference: 'SVRWABC',
    accountName: 'Ada Phones',
    status: 'ACTIVE',
    accounts: [
      {
        bankCode: '035',
        bankName: 'Wema bank',
        accountNumber: '5000000001',
        accountName: 'Ada Phones',
      },
    ],
  };
  const req = {
    accountReference: 'SVRWABC',
    accountName: 'Ada Phones',
    customerName: 'Ada Obi',
    email: 'ada@example.com',
    bvn: '22222222222',
  };

  it('creates an account and sends exactly one identity number', async () => {
    let sent: Record<string, unknown> = {};
    const fetchImpl = (async (url: URL, init: RequestInit) => {
      if (url.pathname === '/api/v1/auth/login')
        return new Response(JSON.stringify(login.body), { status: 200 });
      sent = JSON.parse(init.body as string) as Record<string, unknown>;
      return new Response(JSON.stringify({ requestSuccessful: true, responseBody: reserved }), {
        status: 200,
      });
    }) as unknown as typeof fetch;
    const gw = new MonnifyGateway(CFG, fetchImpl);
    const out = await gw.createReservedAccount(req);
    expect(out.accounts[0]!.accountNumber).toBe('5000000001');
    expect(sent).toMatchObject({
      accountReference: 'SVRWABC',
      bvn: '22222222222',
      contractCode: '123',
    });
    expect(sent).not.toHaveProperty('nin');
    await expect(gw.createReservedAccount({ ...req, nin: '11111111111' })).rejects.toThrow(
      /Exactly one/,
    );
  });

  it('reports a refusal distinctly from an outage, and looks accounts up', async () => {
    const { gw } = stub({
      '/api/v1/auth/login': login,
      '/api/v2/bank-transfer/reserved-accounts': {
        status: 400,
        body: { requestSuccessful: false, responseMessage: 'Invalid BVN' },
      },
      '/api/v2/bank-transfer/reserved-accounts/SVRWABC': {
        status: 200,
        body: { requestSuccessful: true, responseBody: reserved },
      },
    });
    await expect(gw.createReservedAccount(req)).rejects.toMatchObject({
      name: 'ReservedAccountRefusedError',
    });
    expect((await gw.getReservedAccount('SVRWABC'))?.accountReference).toBe('SVRWABC');
    expect(await gw.getReservedAccount('NOPE')).toBeNull();

    const down = stub({
      '/api/v1/auth/login': login,
      '/api/v2/bank-transfer/reserved-accounts': { status: 502, body: {} },
    });
    await expect(down.gw.createReservedAccount(req)).rejects.toMatchObject({
      name: 'GatewayHttpError',
    });
  });

  it('rejects an account response without valid account numbers', async () => {
    const { gw } = stub({
      '/api/v1/auth/login': login,
      '/api/v2/bank-transfer/reserved-accounts/SVRWABC': {
        status: 200,
        body: {
          requestSuccessful: true,
          responseBody: { ...reserved, accounts: [{ accountNumber: '123' }] },
        },
      },
    });
    await expect(gw.getReservedAccount('SVRWABC')).rejects.toThrow(/incomplete/);
  });

  it('verifies a transfer by transaction reference, with its product', async () => {
    const { gw } = stub({
      '/api/v1/auth/login': login,
      '/api/v2/transactions/MNFY%7C20%7CX1': {
        status: 200,
        body: {
          requestSuccessful: true,
          responseBody: {
            transactionReference: 'MNFY|20|X1',
            paymentReference: 'MNFY|20|P1',
            paymentStatus: 'PAID',
            amountPaid: '5000.00',
            currencyCode: 'NGN',
            product: { type: 'RESERVED_ACCOUNT', reference: 'SVRWABC' },
            accountDetails: { accountName: 'Payer Name', accountNumber: '0123456789' },
          },
        },
      },
    });
    const r = await gw.verifyTransfer('MNFY|20|X1');
    expect(r).toMatchObject({
      status: 'SUCCESS',
      amountKobo: 500_000n,
      paymentReference: 'MNFY|20|P1',
      product: { type: 'RESERVED_ACCOUNT', reference: 'SVRWABC' },
    });
    expect(JSON.stringify(r.redacted)).not.toContain('Payer Name');
    expect((await gw.verifyTransfer('MNFY|20|NONE')).status).toBe('NOT_FOUND');
  });

  it('classifies reserved account webhooks by product type', () => {
    const gw = new MonnifyGateway(CFG);
    expect(
      gw.parseWebhook({
        eventType: 'SUCCESSFUL_TRANSACTION',
        eventData: {
          transactionReference: 'MNFY|20|X1',
          paymentReference: 'MNFY|20|P1',
          product: { type: 'RESERVED_ACCOUNT', reference: 'SVRWABC' },
        },
      }),
    ).toMatchObject({ kind: 'RESERVED_ACCOUNT', reference: 'MNFY|20|X1' });
    expect(
      gw.parseWebhook({
        eventType: 'SUCCESSFUL_TRANSACTION',
        eventData: {
          transactionReference: 'T',
          paymentReference: 'SVR-1',
          product: { type: 'WEB_SDK' },
        },
      }),
    ).toMatchObject({ kind: 'PAYMENT', reference: 'SVR-1' });
  });
});
