import { Global, Module } from '@nestjs/common';
import { ActivityFeedService } from './activity-feed.service.js';
import { LedgerController } from './ledger.controller.js';
import { LedgerService } from './ledger.service.js';
import { ReconciliationService } from './reconciliation.service.js';

@Global()
@Module({
  controllers: [LedgerController],
  providers: [LedgerService, ActivityFeedService, ReconciliationService],
  exports: [LedgerService, ActivityFeedService, ReconciliationService],
})
export class LedgerModule {}
