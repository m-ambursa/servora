import { Module } from '@nestjs/common';
import { CatalogueSyncService } from './catalogue-sync.service.js';
import { CustomerVerificationService } from './customer-verification.service.js';
import { ProviderFloatService } from './provider-float.service.js';
import { VtuWebhookController } from './vtu-webhook.controller.js';
import { VtuWebhookService } from './vtu-webhook.service.js';
import { VtuBootstrapService } from './vtu-bootstrap.service.js';
import { AdminVtuController, VtuController } from './vtu.controller.js';

/** Bills & VTU: service specs, customer verification, catalogue sync and provider float. */
@Module({
  controllers: [VtuController, AdminVtuController, VtuWebhookController],
  providers: [
    CustomerVerificationService,
    VtuBootstrapService,
    CatalogueSyncService,
    ProviderFloatService,
    VtuWebhookService,
  ],
  exports: [CustomerVerificationService, CatalogueSyncService, ProviderFloatService],
})
export class VtuServicesModule {}
