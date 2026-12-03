import { Logger } from '@nestjs/common';
import type { EmailMessage, EmailSender } from './email.port.js';

/** DEVELOPMENT/TEST ONLY: records emails instead of sending them. */
export class MockEmailSender implements EmailSender {
  readonly name = 'mock';
  readonly sent: Array<EmailMessage & { at: Date }> = [];
  private readonly logger = new Logger('MockEmailSender');

  send(m: EmailMessage): Promise<{ messageId?: string }> {
    this.sent.push({ ...m, at: new Date() });
    this.logger.log(`[MOCK EMAIL] subject="${m.subject}"`);
    return Promise.resolve({ messageId: `mock-${this.sent.length}` });
  }
}
