import { GatewayHttpError, obj, str } from '../payments/http.js';
import { assertWithinLimits, type OutboundWhatsApp, type WhatsAppSender } from './whatsapp.port.js';

export interface MetaWhatsAppConfig {
  graphUrl: string;
  phoneNumberId: string;
  accessToken: string;
  timeoutMs?: number;
}

/** Meta WhatsApp Cloud API: POST {graph}/{phone-number-id}/messages. AWAITING CREDENTIALS. */
export class MetaWhatsAppSender implements WhatsAppSender {
  readonly name = 'meta';

  constructor(
    private readonly config: MetaWhatsAppConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Exported for tests: the Cloud API request body. */
  payload(to: string, m: OutboundWhatsApp): Record<string, unknown> {
    const base = { messaging_product: 'whatsapp', recipient_type: 'individual', to };
    switch (m.kind) {
      case 'text':
        return {
          ...base,
          type: 'text',
          text: { body: m.body, preview_url: m.previewUrl ?? false },
        };
      case 'buttons':
        return {
          ...base,
          type: 'interactive',
          interactive: {
            type: 'button',
            body: { text: m.body },
            ...(m.footer ? { footer: { text: m.footer } } : {}),
            action: {
              buttons: m.buttons.map((b) => ({
                type: 'reply',
                reply: { id: b.id, title: b.title },
              })),
            },
          },
        };
      case 'list':
        return {
          ...base,
          type: 'interactive',
          interactive: {
            type: 'list',
            body: { text: m.body },
            ...(m.footer ? { footer: { text: m.footer } } : {}),
            action: { button: m.button, sections: m.sections },
          },
        };
      case 'template':
        return {
          ...base,
          type: 'template',
          template: {
            name: m.name,
            language: { code: m.language },
            components: m.bodyParams.length
              ? [{ type: 'body', parameters: m.bodyParams.map((text) => ({ type: 'text', text })) }]
              : [],
          },
        };
    }
  }

  async send(to: string, m: OutboundWhatsApp): Promise<{ wamid: string }> {
    assertWithinLimits(m);
    const res = await this.fetchImpl(
      `${this.config.graphUrl.replace(/\/$/, '')}/${this.config.phoneNumberId}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(this.payload(to, m)),
        signal: AbortSignal.timeout(this.config.timeoutMs ?? 15_000),
      },
    );
    let json: Record<string, unknown> = {};
    try {
      json = (await res.json()) as Record<string, unknown>;
    } catch {
      // handled below
    }
    if (!res.ok) {
      const err = obj(json.error);
      throw new GatewayHttpError(
        `WhatsApp send failed: HTTP ${res.status} ${str(err.code) ?? ''} ${str(err.message) ?? ''}`.trim(),
        res.status,
        null,
      );
    }
    const first = Array.isArray(json.messages) ? obj(json.messages[0]) : {};
    const wamid = str(first.id);
    if (!wamid)
      throw new GatewayHttpError('WhatsApp send: no message id in response', res.status, null);
    return { wamid };
  }
}
