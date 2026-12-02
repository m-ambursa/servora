import { Global, Module } from '@nestjs/common';
import { AppConfig } from '../../common/config/app-config.js';
import { MonnifyGateway } from './monnify.gateway.js';
import { PAYMENT_GATEWAYS, type PaymentGateway } from './payment-gateway.port.js';
import { PaystackGateway } from './paystack.gateway.js';

/** Real gateway adapters only; an adapter without credentials reports itself unconfigured. */
@Global()
@Module({
  providers: [
    {
      provide: PAYMENT_GATEWAYS,
      inject: [AppConfig],
      useFactory: (config: AppConfig): PaymentGateway[] => [
        new PaystackGateway({
          secretKey: config.get('PAYSTACK_SECRET_KEY'),
          baseUrl: config.get('PAYSTACK_BASE_URL'),
        }),
        new MonnifyGateway({
          apiKey: config.get('MONNIFY_API_KEY'),
          secretKey: config.get('MONNIFY_SECRET_KEY'),
          contractCode: config.get('MONNIFY_CONTRACT_CODE'),
          baseUrl: config.get('MONNIFY_BASE_URL'),
        }),
      ],
    },
  ],
  exports: [PAYMENT_GATEWAYS],
})
export class PaymentGatewaysModule {}
