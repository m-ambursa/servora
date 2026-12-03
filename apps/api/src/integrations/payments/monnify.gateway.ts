import { createHmac, timingSafeEqual } from 'node:crypto';
import { nairaToKobo } from '@servora/shared';
import { GatewayHttpError, obj, requestJson, str } from './http.js';
import type {
  InitializeRequest,
  InitializeResult,
  ParsedWebhook,
  PaymentGateway,
  RefundRequest,
  ReservedAccountCapable,
  ReservedAccountDetails,
  ReservedAccountRequest,
  RefundResult,
  VerifiedStatus,
  VerifyResult,
} from './payment-gateway.port.js';
import { ReservedAccountRefusedError } from './payment-gateway.port.js';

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
export class MonnifyGateway implements PaymentGateway, ReservedAccountCapable {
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
    return this.mapTransaction(rb, status);
  }

  private mapTransaction(rb: Record<string, unknown>, status: number): VerifyResult {
    const mapped = STATUS_MAP[str(rb.paymentStatus) ?? ''];
    if (!mapped)
      throw new GatewayHttpError(`Unknown Monnify status: ${str(rb.paymentStatus)}`, status, null);
    const amount = monnifyAmountToKobo(rb.amountPaid);
    if (mapped === 'SUCCESS' && amount === undefined)
      throw new GatewayHttpError('Monnify success without amount', status, null);
    const product = obj(rb.product);
    const productType = str(product.type);
    const productRef = str(product.reference);
    return {
      status: mapped,
      amountKobo: amount,
      currency: str(rb.currency) ?? str(rb.currencyCode),
      gatewayReference: str(rb.transactionReference),
      feeKobo: monnifyAmountToKobo(rb.fee),
      paidAt: str(rb.paidOn) ? new Date(str(rb.paidOn)!) : undefined,
      paymentReference: str(rb.paymentReference),
      product: productType && productRef ? { type: productType, reference: productRef } : undefined,
      // Payer bank details and names are deliberately not kept.
      redacted: {
        transactionReference: rb.transactionReference ?? null,
        paymentStatus: rb.paymentStatus ?? null,
        amountPaid: rb.amountPaid ?? null,
        totalPayable: rb.totalPayable ?? null,
        paymentMethod: rb.paymentMethod ?? null,
        paidOn: rb.paidOn ?? null,
        productType: productType ?? null,
      },
    };
  }

  // ── Reserved accounts ──

  async createReservedAccount(req: ReservedAccountRequest): Promise<ReservedAccountDetails> {
    if (!req.bvn === !req.nin) throw new Error('Exactly one of BVN or NIN is required');
    const { status, body } = await this.call('/api/v2/bank-transfer/reserved-accounts', {
      method: 'POST',
      body: {
        accountReference: req.accountReference,
        accountName: req.accountName,
        currencyCode: 'NGN',
        contractCode: this.config.contractCode,
        customerEmail: req.email,
        customerName: req.customerName,
        ...(req.bvn ? { bvn: req.bvn } : { nin: req.nin }),
        getAllAvailableBanks: true,
      },
    });
    if (status === 200 && body.requestSuccessful === true)
      return this.mapReserved(obj(body.responseBody), status);
    // A clear refusal (bad BVN, duplicate reference, …): the caller looks the account up for
    // duplicates and otherwise reports the refusal. 5xx and timeouts throw from requestJson.
    if (status >= 400 && status < 500)
      throw new ReservedAccountRefusedError(str(body.responseMessage) ?? `HTTP ${status}`);
    throw new GatewayHttpError(`Monnify reserved account failed: HTTP ${status}`, status, null);
  }

  async getReservedAccount(accountReference: string): Promise<ReservedAccountDetails | null> {
    const { status, body } = await this.call(
      `/api/v2/bank-transfer/reserved-accounts/${encodeURIComponent(accountReference)}`,
      { method: 'GET' },
    );
    if (
      status === 404 ||
      (status === 400 &&
        /not found|could not find|does not exist/i.test(str(body.responseMessage) ?? ''))
    )
      return null;
    if (status !== 200 || body.requestSuccessful !== true)
      throw new GatewayHttpError(
        `Monnify reserved account lookup failed: HTTP ${status}`,
        status,
        null,
      );
    return this.mapReserved(obj(body.responseBody), status);
  }

  async verifyTransfer(transactionReference: string): Promise<VerifyResult> {
    const { status, body } = await this.call(
      `/api/v2/transactions/${encodeURIComponent(transactionReference)}`,
      { method: 'GET' },
    );
    if (
      status === 404 ||
      (status === 400 && /not found|could not find/i.test(str(body.responseMessage) ?? ''))
    )
      return { status: 'NOT_FOUND', redacted: { message: str(body.responseMessage) ?? null } };
    if (status !== 200 || body.requestSuccessful !== true)
      throw new GatewayHttpError(`Monnify transaction lookup failed: HTTP ${status}`, status, null);
    const rb = obj(body.responseBody);
    if (str(rb.transactionReference) !== transactionReference)
      throw new GatewayHttpError('Monnify returned a different transaction', status, null);
    return this.mapTransaction(rb, status);
  }

  private mapReserved(rb: Record<string, unknown>, status: number): ReservedAccountDetails {
    const ref = str(rb.accountReference);
    const accounts = (Array.isArray(rb.accounts) ? rb.accounts : []).map((a) => {
      const o = obj(a);
      return {
        bankCode: str(o.bankCode) ?? '',
        bankName: str(o.bankName) ?? '',
        accountNumber: str(o.accountNumber) ?? '',
        accountName: str(o.accountName) ?? str(rb.accountName) ?? '',
      };
    });
    if (!ref || accounts.length === 0 || accounts.some((a) => !/^\d{10}$/.test(a.accountNumber)))
      throw new GatewayHttpError('Monnify reserved account response incomplete', status, null);
    return {
      accountReference: ref,
      accountName: str(rb.accountName) ?? '',
      status: str(rb.status) ?? 'ACTIVE',
      accounts,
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
    if (type === 'SUCCESSFUL_TRANSACTION' && str(obj(data.product).type) === 'RESERVED_ACCOUNT') {
      return {
        eventId: `${type}:${str(data.transactionReference) ?? ''}`,
        eventType: type,
        kind: 'RESERVED_ACCOUNT',
        reference: str(data.transactionReference),
      };
    }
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
