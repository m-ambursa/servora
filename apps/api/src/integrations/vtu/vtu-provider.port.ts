/**
 * Port for VTU / bills aggregators (ADR-0006). Adapters (Phase 3) translate provider responses
 * into these outcomes. The pipeline relies on the following contract:
 *
 * - `SUCCESS` / `FAILED` only when the provider has *definitively* said so.
 * - `PENDING` when the provider accepted the request but has not finished.
 * - THROW on timeouts, network errors, 5xx or unparseable responses: the outcome is unknown and
 *   the pipeline will requery with the same `requestId`. It never re-purchases blindly.
 */
export type VtuOutcome = 'SUCCESS' | 'FAILED' | 'PENDING';

export interface VtuPurchaseRequest {
  /** Our idempotent request id; identical across requeries of one attempt. */
  requestId: string;
  providerProductCode: string;
  serviceCode: string;
  faceValueKobo: bigint;
  /** Validated beneficiary details (phone, meter number, smartcard...). */
  attributes: Record<string, string>;
}

export interface VtuResult {
  outcome: VtuOutcome;
  providerReference?: string;
  /** Electricity token, PIN etc. Stored encrypted. */
  token?: string;
  message?: string;
  /** Provider response with secrets and PII removed, kept for disputes. */
  redactedResponse?: Record<string, unknown>;
}

export interface VtuProviderAdapter {
  /** Matches service_providers.code. */
  readonly code: string;
  purchase(req: VtuPurchaseRequest): Promise<VtuResult>;
  requery(req: VtuPurchaseRequest): Promise<VtuResult>;
}

/** Per-service validation of customer-supplied beneficiary details. */
export interface ServiceFulfilmentSpec {
  serviceCode: string;
  /** Returns normalised attributes and a masked copy for display; throws AppError on invalid input. */
  validate(
    attributes: Record<string, unknown>,
    product: { code: string; networkOrBiller: string | null },
  ): { attributes: Record<string, string>; beneficiary: Record<string, string> };
}
