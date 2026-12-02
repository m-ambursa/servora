import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { MockSmsSender } from './mock-sms.sender.js';
import { SMS_SENDER, type SmsSender } from './sms.port.js';
import { TermiiSmsSender } from './termii-sms.sender.js';

@Global()
@Module({
  providers: [
    {
      provide: SMS_SENDER,
      inject: [AppConfig],
      useFactory: (config: AppConfig): SmsSender => {
        if (config.get('SMS_PROVIDER') === 'termii') {
          return new TermiiSmsSender({
            apiKey: config.get('TERMII_API_KEY') ?? '',
            senderId: config.get('TERMII_SENDER_ID') ?? '',
            baseUrl: config.get('TERMII_BASE_URL'),
            channel: config.get('TERMII_CHANNEL'),
          });
        }
        if (config.isProductionLike) {
          // Defence in depth: env validation already rejects this.
          throw new Error('Mock SMS adapter is not allowed outside development/test');
        }
        return new MockSmsSender();
      },
    },
  ],
  exports: [SMS_SENDER],
})
export class SmsModule {}
