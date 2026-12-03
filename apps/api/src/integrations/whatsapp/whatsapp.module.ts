import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { MetaWhatsAppSender } from './meta-whatsapp.sender.js';
import { MockWhatsAppSender } from './mock-whatsapp.sender.js';
import { WHATSAPP_SENDER, type WhatsAppSender } from './whatsapp.port.js';

@Global()
@Module({
  providers: [
    {
      provide: WHATSAPP_SENDER,
      inject: [AppConfig],
      useFactory: (config: AppConfig): WhatsAppSender => {
        if (config.get('WHATSAPP_PROVIDER') === 'meta') {
          return new MetaWhatsAppSender({
            graphUrl: config.get('WHATSAPP_GRAPH_URL'),
            phoneNumberId: config.get('WHATSAPP_PHONE_NUMBER_ID') ?? '',
            accessToken: config.get('WHATSAPP_ACCESS_TOKEN') ?? '',
          });
        }
        if (config.isProductionLike)
          throw new Error('Mock WhatsApp adapter is not allowed outside development/test');
        return new MockWhatsAppSender();
      },
    },
  ],
  exports: [WHATSAPP_SENDER],
})
export class WhatsAppIntegrationModule {}
