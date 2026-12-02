import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractToken, splitProductCode, VtpassProvider } from './vtpass.provider.js';
import { lagosRequestIdPrefix, type VtuPurchaseRequest } from './vtu-provider.port.js';

const FIXTURES = join(import.meta.dirname, '../../../test/fixtures/vtpass');
const REQUEST_ID = '202612022115S7K2M9Q4X1A1';

function fixture(name: string, requestId = REQUEST_ID): Record<string, unknown> {
  return JSON.parse(
    readFileSync(join(FIXTURES, `${name}.json`), 'utf8').replaceAll('__REQUEST_ID__', requestId),
  ) as Record<string, unknown>;
}

function provider(responses: Array<{ status?: number; body: unknown }>) {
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
    vtpass: new VtpassProvider(
      { apiKey: 'api', secretKey: 'sk', publicKey: 'pk', baseUrl: 'https://sandbox.vtpass.com' },
      fetchImpl,
    ),
    calls,
  };
}

const airtime: VtuPurchaseRequest = {
  requestId: REQUEST_ID,
  providerProductCode: 'mtn',
  serviceCode: 'AIRTIME',
  faceValueKobo: 10_000n,
  attributes: { phone: '+2348011111111' },
};
const prepaid: VtuPurchaseRequest = {
  requestId: REQUEST_ID,
  providerProductCode: 'ikeja-electric|prepaid',
  serviceCode: 'ELECTRICITY',
  faceValueKobo: 200_000n,
  attributes: { meterNumber: '1111111111111', phone: '+2348011111111' },
};

