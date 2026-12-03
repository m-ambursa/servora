import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppError } from '../../common/errors/app-error.js';
import { verifyVmonieSignature, VmonieProvider } from './vmonie.provider.js';
import type { VtuPurchaseRequest } from './vtu-provider.port.js';

const REQUEST_ID = '202612031545S7K2M9Q4X1A1';
const SECRET = 'whsec_test_secret';

/** Bill view as documented for POST /bills, GET /bills/{reference}, by-key and webhooks. */
function bill(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    reference: 'VMB01JTEST0001',
    idempotencyKey: REQUEST_ID,
    status: 'SUCCESSFUL',
    type: 'AIRTIME',
    billerId: 'airtime-mtn',
    billerName: 'MTN',
    productCode: null,
    productName: null,
    customerIdentifier: '08031234567',
    customerName: null,
    vendType: null,
    amountMinor: '10000',
    feeMinor: '0',
    discountMinor: '0',
    totalMinor: '10000',
    commissionMinor: '180',
    currency: 'NGN',
    token: null,
    failureReason: null,
    createdAt: '2026-12-03T14:45:00.000Z',
    completedAt: '2026-12-03T14:45:02.000Z',
    ...over,
  };
}

function provider(responses: Array<{ status?: number; body: unknown }>, webhookSecret?: string) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (url: URL, init: RequestInit) => {
    calls.push({ url: url.toString(), init });
    const next = responses.shift();
    if (!next) throw new Error('no scripted response');
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), {
      status: next.status ?? 200,
    });
  }) as unknown as typeof fetch;
  return {
    vmonie: new VmonieProvider(
      { apiKey: 'vmk_live_test', baseUrl: 'https://vmonie.example/', webhookSecret },
      fetchImpl,
    ),
    calls,
  };
}

const headers = (c: { init: RequestInit }) => c.init.headers as Record<string, string>;
const sent = (c: { init: RequestInit }) => JSON.parse(c.init.body as string) as unknown;

const airtime: VtuPurchaseRequest = {
  requestId: REQUEST_ID,
  providerProductCode: 'airtime-mtn',
  serviceCode: 'AIRTIME',
  faceValueKobo: 10_000n,
  attributes: { phone: '+2348031234567' },
};
const data: VtuPurchaseRequest = {
  requestId: REQUEST_ID,
  providerProductCode: 'data-mtn|mtn-1gb-30d',
  serviceCode: 'DATA',
  faceValueKobo: 50_000n,
  attributes: { phone: '+2348031234567' },
};
const prepaid: VtuPurchaseRequest = {
  requestId: REQUEST_ID,
  providerProductCode: 'power-ikedc|prepaid',
  serviceCode: 'ELECTRICITY',
  faceValueKobo: 200_000n,
  attributes: { meterNumber: '45031234567', phone: '+2348031234567' },
};
const cable: VtuPurchaseRequest = {
  requestId: REQUEST_ID,
  providerProductCode: 'cable-dstv|dstv-padi',
  serviceCode: 'CABLE_TV',
  faceValueKobo: 440_000n,
  attributes: { smartcardNumber: '7012345678', phone: '+2348031234567' },
};

