import { Global, Module } from '@nestjs/common';
import { WalletsModule } from '../wallets/wallets.module.js';
import { GatewayRegistry } from './gateway.registry.js';
import {
  AdminPaymentsController,
  PaymentsController,
  WebhooksController,
} from './payments.controller.js';
import { PaymentsService } from './payments.service.js';

@Global()
@Module({
  imports: [WalletsModule],
  controllers: [PaymentsController, WebhooksController, AdminPaymentsController],
  providers: [GatewayRegistry, PaymentsService],
  exports: [GatewayRegistry, PaymentsService],
})
export class PaymentsModule {}
