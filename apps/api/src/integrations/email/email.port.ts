/** Port for transactional email (ADR-0006). */
export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
}

export interface EmailSender {
  readonly name: string;
  send(message: EmailMessage): Promise<{ messageId?: string }>;
}

export const EMAIL_SENDER = Symbol('EMAIL_SENDER');
