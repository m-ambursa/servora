import { Global, Module } from '@nestjs/common';
import { ApprovalService } from './approval.service.js';
import { ApprovalsController } from './approvals.controller.js';

@Global()
@Module({
  controllers: [ApprovalsController],
  providers: [ApprovalService],
  exports: [ApprovalService],
})
export class ApprovalsModule {}
