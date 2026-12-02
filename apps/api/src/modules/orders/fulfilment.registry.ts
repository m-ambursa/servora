import { Injectable } from '@nestjs/common';
import type {
  ServiceFulfilmentSpec,
  VtuProviderAdapter,
} from '../../integrations/vtu/vtu-provider.port.js';

/**
 * Which services can be sold and which providers can fulfil them. Empty until provider adapters
 * register (Phase 3); a service without a spec, or a product without a route to a registered
 * provider, cannot be ordered (SERVICE_UNAVAILABLE) — nothing is ever faked.
 */
@Injectable()
export class FulfilmentRegistry {
  private readonly specs = new Map<string, ServiceFulfilmentSpec>();
  private readonly providers = new Map<string, VtuProviderAdapter>();

  registerService(spec: ServiceFulfilmentSpec): void {
    this.specs.set(spec.serviceCode, spec);
  }

  registerProvider(adapter: VtuProviderAdapter): void {
    this.providers.set(adapter.code, adapter);
  }

  spec(serviceCode: string): ServiceFulfilmentSpec | undefined {
    return this.specs.get(serviceCode);
  }

  provider(code: string): VtuProviderAdapter | undefined {
    return this.providers.get(code);
  }
}