describe('VmonieProvider purchase', () => {
  it('pays airtime with bearer auth, our request id as Idempotency-Key and kobo strings', async () => {
    const { vmonie, calls } = provider([{ status: 201, body: bill() }]);
    const r = await vmonie.purchase(airtime);
    expect(r).toMatchObject({
      outcome: 'SUCCESS',
      providerReference: 'VMB01JTEST0001',
      costKobo: 10_000n,
    });
    expect(calls[0]!.url).toBe('https://vmonie.example/api/v1/business/v1/bills');
    expect(calls[0]!.init.method).toBe('POST');
    expect(headers(calls[0]!)).toMatchObject({
      Authorization: 'Bearer vmk_live_test',
      'Idempotency-Key': REQUEST_ID,
    });
    expect(sent(calls[0]!)).toEqual({
      type: 'AIRTIME',
      billerId: 'airtime-mtn',
      customerIdentifier: '08031234567',
      amountMinor: '10000',
    });
    // Nothing that identifies the customer is kept in the stored response.
    expect(JSON.stringify(r.redactedResponse)).not.toContain('08031234567');
  });

  it('refuses part-naira airtime before calling VMonie', async () => {
    const { vmonie, calls } = provider([]);
    await expect(vmonie.purchase({ ...airtime, faceValueKobo: 10_050n })).rejects.toThrow(
      /whole naira/,
    );
    expect(calls).toHaveLength(0);
  });

  it('sends the data bundle code and the price we sold it at', async () => {
    const { vmonie, calls } = provider([
      { status: 201, body: bill({ type: 'DATA', billerId: 'data-mtn', totalMinor: '50000' }) },
    ]);
    expect((await vmonie.purchase(data)).outcome).toBe('SUCCESS');
    expect(sent(calls[0]!)).toEqual({
      type: 'DATA',
      billerId: 'data-mtn',
      customerIdentifier: '08031234567',
      productCode: 'mtn-1gb-30d',
      amountMinor: '50000',
    });
  });

  it('pays cable with the smartcard and plan code', async () => {
    const { vmonie, calls } = provider([
      { status: 201, body: bill({ type: 'CABLE_TV', totalMinor: '440000' }) },
    ]);
    await vmonie.purchase(cable);
    expect(sent(calls[0]!)).toEqual({
      type: 'CABLE_TV',
      billerId: 'cable-dstv',
      customerIdentifier: '7012345678',
      productCode: 'dstv-padi',
    });
  });

  it('prepaid electricity is only a success once the token is there', async () => {
    const paid = { type: 'ELECTRICITY', vendType: 'PREPAID', totalMinor: '200000' };
    const { vmonie, calls } = provider([
      { status: 201, body: bill({ ...paid, token: null }) },
      { status: 201, body: bill({ ...paid, token: '1234-5678-9012-3456-7890' }) },
    ]);
    const first = await vmonie.purchase(prepaid);
    expect(first.outcome).toBe('PENDING');
    const second = await vmonie.purchase(prepaid);
    expect(second).toMatchObject({ outcome: 'SUCCESS', token: '1234-5678-9012-3456-7890' });
    expect(JSON.stringify(second.redactedResponse)).not.toContain('1234-5678');
    expect(sent(calls[0]!)).toEqual({
      type: 'ELECTRICITY',
      billerId: 'power-ikedc',
      customerIdentifier: '45031234567',
      amountMinor: '200000',
    });
  });

  it('maps PENDING, FAILED and REVERSED bills', async () => {
    const { vmonie } = provider([
      { status: 201, body: bill({ status: 'PENDING', completedAt: null }) },
      { status: 201, body: bill({ status: 'FAILED', failureReason: 'Biller declined' }) },
      { status: 201, body: bill({ status: 'REVERSED' }) },
    ]);
    expect((await vmonie.purchase(airtime)).outcome).toBe('PENDING');
    expect(await vmonie.purchase(airtime)).toMatchObject({
      outcome: 'FAILED',
      failureKind: 'OTHER',
      message: 'Biller declined',
    });
    expect((await vmonie.purchase(airtime)).outcome).toBe('FAILED');
  });

  it('declines that charged nothing are definitive failures', async () => {
    const { vmonie } = provider([
      { status: 422, body: { code: 'INSUFFICIENT_FUNDS', message: 'Wallet balance too low' } },
      { status: 400, body: { code: 'PHONE_INVALID', message: 'Invalid phone' } },
      { status: 422, body: { code: 'AMOUNT_TOO_LOW', message: 'Too low', details: {} } },
      { status: 403, body: { code: 'IP_NOT_ALLOWED', message: 'IP not allowed' } },
      { status: 401, body: {} },
    ]);
    expect(await vmonie.purchase(airtime)).toMatchObject({
      outcome: 'FAILED',
      failureKind: 'PROVIDER_LOW_BALANCE',
    });
    expect((await vmonie.purchase(airtime)).failureKind).toBe('INVALID_BENEFICIARY');
    expect((await vmonie.purchase(airtime)).failureKind).toBe('INVALID_BENEFICIARY');
    expect((await vmonie.purchase(airtime)).failureKind).toBe('PROVIDER_UNAVAILABLE');
    expect((await vmonie.purchase(airtime)).failureKind).toBe('PROVIDER_UNAVAILABLE');
  });

  it('throws (so the pipeline asks by key) whenever a bill might exist', async () => {
    for (const r of [
      { status: 500, body: { code: 'INTERNAL_ERROR' } },
      { status: 503, body: { code: 'BILLS_TEMPORARILY_UNAVAILABLE' } },
      { status: 409, body: { code: 'IDEMPOTENCY_KEY_REUSED' } },
      { status: 422, body: { code: 'SOMETHING_NEW' } },
      { status: 201, body: '<html>gateway</html>' },
      { status: 201, body: bill({ status: 'WEIRD' }) },
      { status: 201, body: bill({ idempotencyKey: 'someone-elses-key-123' }) },
    ]) {
      const { vmonie } = provider([r]);
      await expect(vmonie.purchase(airtime)).rejects.toThrow();
    }
  });
});

