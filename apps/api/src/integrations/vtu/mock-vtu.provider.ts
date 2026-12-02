import { randomInt } from 'node:crypto';
import type {
  CatalogueItem,
  CustomerVerification,
  VtuProviderAdapter,
  VtuPurchaseRequest,
  VtuResult,
} from './vtu-provider.port.js';

/**
 * DEVELOPMENT/TEST ONLY (ADR-0006): fabricates provider outcomes so the platform can be exercised
 * without a sandbox. Env validation refuses `VTU_MOCK_ENABLED=true` in staging and production.
 *
 * Behaviour is chosen by the last four digits of the beneficiary (phone / meter / smartcard):
 *   0001 → FAILED · 0002 → timeout, then requery SUCCESS · 0003 → PENDING, then SUCCESS
 *   0000 → customer verification fails · anything else → SUCCESS
 */
/** Keeps the mock asynchronous like a real network call. */
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

export class MockVtuProvider implements VtuProviderAdapter {
  readonly code = 'MOCK_VTU';
  private floatKobo = 50_000_000n;
  private readonly seen = new Map<string, VtuResult>();

  private beneficiary(req: VtuPurchaseRequest): string {
    const a = req.attributes;
    return a.meterNumber ?? a.smartcardNumber ?? a.phone ?? '';
  }

  private success(req: VtuPurchaseRequest): VtuResult {
    const prepaid =
      req.serviceCode === 'ELECTRICITY' && req.providerProductCode.endsWith('|prepaid');
    this.floatKobo -= req.faceValueKobo;
    return {
      outcome: 'SUCCESS',
      providerReference: `MOCK-${req.requestId}`,
      costKobo: (req.faceValueKobo * 97n) / 100n,
      ...(prepaid
        ? {
            token: `MOCK-${Array.from({ length: 5 }, () => randomInt(1000, 9999)).join('-')}`,
            units: '42.0 kWh',
          }
        : {}),
      redactedResponse: { mock: true },
    };
  }

  async purchase(req: VtuPurchaseRequest): Promise<VtuResult> {
    await tick();
    const tail = this.beneficiary(req).slice(-4);
    if (tail === '0001')
      return {
        outcome: 'FAILED',
        failureKind: 'OTHER',
        message: 'Mock failure',
        redactedResponse: { mock: true },
      };
    if (tail === '0002') {
      this.seen.set(req.requestId, this.success(req));
      throw new Error('Mock timeout');
    }
    if (tail === '0003') {
      this.seen.set(req.requestId, this.success(req));
      return { outcome: 'PENDING', redactedResponse: { mock: true } };
    }
    const result = this.success(req);
    this.seen.set(req.requestId, result);
    return result;
  }

  async requery(req: VtuPurchaseRequest): Promise<VtuResult> {
    await tick();
    return this.seen.get(req.requestId) ?? { outcome: 'NOT_FOUND' };
  }

  async verifyCustomer(input: {
    providerProductCode: string;
    identifier: string;
  }): Promise<CustomerVerification | null> {
    await tick();
    if (input.identifier.endsWith('0000')) return null;
    const cable = /^(dstv|gotv|startimes)\|/.test(input.providerProductCode);
    return cable
      ? {
          customerName: 'MOCK CUSTOMER',
          details: { currentBouquet: 'Mock Compact', dueDate: '2027-01-15' },
          renewalAmountKobo: 1_050_000n,
        }
      : {
          customerName: 'MOCK CUSTOMER',
          details: { address: '1 Mock Street, Lagos' },
          minimumAmountKobo: 100_000n,
        };
  }

  async catalogue(): Promise<CatalogueItem[]> {
    await tick();
    const items: CatalogueItem[] = [];
    for (const network of ['MTN', 'AIRTEL', 'GLO', '9MOBILE']) {
      const id = network.toLowerCase();
      items.push({
        serviceCode: 'AIRTIME',
        productCode: `AIRTIME_${network}`,
        name: `${network} Airtime`,
        networkOrBiller: network,
        providerProductCode: id,
        faceValueKobo: null,
        minAmountKobo: 5_000n,
        maxAmountKobo: 5_000_000n,
        publicAttributes: {},
      });
      for (const [code, name, kobo] of [
        ['1gb', '1GB - 30 days', 100_000n],
        ['5gb', '5GB - 30 days', 350_000n],
      ] as const) {
        items.push({
          serviceCode: 'DATA',
          productCode: `DATA_${network}_MOCK_${code.toUpperCase()}`,
          name: `${network} ${name} (mock)`,
          networkOrBiller: network,
          providerProductCode: `${id}-data|${code}`,
          faceValueKobo: kobo,
          publicAttributes: {},
        });
      }
    }
    for (const meterType of ['prepaid', 'postpaid']) {
      items.push({
        serviceCode: 'ELECTRICITY',
        productCode: `ELECTRICITY_IKEDC_${meterType.toUpperCase()}`,
        name: `Ikeja Electric ${meterType} (mock)`,
        networkOrBiller: 'IKEDC',
        providerProductCode: `ikeja-electric|${meterType}`,
        faceValueKobo: null,
        minAmountKobo: 100_000n,
        maxAmountKobo: 50_000_000n,
        publicAttributes: { meterType },
      });
    }
    items.push({
      serviceCode: 'CABLE_TV',
      productCode: 'CABLE_DSTV_RENEW',
      name: 'DStv — renew current bouquet (mock)',
      networkOrBiller: 'DSTV',
      providerProductCode: 'dstv|renew',
      faceValueKobo: null,
      minAmountKobo: 10_000n,
      maxAmountKobo: 10_000_000n,
      publicAttributes: { subscriptionType: 'renew' },
    });
    items.push({
      serviceCode: 'CABLE_TV',
      productCode: 'CABLE_DSTV_MOCK_PADI',
      name: 'DStv Padi (mock)',
      networkOrBiller: 'DSTV',
      providerProductCode: 'dstv|dstv-padi',
      faceValueKobo: 360_000n,
      publicAttributes: { subscriptionType: 'change' },
    });
    return items;
  }

  async balance(): Promise<bigint> {
    await tick();
    return this.floatKobo;
  }
}
