/**
 * Port for VTU / bills aggregators (ADR-0006, ADR-0012). Adapters translate provider responses
 * into these outcomes. The fulfilment pipeline relies on this contract:
 *
 * - `SUCCESS` / `FAILED` only when the provider has *definitively* said so.
 * - `PENDING` when the provider accepted the request but has not finished.
 * - `NOT_FOUND` (requery only) when the provider has no record of the request id.
 * - THROW on timeouts, network errors, 5xx, unknown codes or unparseable responses: the outcome
 *   is unknown and the pipeline will requery with the same `requestId`. It never re-purchases blindly.
 */
export type VtuOutcome = 'SUCCESS' | 'FAILED' | 'PENDING' | 'NOT_FOUND';

export interface VtuPurchaseRequest {
  /** Our idempotent request id; identical across requeries of one attempt. */
  requestId: string;
  /** Provider-specific product code from the route (e.g. `mtn-data|mtn-10mb-100`). */
  providerProductCode: string;
  serviceCode: string;
  /** Amount to deliver (face value), kobo. */
  faceValueKobo: bigint;
  /** Validated beneficiary details (phone, meterNumber, smartcardNumber, subscriptionType...). */
  attributes: Record<string, string>;
}

export interface VtuResult {
  outcome: VtuOutcome;
  providerReference?: string;
  /** Electricity token, PIN etc. Stored encrypted. */
  token?: string;
  /** Electricity units (display). */
  units?: string;
  /** What the provider actually charged us for this transaction, kobo. */
  costKobo?: bigint;
  /** Why a FAILED outcome happened, when it matters operationally. */
  failureKind?: 'PROVIDER_LOW_BALANCE' | 'INVALID_BENEFICIARY' | 'PROVIDER_UNAVAILABLE' | 'OTHER';
  message?: string;
  /** Provider response with secrets and PII removed, kept for disputes. */
  redactedResponse?: Record<string, unknown>;
}

export interface CustomerVerification {
  /** Name registered with the DisCo / pay-TV operator. */
  customerName: string;
  /** Safe-to-display extra details (address, current bouquet, due date...). */
  details: Record<string, string>;
  /** Renewal amount for pay-TV "renew", kobo. */
  renewalAmountKobo?: bigint;
  /** Minimum vend amount reported by the DisCo, kobo. */
  minimumAmountKobo?: bigint;
}

export interface CatalogueItem {
  serviceCode: 'AIRTIME' | 'DATA' | 'ELECTRICITY' | 'CABLE_TV';
  /** Stable code for our product table (provider-independent where possible). */
  productCode: string;
  name: string;
  /** MTN, AIRTEL, IKEDC, DSTV... */
  networkOrBiller: string;
  providerProductCode: string;
  /** Fixed products (data plans, bouquets); null for variable-amount products. */
  faceValueKobo: bigint | null;
  minAmountKobo?: bigint;
  maxAmountKobo?: bigint;
  /** Shown to customers (meterType, subscriptionType, validity...). */
  publicAttributes: Record<string, string>;
}

export interface VtuProviderAdapter {
  /** Matches service_providers.code. */
  readonly code: string;
  purchase(req: VtuPurchaseRequest): Promise<VtuResult>;
  requery(req: VtuPurchaseRequest): Promise<VtuResult>;
  /** Meter / smartcard lookup. Throws on provider errors; returns null when the number is invalid. */
  verifyCustomer?(input: {
    providerProductCode: string;
    identifier: string;
  }): Promise<CustomerVerification | null>;
  /** Products this provider currently offers (synced into the catalogue). */
  catalogue?(): Promise<CatalogueItem[]>;
  /** Prepaid balance held with the provider, kobo. */
  balance?(): Promise<bigint>;
  /**
   * Signed provider webhook. Returns null when the signature (or its age) is not valid. The event
   * only triggers a requery: outcomes always come from the provider's own lookup.
   */
  parseWebhook?(
    rawBody: Buffer,
    headers: Record<string, string | string[] | undefined>,
    body: unknown,
  ): VtuWebhookEvent | null;
}

export interface VtuWebhookEvent {
  /** Delivery id, used to store each delivery once. */
  eventId: string;
  eventType: string;
  /** Our request id (provider idempotency key) the event is about, if any. */
  requestId: string | null;
  /** The provider undid a transaction it had reported as successful. */
  reversal: boolean;
  /** What may be stored: no tokens, no customer identity. */
  redactedPayload: Record<string, unknown>;
}

export interface ValidationContext {
  product: {
    id: string;
    code: string;
    networkOrBiller: string | null;
    attributes: Record<string, unknown>;
    faceValueKobo: bigint | null;
  };
  /** Amount requested for variable-amount products, kobo. */
  amountKobo?: bigint;
  /** The ordering user's phone (E.164), used where the provider needs a contact number. */
  userPhone: string | null;
}

/** Per-service validation of customer-supplied beneficiary details. */
export interface ServiceFulfilmentSpec {
  serviceCode: string;
  /** Returns normalised attributes and a masked copy for display; throws AppError on invalid input. */
  validate(
    attributes: Record<string, unknown>,
    ctx: ValidationContext,
  ): Promise<{ attributes: Record<string, string>; beneficiary: Record<string, string> }>;
}

export const VTU_PROVIDERS = Symbol('VTU_PROVIDERS');

/**
 * Request ids start with the Africa/Lagos minute stamp YYYYMMDDHHmm (UTC+1, no DST). VTpass requires
 * it; it also makes ids sortable and readable in every provider portal.
 */
export function lagosRequestIdPrefix(at: Date): string {
  const d = new Date(at.getTime() + 3_600_000);
  const p = (n: number) => n.toString().padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}

/** Low-balance alerts for one provider are raised at most once per this window. */
export const LOW_BALANCE_ALERT_WINDOW_MS = 60 * 60_000;
