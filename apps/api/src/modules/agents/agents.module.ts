import { Module } from '@nestjs/common';
import { WalletsModule } from '../wallets/wallets.module.js';
import { AdminAgentsController, AgentsController } from './agents.controller.js';
import { AgentsService } from './agents.service.js';

/** Agent applications, review, tiers, referrals and the agent portal reports (ADR-0017). */
@Module({
  imports: [WalletsModule],
  controllers: [AgentsController, AdminAgentsController],
  providers: [AgentsService],
  exports: [AgentsService],
})
export class AgentsModule {}
