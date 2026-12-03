import { Module } from '@nestjs/common';
import { WalletsModule } from '../wallets/wallets.module.js';
import {
  AdminOrganizationsController,
  OrganizationsController,
} from './organizations.controller.js';
import { OrganizationsService } from './organizations.service.js';

/** Corporate accounts: members and roles, shared wallet, limits, statements (ADR-0017). */
@Module({
  imports: [WalletsModule],
  controllers: [OrganizationsController, AdminOrganizationsController],
  providers: [OrganizationsService],
})
export class OrganizationsModule {}
