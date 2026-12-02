import { Logger } from '@nestjs/common';
import { maskPhone } from '@servora/shared';
import type { SmsSender } from './sms.port.js';

/**
 * DEVELOPMENT/TEST ONLY. Does not send anything; records messages in memory so tests can read OTPs.
 * Config validation refuses to boot with this adapter when APP_ENV is staging or production.
 */
export class MockSmsSender implements SmsSender {
  readonly name = 'mock';
  readonly sent: Array<{ to: string; message: string; at: Date }> = [];
  private readonly logger = new Logger('MockSmsSender');

  send(to: string, message: string): Promise<{ providerMessageId?: string }> {
    this.sent.push({ to, message, at: new Date() });
    this.logger.log(`[MOCK SMS] to=${maskPhone(to)} length=${message.length}`);
    return Promise.resolve({ providerMessageId: `mock-${this.sent.length}` });
  }

  lastTo(to: string): string | undefined {
    return [...this.sent].reverse().find((m) => m.to === to)?.message;
  }
}
