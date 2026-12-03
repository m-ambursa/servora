import { Inject, Injectable, Logger, type OnModuleInit } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import {
  VTU_PROVIDERS,
  type VtuProviderAdapter,
} from '../../integrations/vtu/vtu-provider.port.js';
import { FulfilmentRegistry } from '../orders/fulfilment.registry.js';
import { CustomerVerificationService } from './customer-verification.service.js';
import { buildServiceSpecs } from './service-specs.js';

const PROVIDER_ROWS: Record<string, { name: string; status: 'ACTIVE' | 'DISABLED' }> = {
  // Real providers start DISABLED: staff enable them (step-up, audited) after checking float.
  VTPASS: { name: 'VTpass', status: 'DISABLED' },
  VMONIE: { name: 'VMonie', status: 'DISABLED' },
  // Development/test only (env validation refuses it elsewhere).
  MOCK_VTU: { name: 'Mock VTU (development only)', status: 'ACTIVE' },
};

/** Registers the configured adapters and the per-service validation specs. */
@Injectable()
export class VtuBootstrapService implements OnModuleInit {
  private readonly logger = new Logger(VtuBootstrapService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly registry: FulfilmentRegistry,
    private readonly verification: CustomerVerificationService,
    @Inject(VTU_PROVIDERS) private readonly adapters: VtuProviderAdapter[],
  ) {}

  async onModuleInit(): Promise<void> {
    for (const spec of buildServiceSpecs(this.verification)) this.registry.registerService(spec);
    for (const adapter of this.adapters) {
      const row = PROVIDER_ROWS[adapter.code] ?? {
        name: adapter.code,
        status: 'DISABLED' as const,
      };
      await this.prisma.serviceProvider.upsert({
        where: { code: adapter.code },
        create: {
          code: adapter.code,
          name: row.name,
          status: row.status,
          capabilities: { airtime: true, data: true, electricity: true, cableTv: true },
        },
        update: {},
      });
      this.registry.registerProvider(adapter);
      this.logger.log(`VTU provider registered: ${adapter.code}`);
    }
  }
}