describe('VmonieProvider requery', () => {
  it('looks the bill up by idempotency key', async () => {
    const { vmonie, calls } = provider([
      { body: bill({ status: 'SUCCESSFUL' }) },
      { status: 404, body: { code: 'NOT_FOUND', message: 'Not found' } },
    ]);
    expect((await vmonie.requery(airtime)).outcome).toBe('SUCCESS');
    expect(calls[0]!.url).toBe(
      `https://vmonie.example/api/v1/business/v1/bills/by-key/${REQUEST_ID}`,
    );
    expect(calls[0]!.init.method).toBe('GET');
    expect((await vmonie.requery(airtime)).outcome).toBe('NOT_FOUND');
  });

  it('throws on rate limits and server errors', async () => {
    const { vmonie } = provider([
      { status: 429, body: { code: 'TOO_MANY_REQUESTS' } },
      { status: 502, body: {} },
    ]);
    await expect(vmonie.requery(airtime)).rejects.toThrow();
    await expect(vmonie.requery(airtime)).rejects.toThrow();
  });
});

describe('VmonieProvider lookups', () => {
  const validated = {
    billerId: 'power-ikedc',
    type: 'ELECTRICITY',
    customerIdentifier: '45031234567',
    customerName: 'ADA OBI',
    vendType: 'PREPAID',
    minAmountMinor: '100000',
    maxAmountMinor: '50000000',
    outstandingMinor: null,
    address: '12 Allen Avenue, Ikeja',
  };

  it('validates a meter and returns the holder, address and minimum', async () => {
    const { vmonie, calls } = provider([{ body: validated }]);
    const v = await vmonie.verifyCustomer({
      providerProductCode: 'power-ikedc|prepaid',
      identifier: '45031234567',
    });
    expect(v).toEqual({
      customerName: 'ADA OBI',
      details: { address: '12 Allen Avenue, Ikeja', accountType: 'prepaid' },
      minimumAmountKobo: 100_000n,
    });
    expect(sent(calls[0]!)).toEqual({
      type: 'ELECTRICITY',
      billerId: 'power-ikedc',
      customerIdentifier: '45031234567',
    });
  });

  it('tells the customer when the meter is the other type', async () => {
    const { vmonie } = provider([{ body: validated }]);
    const err = await vmonie
      .verifyCustomer({ providerProductCode: 'power-ikedc|postpaid', identifier: '45031234567' })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe('METER_TYPE_MISMATCH');
  });

  it('an invalid number is null; provider trouble throws', async () => {
    const { vmonie, calls } = provider([
      { status: 422, body: { code: 'BILL_VALIDATION_FAILED', message: 'Invalid' } },
      { status: 503, body: { code: 'PROVIDER_UNAVAILABLE' } },
    ]);
    const input = { providerProductCode: 'cable-dstv|dstv-padi', identifier: '7012345678' };
    expect(await vmonie.verifyCustomer(input)).toBeNull();
    expect((sent(calls[0]!) as { type: string }).type).toBe('CABLE_TV');
    await expect(vmonie.verifyCustomer(input)).rejects.toThrow();
  });

  it('builds the catalogue from billers and fixed-price products', async () => {
    const { vmonie, calls } = provider([
      {
        body: [
          { id: 'airtime-mtn', type: 'AIRTIME', name: 'MTN', isFixedAmount: false },
          { id: 'airtime-9mobile', type: 'AIRTIME', name: '9mobile', isFixedAmount: false },
        ],
      },
      { body: [{ id: 'power-ikedc', type: 'ELECTRICITY', name: 'Ikeja Electric' }] },
      { body: [{ id: 'data-mtn', type: 'DATA', name: 'MTN Data' }] },
      {
        body: [
          {
            code: 'mtn-1gb-30d',
            name: 'MTN 1GB',
            amountMinor: '50000',
            isAmountFixed: true,
            validity: '30 days',
          },
          { code: 'mtn-flex', name: 'Flexible', amountMinor: null, isAmountFixed: false },
        ],
      },
      { body: [{ id: 'cable-dstv', type: 'CABLE_TV', name: 'DStv' }] },
      {
        body: [
          { code: 'dstv-padi', name: 'DStv Padi', amountMinor: '440000', isAmountFixed: true },
        ],
      },
    ]);
    const items = await vmonie.catalogue();
    expect(items.map((i) => [i.productCode, i.providerProductCode, i.faceValueKobo])).toEqual([
      ['AIRTIME_MTN', 'airtime-mtn', null],
      ['AIRTIME_9MOBILE', 'airtime-9mobile', null],
      ['ELECTRICITY_IKEDC_PREPAID', 'power-ikedc|prepaid', null],
      ['ELECTRICITY_IKEDC_POSTPAID', 'power-ikedc|postpaid', null],
      ['DATA_MTN_VM_MTN_1GB_30D', 'data-mtn|mtn-1gb-30d', 50_000n],
      ['CABLE_DSTV_VM_DSTV_PADI', 'cable-dstv|dstv-padi', 440_000n],
    ]);
    expect(items[4]!.publicAttributes).toEqual({ validity: '30 days' });
    expect(calls[3]!.url).toBe(
      'https://vmonie.example/api/v1/business/v1/bills/billers/data-mtn/products?type=DATA',
    );
  });

  it('reads the wallet balance in kobo', async () => {
    const { vmonie } = provider([{ body: { balanceMinor: '12345600', currency: 'NGN' } }]);
    expect(await vmonie.balance()).toBe(12_345_600n);
  });
});

