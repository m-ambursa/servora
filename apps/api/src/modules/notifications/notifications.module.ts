import { Global, Module } from '@nestjs/common';
import { NotificationRenderer } from './notification-templates.js';
import { NotificationService } from './notification.service.js';
import { NotificationsController } from './notifications.controller.js';

@Global()
@Module({
  controllers: [NotificationsController],
  providers: [NotificationRenderer, NotificationService],
  exports: [NotificationService, NotificationRenderer],
})
export class NotificationsModule {}
