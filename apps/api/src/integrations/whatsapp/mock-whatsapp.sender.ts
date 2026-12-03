import { randomBytes } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { assertWithinLimits, type OutboundWhatsApp, type WhatsAppSender } from './whatsapp.port.js';

/**
 * DEVELOPMENT/TEST ONLY. Sends nothing; records outbound messages so tests (and developers
 * reading logs) can follow the conversation. Env validation refuses it in staging/production.
 */
export class MockWhatsAppSender implements WhatsAppSender {
  readonly name = 'mock';
  readonly sent: Array<{ to: string; message: OutboundWhatsApp; wamid: string; at: Date }> = [];
  private readonly logger = new Logger('MockWhatsAppSender');

  send(to: string, message: OutboundWhatsApp): Promise<{ wamid: string }> {
    assertWithinLimits(message);
    const wamid = `wamid.MOCK${randomBytes(12).toString('hex')}`;
    this.sent.push({ to, message, wamid, at: new Date() });
    this.logger.log(`[MOCK WHATSAPP] to=…${to.slice(-4)} kind=${message.kind}`);
    return Promise.resolve({ wamid });
  }

  /** Messages sent to `to` since index `from`. */
  to(to: string, from = 0): OutboundWhatsApp[] {
    return this.sent
      .slice(from)
      .filter((m) => m.to === to)
      .map((m) => m.message);
  }
}