describe('VtpassProvider contract (fixtures from VTpass public docs)', () => {
  it('builds request ids starting with the Lagos minute stamp', () => {
    // 23:59 UTC on 31 Dec is 00:59 on 1 Jan in Lagos.
    expect(lagosRequestIdPrefix(new Date('2026-12-31T23:59:30Z'))).toBe('202701010059');
  });

  it('sends airtime with naira amounts, national phone and POST auth headers', async () => {
    const { vtpass, calls } = provider([{ body: fixture('pay-delivered-airtime') }]);
    const r = await vtpass.purchase(airtime);
    expect(r.outcome).toBe('SUCCESS');
    expect(r.costKobo).toBe(9_700n);
    expect(r.providerReference).toBe('17415980564672211596777904');
    expect(calls[0]!.url).toBe('https://sandbox.vtpass.com/api/pay');
    const body = JSON.parse(calls[0]!.init.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      request_id: REQUEST_ID,
      serviceID: 'mtn',
      phone: '08011111111',
      amount: 100,
    });
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers['api-key']).toBe('api');
    expect(headers['secret-key']).toBe('sk');
    expect(headers['public-key']).toBeUndefined();
  });

  it('returns the electricity token and units; delivered without token stays PENDING', async () => {
    const ok = await provider([
      { body: fixture('pay-delivered-electricity-prepaid') },
    ]).vtpass.purchase(prepaid);
    expect(ok).toMatchObject({ outcome: 'SUCCESS', units: '79.9 kWh', costKobo: 198_000n });
    expect(ok.token).toMatch(/\d{4}/);
    const noToken = await provider([
      { body: fixture('pay-delivered-electricity-no-token') },
    ]).vtpass.purchase(prepaid);
    expect(noToken.outcome).toBe('PENDING');
    expect(noToken.token).toBeUndefined();
  });

  it('maps pending (099) and initiated to PENDING', async () => {
    expect(
      (await provider([{ body: fixture('pay-pending') }]).vtpass.purchase(airtime)).outcome,
    ).toBe('PENDING');
    expect(
      (await provider([{ body: fixture('pay-initiated') }]).vtpass.purchase(airtime)).outcome,
    ).toBe('PENDING');
  });

  it('flags low wallet balance (018) as a definitive failure with its kind', async () => {
    const r = await provider([{ body: fixture('pay-low-balance') }]).vtpass.purchase(airtime);
    expect(r).toMatchObject({ outcome: 'FAILED', failureKind: 'PROVIDER_LOW_BALANCE' });
  });

  it('throws (outcome unknown) on ambiguous codes, 5xx, junk bodies and other request ids', async () => {
    await expect(
      provider([{ body: fixture('pay-request-id-exists') }]).vtpass.purchase(airtime),
    ).rejects.toThrow(/014/);
    await expect(
      provider([{ body: fixture('pay-system-error') }]).vtpass.purchase(airtime),
    ).rejects.toThrow(/083/);
    await expect(
      provider([{ status: 502, body: '<html>bad gateway</html>' }]).vtpass.purchase(airtime),
    ).rejects.toThrow();
    await expect(provider([{ status: 503, body: {} }]).vtpass.purchase(airtime)).rejects.toThrow();
    await expect(
      provider([{ body: fixture('requery-failed', 'SOMEONE-ELSE') }]).vtpass.requery(airtime),
    ).rejects.toThrow(/different request id/);
    await expect(provider([{ body: { code: '999' } }]).vtpass.purchase(airtime)).rejects.toThrow(
      /999/,
    );
  });

  it('maps requery outcomes: not found, failed, reversed', async () => {
    expect(
      (await provider([{ body: fixture('requery-not-found') }]).vtpass.requery(airtime)).outcome,
    ).toBe('NOT_FOUND');
    expect(
      (await provider([{ body: fixture('requery-failed') }]).vtpass.requery(airtime)).outcome,
    ).toBe('FAILED');
    expect(
      (await provider([{ body: fixture('requery-reversed') }]).vtpass.requery(airtime)).outcome,
    ).toBe('FAILED');
  });

  it('015 on purchase is not "not found" — it is a definitive unknown → throws', async () => {
    await expect(
      provider([{ body: fixture('requery-not-found') }]).vtpass.purchase(airtime),
    ).rejects.toThrow();
  });

  it('verifies meters and smartcards; invalid numbers return null', async () => {
    const { vtpass, calls } = provider([
      { body: fixture('merchant-verify-prepaid') },
      { body: fixture('merchant-verify-dstv') },
      { body: fixture('merchant-verify-invalid') },
    ]);
    const meter = await vtpass.verifyCustomer({
      providerProductCode: 'ikeja-electric|prepaid',
      identifier: '1111111111111',
    });
    expect(meter).toMatchObject({ customerName: 'TESTMETER1', minimumAmountKobo: 90_000n });
    expect(JSON.parse(calls[0]!.init.body as string)).toMatchObject({
      serviceID: 'ikeja-electric',
      type: 'prepaid',
    });
    const card = await vtpass.verifyCustomer({
      providerProductCode: 'dstv|renew',
      identifier: '1212121212',
    });
    expect(card).toMatchObject({
      renewalAmountKobo: 1_050_000n,
      details: { currentBouquet: expect.stringContaining('Compact') as string },
    });
    expect(
      await vtpass.verifyCustomer({
        providerProductCode: 'ikeja-electric|prepaid',
        identifier: '000',
      }),
    ).toBeNull();
  });

  it('reads data plans (including the "varations" spelling) and skips non-naira amounts', async () => {
    const { vtpass, calls } = provider([{ body: fixture('service-variations-mtn-data') }]);
    const plans = await (
      vtpass as unknown as {
        variations(id: string): Promise<Array<{ code: string; amountKobo: bigint }>>;
      }
    ).variations('mtn-data');
    expect(plans).toEqual([
      expect.objectContaining({ code: 'mtn-10mb-100', amountKobo: 10_000n }),
      expect.objectContaining({ code: 'mtn-50mb-200', amountKobo: 20_000n }),
    ]);
    expect(calls[0]!.url).toContain('/api/service-variations?serviceID=mtn-data');
    expect((calls[0]!.init.headers as Record<string, string>)['public-key']).toBe('pk');
  });

  it('reads the wallet balance in kobo', async () => {
    expect(await provider([{ body: fixture('balance') }]).vtpass.balance()).toBe(25_000_050n);
  });

  it('parses product codes and token formats', () => {
    expect(splitProductCode('dstv|dstv-padi')).toEqual({
      serviceID: 'dstv',
      variation: 'dstv-padi',
    });
    expect(splitProductCode('mtn')).toEqual({ serviceID: 'mtn', variation: undefined });
    expect(extractToken({ purchased_code: 'Token : 1234-5678' })).toBe('1234-5678');
    expect(extractToken({ purchased_code: '' })).toBeUndefined();
  });

  it('refuses non-whole-naira amounts rather than rounding', async () => {
    await expect(
      provider([]).vtpass.purchase({ ...airtime, faceValueKobo: 10_050n }),
    ).rejects.toThrow(/whole naira/);
  });
});
