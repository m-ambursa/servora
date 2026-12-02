import { Global, Module } from '@nestjs/common';
import { WalletsModule } from '../wallets/wallets.module.js';
import { RefundService } from './refund.service.js';
import { AdminRefundsController } from './refunds.controller.js';

@Global()
@Module({
  imports: [WalletsModule],
  controllers: [AdminRefundsController],
  providers: [RefundService],
  exports: [RefundService],
})
export class RefundsModule {}
