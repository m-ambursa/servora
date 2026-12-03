import { ReceiptService } from './receipt.service.js';
import { Global, Module } from '@nestjs/common';
import { WalletsModule } from '../wallets/wallets.module.js';
import { FulfilmentRegistry } from './fulfilment.registry.js';
import { FulfilmentService } from './fulfilment.service.js';
import { OrderStateMachine } from './order-state.js';
import { AdminOrdersController, OrdersController } from './orders.controller.js';
import { OrdersService } from './orders.service.js';

@Global()
@Module({
  imports: [WalletsModule],
  controllers: [OrdersController, AdminOrdersController],
  providers: [
    FulfilmentRegistry,
    OrderStateMachine,
    OrdersService,
    FulfilmentService,
    ReceiptService,
  ],
  exports: [FulfilmentRegistry, OrderStateMachine, OrdersService, FulfilmentService],
})
export class OrdersModule {}
