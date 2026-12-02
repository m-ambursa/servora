import type { SmsSender } from './sms.port.js';

export interface TermiiConfig {
  apiKey: string;
  senderId: string;
  baseUrl: string;
  channel: 'dnd' | 'generic' | 'whatsapp';
  timeoutMs?: number;
}

/**
 * Termii SMS adapter. AWAITING CREDENTIALS: not exercised against the live API in this repository.
 * Uses the "dnd" channel by default so transactional OTPs reach numbers on Do-Not-Disturb.
 */
export class TermiiSmsSender implements SmsSender {
  readonly name = 'termii';

  constructor(
    private readonly config: TermiiConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async send(toE164: string, message: string): Promise<{ providerMessageId?: string }> {
    const res = await this.fetchImpl(new URL('/api/sms/send', this.config.baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: this.config.apiKey,
        to: toE164.replace(/^\+/, ''),
        from: this.config.senderId,
        sms: message,
        type: 'plain',
        channel: this.config.channel,
      }),
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
    });
    if (!res.ok) {
      // Do not include the response body: it may echo the message (OTP) back.
      throw new Error(`Termii send failed with HTTP ${res.status}`);
    }
    const body = (await res.json().catch(() => ({}))) as { message_id?: string };
    return body.message_id ? { providerMessageId: body.message_id } : {};
  }
}
