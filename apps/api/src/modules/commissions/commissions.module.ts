import { Global, Module } from '@nestjs/common';
import { AgentsModule } from '../agents/agents.module.js';
import { WalletsModule } from '../wallets/wallets.module.js';
import {
  AdminCommissionsController,
  AgentCommissionsController,
} from './commissions.controller.js';
import { CommissionService } from './commission.service.js';

/** Commission accrual, hold, credit and reversal; rules with maker-checker (ADR-0017). */
@Global()
@Module({
  imports: [WalletsModule, AgentsModule],
  controllers: [AgentCommissionsController, AdminCommissionsController],
  providers: [CommissionService],
  exports: [CommissionService],
})
export class CommissionsModule {}
