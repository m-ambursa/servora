import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import { AppError } from '../../common/errors/app-error.js';
import {
  PAYMENT_GATEWAYS,
  type PaymentGateway,
} from '../../integrations/payments/payment-gateway.port.js';

@Injectable()
export class GatewayRegistry {
  constructor(@Inject(PAYMENT_GATEWAYS) private readonly gateways: PaymentGateway[]) {}

  find(code: string): PaymentGateway | undefined {
    return this.gateways.find((g) => g.code === code);
  }

  /** A configured gateway, or 503: we never pretend a payment can be taken. */
  require(code: string): PaymentGateway {
    const g = this.find(code);
    if (!g?.isConfigured()) {
      throw new AppError(
        'PAYMENT_GATEWAY_NOT_CONFIGURED',
        'Online payment is not available right now.',
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return g;
  }
}