describe('VMonie webhooks', () => {
  const now = Date.parse('2026-12-03T15:00:00Z');
  const t = Math.floor(now / 1000);
  const payload = {
    id: 'evt_01',
    event: 'bill.successful',
    createdAt: '2026-12-03T15:00:00Z',
    data: bill({ type: 'ELECTRICITY', token: '1234-5678', customerName: 'ADA OBI' }),
  };
  const raw = Buffer.from(JSON.stringify(payload));
  const sign = (body: Buffer, at = t, secret = SECRET) =>
    `t=${at},v1=${createHmac('sha256', secret).update(`${at}.`).update(body).digest('hex')}`;

  it('accepts a correct, fresh signature only', () => {
    expect(verifyVmonieSignature(raw, sign(raw), SECRET, now)).toBe(true);
    expect(verifyVmonieSignature(Buffer.from(`${raw.toString()} `), sign(raw), SECRET, now)).toBe(
      false,
    );
    expect(verifyVmonieSignature(raw, sign(raw, t, 'whsec_other'), SECRET, now)).toBe(false);
    expect(verifyVmonieSignature(raw, sign(raw, t - 301), SECRET, now)).toBe(false);
    expect(verifyVmonieSignature(raw, sign(raw, t + 301), SECRET, now)).toBe(false);
    expect(verifyVmonieSignature(raw, undefined, SECRET, now)).toBe(false);
    expect(verifyVmonieSignature(raw, 't=abc,v1=00', SECRET, now)).toBe(false);
  });

  it('parses bill events without keeping the token or the customer', () => {
    const { vmonie } = provider([], SECRET);
    const event = vmonie.parseWebhook(
      raw,
      { 'vmonie-signature': sign(raw, Math.floor(Date.now() / 1000)) },
      payload,
    );
    expect(event).toMatchObject({
      eventId: 'evt_01',
      eventType: 'bill.successful',
      requestId: REQUEST_ID,
      reversal: false,
    });
    const stored = JSON.stringify(event!.redactedPayload);
    expect(stored).not.toContain('1234-5678');
    expect(stored).not.toContain('ADA OBI');
    expect(stored).not.toContain('08031234567');
  });

  it('refuses webhooks when no secret is configured', () => {
    const { vmonie } = provider([]);
    expect(
      vmonie.parseWebhook(
        raw,
        { 'vmonie-signature': sign(raw, Math.floor(Date.now() / 1000)) },
        payload,
      ),
    ).toBeNull();
  });
});
