import { Global, Module } from '@nestjs/common';
import { WalletsModule } from '../wallets/wallets.module.js';
import { GatewayRegistry } from './gateway.registry.js';
import {
  AdminPaymentsController,
  PaymentsController,
  WebhooksController,
} from './payments.controller.js';
import { PaymentsService } from './payments.service.js';
import { ReservedAccountsController } from './reserved-accounts.controller.js';
import { ReservedAccountsService } from './reserved-accounts.service.js';

@Global()
@Module({
  imports: [WalletsModule],
  controllers: [
    PaymentsController,
    WebhooksController,
    AdminPaymentsController,
    ReservedAccountsController,
  ],
  providers: [GatewayRegistry, PaymentsService, ReservedAccountsService],
  exports: [GatewayRegistry, PaymentsService, ReservedAccountsService],
})
export class PaymentsModule {}
