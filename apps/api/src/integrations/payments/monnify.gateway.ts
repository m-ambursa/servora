import { createHmac, timingSafeEqual } from 'node:crypto';
import { nairaToKobo } from '@servora/shared';
import { GatewayHttpError, obj, requestJson, str } from './http.js';
import type {
  InitializeRequest,
  InitializeResult,
  ParsedWebhook,
  PaymentGateway,
  RefundRequest,
  RefundResult,
  VerifiedStatus,
  VerifyResult,
} from './payment-gateway.port.js';

export interface MonnifyConfig {
  apiKey: string | undefined;
  secretKey: string | undefined;
  contractCode: string | undefined;
  baseUrl: string;
}

const STATUS_MAP: Record<string, VerifiedStatus> = {
  PAID: 'SUCCESS',
  OVERPAID: 'SUCCESS',
  PARTIALLY_PAID: 'SUCCESS', // amount check downstream flags the shortfall
  PENDING: 'PENDING',
  ABANDONED: 'ABANDONED',
  EXPIRED: 'ABANDONED',
  CANCELLED: 'FAILED',
  FAILED: 'FAILED',
  REVERSED: 'FAILED',
};

/** Kobo → Monnify's naira decimal amount, exactly (no floating point). */
export function koboToNairaDecimal(amount: bigint): string {
  return `${amount / 100n}.${(amount % 100n).toString().padStart(2, '0')}`;
}

/** Monnify naira amount (JSON number or string) → kobo. */
export function monnifyAmountToKobo(v: unknown): bigint | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return nairaToKobo(v.toFixed(2));
  if (typeof v === 'string' && /^\d+(\.\d{1,2})?$/.test(v)) return nairaToKobo(v);
  return undefined;
}

/**
 * Monnify adapter (amounts in naira). AWAITING CREDENTIALS: unit-tested with stubbed HTTP only;
 * must be validated against the Monnify sandbox before enabling.
 */
export class MonnifyGateway implements PaymentGateway {
  readonly code = 'MONNIFY' as const;
  private token: { value: string; expiresAt: number } | undefined;

  constructor(
    private readonly config: MonnifyConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  isConfigured(): boolean {
    return !!(this.config.apiKey && this.config.secretKey && this.config.contractCode);
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.token.expiresAt > Date.now() + 30_000) return this.token.value;
    const basic = Buffer.from(`${this.config.apiKey}:${this.config.secretKey}`).toString('base64');
    const { status, body } = await requestJson(
      this.fetchImpl,
      new URL('/api/v1/auth/login', this.config.baseUrl),
      {
        method: 'POST',
        headers: { Authorization: `Basic ${basic}` },
      },
    );
    const rb = obj(body.responseBody);
    const token = str(rb.accessToken);
    if (status !== 200 || body.requestSuccessful !== true || !token)
      throw new GatewayHttpError('Monnify authentication failed', status, null);
    const ttl = typeof rb.expiresIn === 'number' ? rb.expiresIn : 300;
    this.token = { value: token, expiresAt: Date.now() + ttl * 1000 };
    return token;
  }

