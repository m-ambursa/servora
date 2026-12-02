import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AdminWalletController, WalletController } from './wallets.controller.js';
import { WalletService } from './wallet.service.js';

@Module({
  imports: [AuthModule],
  controllers: [WalletController, AdminWalletController],
  providers: [WalletService],
  exports: [WalletService],
})
export class WalletsModule {}
