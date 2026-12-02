import { describe, expect, it } from 'vitest';
import { MockVtuProvider } from './mock-vtu.provider.js';
import type { VtuPurchaseRequest } from './vtu-provider.port.js';

const req = (phone: string, id = 'R1'): VtuPurchaseRequest => ({
  requestId: id,
  providerProductCode: 'mtn',
  serviceCode: 'AIRTIME',
  faceValueKobo: 10_000n,
  attributes: { phone },
});

describe('MockVtuProvider (development only)', () => {
  it('succeeds by default and requery returns the same result', async () => {
    const m = new MockVtuProvider();
    const r = await m.purchase(req('+2348031234565'));
    expect(r.outcome).toBe('SUCCESS');
    expect(await m.requery(req('', 'R1'))).toEqual(r);
  });

  it('is driven by the beneficiary suffix', async () => {
    const m = new MockVtuProvider();
    expect((await m.purchase(req('+2348030000001', 'F'))).outcome).toBe('FAILED');
    await expect(m.purchase(req('+2348030000002', 'T'))).rejects.toThrow(/timeout/);
    expect((await m.requery(req('', 'T'))).outcome).toBe('SUCCESS');
    expect((await m.purchase(req('+2348030000003', 'P'))).outcome).toBe('PENDING');
    expect((await m.requery(req('', 'unknown'))).outcome).toBe('NOT_FOUND');
  });

  it('issues a token for prepaid electricity and verifies customers', async () => {
    const m = new MockVtuProvider();
    const r = await m.purchase({
      requestId: 'E1',
      providerProductCode: 'ikeja-electric|prepaid',
      serviceCode: 'ELECTRICITY',
      faceValueKobo: 200_000n,
      attributes: { meterNumber: '45700000123' },
    });
    expect(r.token).toMatch(/^MOCK-/);
    expect(
      await m.verifyCustomer({
        providerProductCode: 'ikeja-electric|prepaid',
        identifier: '12340000',
      }),
    ).toBeNull();
    expect(
      await m.verifyCustomer({ providerProductCode: 'dstv|renew', identifier: '1234567890' }),
    ).toMatchObject({
      renewalAmountKobo: 1_050_000n,
    });
    expect((await m.catalogue()).length).toBeGreaterThan(10);
    expect(await m.balance()).toBe(50_000_000n - 200_000n);
  });
});
