/** Port for SMS delivery (ADR-0006). Implementations live alongside this file. */
export interface SmsSender {
  readonly name: string;
  send(toE164: string, message: string): Promise<{ providerMessageId?: string }>;
}

export const SMS_SENDER = Symbol('SMS_SENDER');
