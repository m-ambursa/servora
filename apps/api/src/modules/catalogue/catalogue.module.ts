import { Global, Module } from '@nestjs/common';
import { AdminCatalogueController } from './admin-catalogue.controller.js';
import { CatalogueAdminService } from './catalogue-admin.service.js';
import { CatalogueController } from './catalogue.controller.js';
import { PricingService } from './pricing.service.js';

@Global()
@Module({
  controllers: [CatalogueController, AdminCatalogueController],
  providers: [PricingService, CatalogueAdminService],
  exports: [PricingService],
})
export class CatalogueModule {}
