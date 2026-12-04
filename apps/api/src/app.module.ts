import { type DynamicModule, Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import type { Redis } from 'ioredis';
import { ConfigModule } from './common/config/config.module.js';
import type { Env } from './common/config/env.schema.js';
import { CryptoModule } from './common/crypto/crypto.module.js';
import { JobsModule } from './common/jobs/jobs.module.js';
import { LoggerModule } from './common/logging/logger.module.js';
import { PrismaModule } from './common/prisma/prisma.module.js';
import { REDIS, RedisModule } from './common/redis/redis.module.js';
import { SettingsModule } from './common/settings/settings.module.js';
import { RedisThrottlerStorage } from './common/throttling/redis-throttler.storage.js';
import { SmsModule } from './integrations/sms/sms.module.js';
import { ApprovalsModule } from './modules/approvals/approvals.module.js';
import { CatalogueModule } from './modules/catalogue/catalogue.module.js';
import { OrdersModule } from './modules/orders/orders.module.js';
import { PaymentsModule } from './modules/payments/payments.module.js';
import { RefundsModule } from './modules/refunds/refunds.module.js';
import { PaymentGatewaysModule } from './integrations/payments/payment-gateways.module.js';
import { VtuModule } from './integrations/vtu/vtu.module.js';
import { EmailModule } from './integrations/email/email.module.js';
import { StorageModule } from './integrations/storage/storage.module.js';
import { WhatsAppIntegrationModule } from './integrations/whatsapp/whatsapp.module.js';
import { NotificationsModule } from './modules/notifications/notifications.module.js';
import { SupportModule } from './modules/support/support.module.js';
import { ServiceRequestsModule } from './modules/service-requests/service-requests.module.js';
import { WhatsAppModule } from './modules/whatsapp/whatsapp.module.js';
import { VtuServicesModule } from './modules/vtu/vtu.module.js';
import { LedgerModule } from './modules/ledger/ledger.module.js';
import { RetentionModule } from './modules/retention/retention.module.js';
import { WalletsModule } from './modules/wallets/wallets.module.js';
import { AdminModule } from './modules/admin/admin.module.js';
import { AgentsModule } from './modules/agents/agents.module.js';
import { CommissionsModule } from './modules/commissions/commissions.module.js';
import { OrganizationsModule } from './modules/organizations/organizations.module.js';
import { ReportsModule } from './modules/reports/reports.module.js';
import { AuditModule } from './modules/audit/audit.module.js';
import { AuthModule } from './modules/auth/auth.module.js';
import { HealthModule } from './modules/health/health.module.js';
import { RbacModule } from './modules/rbac/rbac.module.js';
import { UsersModule } from './modules/users/users.module.js';

@Module({})
export class AppModule {
  /** Built dynamically so configuration is read (and validated) at startup, not at import time. */
  static register(envOverrides: Partial<Record<keyof Env, string>> = {}): DynamicModule {
    return {
      module: AppModule,
      imports: [
        ConfigModule.forRoot(envOverrides),
        LoggerModule,
        PrismaModule,
        RedisModule,
        CryptoModule,
        SettingsModule,
        JobsModule,
        ThrottlerModule.forRootAsync({
          inject: [REDIS],
          useFactory: (redis: Redis) => ({
            throttlers: [{ name: 'default', ttl: 60_000, limit: 120 }],
            storage: new RedisThrottlerStorage(redis),
          }),
        }),
        AuditModule,
        SmsModule,
        EmailModule,
        StorageModule,
        WhatsAppIntegrationModule,
        NotificationsModule,
        AuthModule,
        RbacModule,
        HealthModule,
        UsersModule,
        AdminModule,
        ApprovalsModule,
        LedgerModule,
        WalletsModule,
        CatalogueModule,
        PaymentGatewaysModule,
        OrdersModule,
        RefundsModule,
        PaymentsModule,
        VtuModule,
        VtuServicesModule,
        SupportModule,
        ServiceRequestsModule,
        WhatsAppModule,
        AgentsModule,
        CommissionsModule,
        OrganizationsModule,
        ReportsModule,
        RetentionModule,
      ],
    };
  }
}
