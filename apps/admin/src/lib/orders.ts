export interface AdminOrder {
  id: string;
  orderNumber: string;
  status: string;
  service: string;
  channel: string;
  paymentMethod: string | null;
  subtotalKobo: string;
  feeKobo: string;
  totalKobo: string;
  beneficiary: Record<string, string>;
  failureReason: string | null;
  paidAt: string | null;
  completedAt: string | null;
  createdAt: string;
  userId: string;
}

export function beneficiaryText(b: Record<string, unknown> | null | undefined): string {
  if (!b) return '—';
  const v = Object.values(b).filter((x) => typeof x === 'string' && x);
  return v.length ? v.join(' · ') : '—';
}

export interface AdminOrderDetail extends Omit<AdminOrder, 'items'> {
  items: Array<{
    productId: string;
    unitPriceKobo: string;
    unitCostKobo: string | null;
    faceValueKobo: string;
    pricingSnapshot: unknown;
    attributes: Record<string, unknown>;
  }>;
  history: Array<{
    from: string | null;
    to: string;
    reason: string | null;
    actorId: string | null;
    at: string;
  }>;
  payments: Array<{
    id: string;
    reference: string;
    gateway: string;
    status: string;
    expectedKobo: string;
    paidKobo: string | null;
    failureReason: string | null;
    verifiedAt: string | null;
    createdAt: string;
  }>;
  providerTransactions: Array<{
    id: string;
    provider: string;
    attemptNo: number;
    requestId: string;
    providerReference: string | null;
    status: string;
    requeryCount: number;
    latencyMs: number | null;
    createdAt: string;
  }>;
  refunds: Array<{
    id: string;
    amountKobo: string;
    destination: string;
    source: string;
    status: string;
    reason: string;
    createdAt: string;
  }>;
}
