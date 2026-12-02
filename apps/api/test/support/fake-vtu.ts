import { maskPhone, normalizeNigerianPhone } from '@servora/shared';
import { AppError } from '../../src/common/errors/app-error.js';
import type {
  ServiceFulfilmentSpec,
  VtuProviderAdapter,
  VtuPurchaseRequest,
  VtuResult,
} from '../../src/integrations/vtu/vtu-provider.port.js';

type Step = VtuResult | 'throw';

/** Scripted VTU provider for tests (Phase 3 brings real adapters). Defaults to SUCCESS. */
export class FakeVtuProvider implements VtuProviderAdapter {
  readonly purchases: VtuPurchaseRequest[] = [];
  readonly requeries: VtuPurchaseRequest[] = [];
  purchaseScript: Step[] = [];
  requeryScript: Step[] = [];

  constructor(readonly code: string) {}

  private next(script: Step[], req: VtuPurchaseRequest): VtuResult {
    const step = script.shift() ?? {
      outcome: 'SUCCESS',
      providerReference: `${this.code}-${req.requestId}`,
    };
    if (step === 'throw') throw new Error('ETIMEDOUT');
    return step;
  }

  async purchase(req: VtuPurchaseRequest): Promise<VtuResult> {
    this.purchases.push(req);
    return this.next(this.purchaseScript, req);
  }

  async requery(req: VtuPurchaseRequest): Promise<VtuResult> {
    this.requeries.push(req);
    return this.next(this.requeryScript, req);
  }
}

export const airtimeSpec: ServiceFulfilmentSpec = {
  serviceCode: 'AIRTIME',
  async validate(attributes) {
    await Promise.resolve();
    const phone =
      typeof attributes.phone === 'string' ? normalizeNigerianPhone(attributes.phone) : null;
    if (!phone)
      throw AppError.validation([
        { path: 'attributes.phone', message: 'Enter a valid Nigerian phone number' },
      ]);
    return { attributes: { phone }, beneficiary: { phone: maskPhone(phone) } };
  },
};
