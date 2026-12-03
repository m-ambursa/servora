/**
 * Port for card/transfer payment gateways (ADR-0006). There is deliberately NO mock adapter:
 * without credentials a gateway reports `isConfigured() === false` and payments are refused.
 *
 * Adapters THROW on network errors, timeouts and unparseable responses. Callers treat a throw
 * as "outcome unknown" and verify again later; they never assume success or failure.
 */
export type GatewayCode = 'PAYSTACK' | 'MONNIFY';

export interface InitializeRequest {
  /** Our reference; the gateway echoes it back on verify and in webhooks. */
  reference: string;
  amountKobo: bigint;
  email: string;
  customerName?: string;
  callbackUrl: string;
  description: string;
  metadata: Record<string, string>;
}

export interface InitializeResult {
  checkoutUrl: string;
  gatewayReference?: string;
}

export type VerifiedStatus = 'SUCCESS' | 'FAILED' | 'ABANDONED' | 'PENDING' | 'NOT_FOUND';

export interface VerifyResult {
  status: VerifiedStatus;
  /** Amount the gateway says was actually paid, in kobo. */
  amountKobo?: bigint;
  currency?: string;
  gatewayReference?: string;
  feeKobo?: bigint;
  paidAt?: Date;
  /** Gateway response minus card/customer PII, stored for disputes. */
  redacted: Record<string, unknown>;
  /** The gateway's payment reference (reserved-account transfers carry the gateway's own). */
  paymentReference?: string;
  /** What was paid for, e.g. `{ type: 'RESERVED_ACCOUNT', reference: <our account reference> }`. */
  product?: { type: string; reference: string };
}

/** RESERVED_ACCOUNT: a bank transfer into a dedicated account; `reference` is the gateway's
 * transaction reference (there is no payment record of ours until it is verified). */
export type WebhookKind = 'PAYMENT' | 'REFUND' | 'RESERVED_ACCOUNT' | 'OTHER';

export interface ParsedWebhook {
  /** Stable id for de-duplication of redelivered webhooks. */
  eventId: string;
  eventType: string;
  kind: WebhookKind;
  /** Our payment reference the event is about (never trusted: we re-verify with the gateway). */
  reference?: string;
}

export interface RefundRequest {
  /** Our payment reference. */
  transactionReference: string;
  gatewayReference?: string | null;
  amountKobo: bigint;
  /** Our refund id; used as the gateway-side reference where supported. */
  refundReference: string;
  reason: string;
  currency: string;
}

export type RefundState = 'PENDING' | 'PROCESSED' | 'FAILED';

export interface RefundResult {
  state: RefundState;
  gatewayRefundRef?: string;
  message?: string;
}

export interface ReservedAccountRequest {
  /** Ours, deterministic per wallet: creating twice can never reserve two accounts. */
  accountReference: string;
  accountName: string;
  email: string;
  customerName: string;
  /** Sent to the gateway for the bank's KYC and never stored by us. Exactly one is set. */
  bvn?: string;
  nin?: string;
}

export interface ReservedBankAccount {
  bankCode: string;
  bankName: string;
  accountNumber: string;
  accountName: string;
}

export interface ReservedAccountDetails {
  accountReference: string;
  accountName: string;
  status: string;
  accounts: ReservedBankAccount[];
}

/** The gateway answered and said no (bad BVN/NIN, rejected details); safe to show the user. */
export class ReservedAccountRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReservedAccountRefusedError';
  }
}

/** Dedicated bank accounts that fund a wallet by transfer (Monnify reserved accounts). */
export interface ReservedAccountCapable {
  /** Throws on network errors and timeouts: the outcome is unknown, look it up before retrying. */
  createReservedAccount(req: ReservedAccountRequest): Promise<ReservedAccountDetails>;
  /** `null` if the gateway has no account with this reference. */
  getReservedAccount(accountReference: string): Promise<ReservedAccountDetails | null>;
  /** Server-side verification of one transfer by the gateway's transaction reference. */
  verifyTransfer(transactionReference: string): Promise<VerifyResult>;
}

export function supportsReservedAccounts(
  g: PaymentGateway,
): g is PaymentGateway & ReservedAccountCapable {
  return 'createReservedAccount' in g && 'getReservedAccount' in g && 'verifyTransfer' in g;
}

export interface PaymentGateway {
  readonly code: GatewayCode;
  isConfigured(): boolean;
  initialize(req: InitializeRequest): Promise<InitializeResult>;
  verify(reference: string): Promise<VerifyResult>;
  /** Constant-time HMAC check over the exact raw request body. */
  verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): boolean;
  parseWebhook(body: unknown): ParsedWebhook;
  refund(req: RefundRequest): Promise<RefundResult>;
  /** Looks up a refund for the transaction; `null` when the gateway has none. */
  refundStatus(
    req: Pick<RefundRequest, 'transactionReference' | 'gatewayReference' | 'refundReference'> & {
      gatewayRefundRef?: string | null;
    },
  ): Promise<RefundResult | null>;
}

export const PAYMENT_GATEWAYS = Symbol('PAYMENT_GATEWAYS');
