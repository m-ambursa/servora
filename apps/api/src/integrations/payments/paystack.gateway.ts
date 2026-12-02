import { createHmac, timingSafeEqual } from 'node:crypto';
import { GatewayHttpError, intKobo, obj, requestJson, str } from './http.js';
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

export interface PaystackConfig {
  secretKey: string | undefined;
  baseUrl: string;
}

const STATUS_MAP: Record<string, VerifiedStatus> = {
  success: 'SUCCESS',
  failed: 'FAILED',
  abandoned: 'ABANDONED',
  reversed: 'FAILED',
  ongoing: 'PENDING',
  pending: 'PENDING',
  processing: 'PENDING',
  queued: 'PENDING',
};

/**
 * Paystack adapter (amounts are already kobo). Verified against Paystack's documented API shapes;
 * integration tests run it against a local fake server. AWAITING CREDENTIALS for live use.
 */
export class PaystackGateway implements PaymentGateway {
  readonly code = 'PAYSTACK' as const;

  constructor(
    private readonly config: PaystackConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  isConfigured(): boolean {
    return !!this.config.secretKey;
  }

  private headers() {
    return {
      Authorization: `Bearer ${this.config.secretKey ?? ''}`,
      'Content-Type': 'application/json',
    };
  }

  async initialize(req: InitializeRequest): Promise<InitializeResult> {
    const { status, body } = await requestJson(
      this.fetchImpl,
      new URL('/transaction/initialize', this.config.baseUrl),
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          email: req.email,
          amount: req.amountKobo.toString(),
          currency: 'NGN',
          reference: req.reference,
          callback_url: req.callbackUrl,
          metadata: { ...req.metadata, description: req.description },
        }),
      },
    );
    const data = obj(body.data);
    const url = str(data.authorization_url);
    if (status !== 200 || body.status !== true || !url) {
      throw new GatewayHttpError(
        `Paystack initialize rejected: ${str(body.message) ?? status}`,
        status,
        null,
      );
    }
    return { checkoutUrl: url, gatewayReference: undefined };
  }

  async verify(reference: string): Promise<VerifyResult> {
    const { status, body } = await requestJson(
      this.fetchImpl,
      new URL(`/transaction/verify/${encodeURIComponent(reference)}`, this.config.baseUrl),
      { method: 'GET', headers: this.headers() },
    );
    if (status === 404 || (status === 400 && /not found/i.test(str(body.message) ?? ''))) {
      return { status: 'NOT_FOUND', redacted: { message: str(body.message) ?? null } };
    }
    if (status !== 200 || body.status !== true) {
      throw new GatewayHttpError(`Paystack verify failed: HTTP ${status}`, status, null);
    }
    const data = obj(body.data);
    if (str(data.reference) !== reference)
      throw new GatewayHttpError('Paystack verify returned a different reference', status, null);
    const mapped = STATUS_MAP[str(data.status) ?? ''];
    if (!mapped)
      throw new GatewayHttpError(`Unknown Paystack status: ${str(data.status)}`, status, null);
    const amount = intKobo(data.amount);
    if (mapped === 'SUCCESS' && amount === undefined)
      throw new GatewayHttpError('Paystack success without amount', status, null);
    return {
      status: mapped,
      amountKobo: amount,
      currency: str(data.currency),
      gatewayReference: str(data.id),
      feeKobo: intKobo(data.fees),
      paidAt: str(data.paid_at) ? new Date(str(data.paid_at)!) : undefined,
      // Card/customer details deliberately dropped.
      redacted: {
        id: data.id ?? null,
        status: data.status ?? null,
        amount: data.amount ?? null,
        currency: data.currency ?? null,
        channel: data.channel ?? null,
        gateway_response: data.gateway_response ?? null,
        paid_at: data.paid_at ?? null,
        fees: data.fees ?? null,
      },
    };
  }

  verifyWebhookSignature(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
  ): boolean {
    const sig = headers['x-paystack-signature'];
    if (!this.config.secretKey || typeof sig !== 'string' || !/^[0-9a-f]{128}$/i.test(sig))
      return false;
    const expected = createHmac('sha512', this.config.secretKey).update(rawBody).digest();
    return timingSafeEqual(expected, Buffer.from(sig, 'hex'));
  }

  parseWebhook(body: unknown): ParsedWebhook {
    const b = obj(body);
    const event = str(b.event) ?? 'unknown';
    const data = obj(b.data);
    if (event.startsWith('charge.')) {
      return {
        eventId: `${event}:${str(data.id) ?? ''}:${str(data.reference) ?? ''}`,
        eventType: event,
        kind: 'PAYMENT',
        reference: str(data.reference),
      };
    }
    if (event.startsWith('refund.')) {
      const tx = obj(data.transaction);
      return {
        eventId: `${event}:${str(data.id) ?? str(data.refund_reference) ?? ''}`,
        eventType: event,
        kind: 'REFUND',
        reference: str(data.transaction_reference) ?? str(tx.reference),
      };
    }
    return {
      eventId: `${event}:${str(data.id) ?? JSON.stringify(data).length}`,
      eventType: event,
      kind: 'OTHER',
    };
  }

  async refund(req: RefundRequest): Promise<RefundResult> {
    const { status, body } = await requestJson(
      this.fetchImpl,
      new URL('/refund', this.config.baseUrl),
      {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({
          transaction: req.gatewayReference ?? req.transactionReference,
          amount: req.amountKobo.toString(),
          currency: req.currency,
          merchant_note: `${req.reason.slice(0, 200)} [ref ${req.refundReference}]`,
        }),
      },
    );
    if (status >= 400 || body.status !== true) {
      // A definitive 4xx rejection (e.g. "transaction has been fully reversed") is a failure, not unknown.
      return { state: 'FAILED', message: str(body.message) ?? `HTTP ${status}` };
    }
    return this.mapRefund(obj(body.data));
  }

  async refundStatus(req: {
    transactionReference: string;
    gatewayReference?: string | null;
    gatewayRefundRef?: string | null;
  }): Promise<RefundResult | null> {
    if (req.gatewayRefundRef) {
      const { status, body } = await requestJson(
        this.fetchImpl,
        new URL(`/refund/${encodeURIComponent(req.gatewayRefundRef)}`, this.config.baseUrl),
        { method: 'GET', headers: this.headers() },
      );
      if (status === 404) return null;
      if (status !== 200 || body.status !== true)
        throw new GatewayHttpError(`Paystack refund fetch failed: HTTP ${status}`, status, null);
      return this.mapRefund(obj(body.data));
    }
    const url = new URL('/refund', this.config.baseUrl);
    url.searchParams.set('transaction', req.gatewayReference ?? req.transactionReference);
    const { status, body } = await requestJson(this.fetchImpl, url, {
      method: 'GET',
      headers: this.headers(),
    });
    if (status !== 200 || body.status !== true)
      throw new GatewayHttpError(`Paystack refund list failed: HTTP ${status}`, status, null);
    const list: unknown[] = Array.isArray(body.data) ? (body.data as unknown[]) : [];
    const first = list[0];
    return first === undefined ? null : this.mapRefund(obj(first));
  }

  private mapRefund(data: Record<string, unknown>): RefundResult {
    const s = (str(data.status) ?? '').toLowerCase();
    const ref = str(data.id);
    if (s === 'processed') return { state: 'PROCESSED', gatewayRefundRef: ref };
    if (s === 'failed')
      return { state: 'FAILED', gatewayRefundRef: ref, message: 'Refund failed at Paystack' };
    return { state: 'PENDING', gatewayRefundRef: ref };
  }
}
