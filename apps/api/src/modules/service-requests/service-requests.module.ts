import { Module } from '@nestjs/common';
import { DocumentsService } from './documents.service.js';
import { PartnersService } from './partners.service.js';
import { ServiceRequestStateMachine } from './service-request-state.js';
import {
  AdminPartnersController,
  AdminServiceRequestsController,
  PartnerPortalController,
  ServiceRequestsController,
} from './service-requests.controller.js';
import { ServiceRequestsService } from './service-requests.service.js';

@Module({
  controllers: [
    ServiceRequestsController,
    AdminServiceRequestsController,
    AdminPartnersController,
    PartnerPortalController,
  ],
  providers: [
    ServiceRequestStateMachine,
    ServiceRequestsService,
    DocumentsService,
    PartnersService,
  ],
  exports: [ServiceRequestsService],
})
export class ServiceRequestsModule {}
