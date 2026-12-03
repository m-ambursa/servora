import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { EMAIL_SENDER, type EmailSender } from './email.port.js';
import { MockEmailSender } from './mock-email.sender.js';
import { SmtpEmailSender } from './smtp-email.sender.js';

@Global()
@Module({
  providers: [
    {
      provide: EMAIL_SENDER,
      inject: [AppConfig],
      useFactory: (config: AppConfig): EmailSender => {
        if (config.get('EMAIL_PROVIDER') === 'smtp') {
          return new SmtpEmailSender(config.get('SMTP_URL') ?? '', config.get('EMAIL_FROM'));
        }
        if (config.isProductionLike)
          throw new Error('Mock email adapter is not allowed outside development/test');
        return new MockEmailSender();
      },
    },
  ],
  exports: [EMAIL_SENDER],
})
export class EmailModule {}
