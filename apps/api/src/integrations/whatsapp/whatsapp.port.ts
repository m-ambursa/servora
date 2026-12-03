/**
 * Port for sending WhatsApp messages (Meta Cloud API). ADR-0006: the mock exists for
 * development/test only. Limits follow Meta's interactive message rules; adapters reject
 * messages that break them rather than letting Meta fail the send.
 */
export type OutboundWhatsApp =
  | { kind: 'text'; body: string; previewUrl?: boolean }
  /** 1–3 reply buttons; titles ≤ 20 characters, ids ≤ 256. */
  | {
      kind: 'buttons';
      body: string;
      buttons: Array<{ id: string; title: string }>;
      footer?: string;
    }
  /** 1–10 rows in total; row titles ≤ 24, descriptions ≤ 72, button label ≤ 20. */
  | {
      kind: 'list';
      body: string;
      button: string;
      sections: Array<{
        title: string;
        rows: Array<{ id: string; title: string; description?: string }>;
      }>;
      footer?: string;
    }
  /** Pre-approved template: the only kind allowed outside the 24-hour customer-service window. */
  | { kind: 'template'; name: string; language: string; bodyParams: string[] };

export interface WhatsAppSender {
  readonly name: string;
  /** Sends to a WhatsApp id (international digits, no +). Returns Meta's message id. */
  send(to: string, message: OutboundWhatsApp): Promise<{ wamid: string }>;
}

export const WHATSAPP_SENDER = Symbol('WHATSAPP_SENDER');

export const WA_LIMITS = {
  buttons: 3,
  buttonTitle: 20,
  listRows: 10,
  rowTitle: 24,
  rowDescription: 72,
  body: 1024,
  text: 4096,
} as const;

/** Throws when a message breaks Meta's limits (a programming error, never user input). */
export function assertWithinLimits(m: OutboundWhatsApp): void {
  const fail = (why: string) => {
    throw new Error(`Invalid WhatsApp message: ${why}`);
  };
  if (m.kind === 'text' && (m.body.length === 0 || m.body.length > WA_LIMITS.text))
    fail('text length');
  if (m.kind === 'buttons') {
    if (m.buttons.length < 1 || m.buttons.length > WA_LIMITS.buttons) fail('button count');
    if (m.buttons.some((b) => b.title.length > WA_LIMITS.buttonTitle)) fail('button title length');
    if (m.body.length > WA_LIMITS.body) fail('body length');
  }
  if (m.kind === 'list') {
    const rows = m.sections.flatMap((s) => s.rows);
    if (rows.length < 1 || rows.length > WA_LIMITS.listRows) fail('row count');
    if (rows.some((r) => r.title.length > WA_LIMITS.rowTitle)) fail('row title length');
    if (rows.some((r) => (r.description?.length ?? 0) > WA_LIMITS.rowDescription))
      fail('row description length');
    if (m.button.length > WA_LIMITS.buttonTitle) fail('list button length');
    if (m.body.length > WA_LIMITS.body) fail('body length');
  }
}
