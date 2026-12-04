/** Shapes from /admin/catalogue (services with products and provider routes). */

export interface Route {
  providerId: string;
  provider: string;
  providerProductCode: string;
  costKobo: string | null;
  costBps: number | null;
  priority: number;
  isActive: boolean;
}

export interface Product {
  id: string;
  code: string;
  name: string;
  isActive: boolean;
  networkOrBiller: string | null;
  faceValueKobo: string | null;
  minAmountKobo: string | null;
  maxAmountKobo: string | null;
  routes: Route[];
}

export interface Service {
  id: string;
  code: string;
  name: string;
  kind: string;
  isActive: boolean;
  category: string;
  products: Product[];
}

export interface Provider {
  id: string;
  code: string;
  name: string;
  status: string;
  capabilities: Record<string, boolean>;
  lastBalanceKobo: string | null;
  balanceCheckedAt: string | null;
  lowBalanceThresholdKobo: string | null;
}

export interface FloatReport {
  providerId: string;
  code: string;
  reportedBalanceKobo: string | null;
  balanceCheckedAt: string | null;
  lowBalanceThresholdKobo: string | null;
  ledgerBalanceKobo: string;
  differenceKobo: string | null;
}

export interface PricingRow {
  id: string;
  audience: 'CUSTOMER' | 'AGENT';
  agentTier: string | null;
  mode: 'FIXED' | 'DISCOUNT_BPS' | 'MARKUP_BPS';
  priceKobo: string | null;
  bps: number | null;
  feeKobo: string;
  effectiveFrom: string;
  effectiveTo: string | null;
}

/** Basis points as a percentage for display: 150 → "1.5%". */
export function bpsText(bps: number | null): string {
  return bps === null ? '—' : `${(bps / 100).toFixed(2).replace(/\.?0+$/, '')}%`;
}