  private async call(
    path: string,
    init: { method: 'GET' | 'POST'; body?: unknown; query?: Record<string, string> },
  ) {
    const url = new URL(path, this.config.baseUrl);
    for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
    return requestJson(this.fetchImpl, url, {
      method: init.method,
      headers: {
        Authorization: `Bearer ${await this.accessToken()}`,
        'Content-Type': 'application/json',
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  }

  async initialize(req: InitializeRequest): Promise<InitializeResult> {
    const { status, body } = await this.call('/api/v1/merchant/transactions/init-transaction', {
      method: 'POST',
      body: {
        amount: koboToNairaDecimal(req.amountKobo),
        customerName: req.customerName ?? 'Customer',
        customerEmail: req.email,
        paymentReference: req.reference,
        paymentDescription: req.description,
        currencyCode: 'NGN',
        contractCode: this.config.contractCode,
        redirectUrl: req.callbackUrl,
        metaData: req.metadata,
      },
    });
    const rb = obj(body.responseBody);
    const url = str(rb.checkoutUrl);
    if (status !== 200 || body.requestSuccessful !== true || !url) {
      throw new GatewayHttpError(
        `Monnify initialize rejected: ${str(body.responseMessage) ?? status}`,
        status,
        null,
      );
    }
    return { checkoutUrl: url, gatewayReference: str(rb.transactionReference) };
  }

  async verify(reference: string): Promise<VerifyResult> {
    const { status, body } = await this.call('/api/v2/merchant/transactions/query', {
      method: 'GET',
      query: { paymentReference: reference },
    });
    if (
      status === 404 ||
      (status === 400 && /not found|could not find/i.test(str(body.responseMessage) ?? ''))
    ) {
      return { status: 'NOT_FOUND', redacted: { message: str(body.responseMessage) ?? null } };
    }
    if (status !== 200 || body.requestSuccessful !== true)
      throw new GatewayHttpError(`Monnify verify failed: HTTP ${status}`, status, null);
    const rb = obj(body.responseBody);
    if (str(rb.paymentReference) !== reference)
      throw new GatewayHttpError('Monnify verify returned a different reference', status, null);
    const mapped = STATUS_MAP[str(rb.paymentStatus) ?? ''];
    if (!mapped)
      throw new GatewayHttpError(`Unknown Monnify status: ${str(rb.paymentStatus)}`, status, null);
    const amount = monnifyAmountToKobo(rb.amountPaid);
    if (mapped === 'SUCCESS' && amount === undefined)
      throw new GatewayHttpError('Monnify success without amount', status, null);
    return {
      status: mapped,
      amountKobo: amount,
      currency: str(rb.currency) ?? str(rb.currencyCode),
      gatewayReference: str(rb.transactionReference),
      feeKobo: monnifyAmountToKobo(rb.fee),
      paidAt: str(rb.paidOn) ? new Date(str(rb.paidOn)!) : undefined,
      redacted: {
        transactionReference: rb.transactionReference ?? null,
        paymentStatus: rb.paymentStatus ?? null,
        amountPaid: rb.amountPaid ?? null,
        totalPayable: rb.totalPayable ?? null,
        paymentMethod: rb.paymentMethod ?? null,
        paidOn: rb.paidOn ?? null,
      },
    };
  }

  verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): boolean {
    const sig = headers['monnify-signature'];
    if (!this.config.secretKey || typeof sig !== 'string' || !/^[0-9a-f]{128}$/i.test(sig))
      return false;
    const expected = createHmac('sha512', this.config.secretKey).update(rawBody).digest();
    return timingSafeEqual(expected, Buffer.from(sig, 'hex'));
  }

  parseWebhook(body: unknown): ParsedWebhook {
    const b = obj(body);
    const type = str(b.eventType) ?? 'unknown';
    const data = obj(b.eventData);
    if (type.endsWith('_TRANSACTION')) {
      return {
        eventId: `${type}:${str(data.transactionReference) ?? ''}`,
        eventType: type,
        kind: 'PAYMENT',
        reference: str(data.paymentReference),
      };
    }
    if (type.endsWith('_REFUND')) {
      return {
        eventId: `${type}:${str(data.refundReference) ?? ''}`,
        eventType: type,
        kind: 'REFUND',
        reference: str(data.paymentReference),
      };
    }
    return {
      eventId: `${type}:${str(data.transactionReference) ?? str(data.reference) ?? ''}`,
      eventType: type,
      kind: 'OTHER',
    };
  }

  async refund(req: RefundRequest): Promise<RefundResult> {
    if (!req.gatewayReference)
      return { state: 'FAILED', message: 'Missing Monnify transaction reference' };
    const { status, body } = await this.call('/api/v1/refunds/initiate-refund', {
      method: 'POST',
      body: {
        transactionReference: req.gatewayReference,
        refundReference: req.refundReference,
        refundAmount: koboToNairaDecimal(req.amountKobo),
        refundReason: req.reason.slice(0, 200),
        customerNote: 'Refund from Servora',
      },
    });
    if (status >= 400 || body.requestSuccessful !== true)
      return { state: 'FAILED', message: str(body.responseMessage) ?? `HTTP ${status}` };
    return this.mapRefund(obj(body.responseBody), req.refundReference);
  }

  async refundStatus(req: { refundReference: string }): Promise<RefundResult | null> {
    const { status, body } = await this.call(
      `/api/v1/refunds/${encodeURIComponent(req.refundReference)}`,
      { method: 'GET' },
    );
    if (
      status === 404 ||
      (status === 400 && /not found|could not find/i.test(str(body.responseMessage) ?? ''))
    )
      return null;
    if (status !== 200 || body.requestSuccessful !== true)
      throw new GatewayHttpError(`Monnify refund status failed: HTTP ${status}`, status, null);
    return this.mapRefund(obj(body.responseBody), req.refundReference);
  }

  private mapRefund(rb: Record<string, unknown>, ref: string): RefundResult {
    const s = (str(rb.refundStatus) ?? '').toUpperCase();
    if (s === 'COMPLETED') return { state: 'PROCESSED', gatewayRefundRef: ref };
    if (s === 'FAILED')
      return {
        state: 'FAILED',
        gatewayRefundRef: ref,
        message: str(rb.comment) ?? 'Refund failed at Monnify',
      };
    return { state: 'PENDING', gatewayRefundRef: ref };
  }
}
