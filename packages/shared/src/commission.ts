import { BPS_DENOMINATOR } from './money.js';

export const AGENT_TIERS = ['BRONZE', 'SILVER', 'GOLD', 'PLATINUM'] as const;
export type AgentTier = (typeof AGENT_TIERS)[number];

export const COMMISSION_KINDS = ['SALE', 'REFERRAL'] as const;
export type CommissionKind = (typeof COMMISSION_KINDS)[number];

/** The parts of a commission rule the calculation needs. Money is integer kobo. */
export interface CommissionRuleLike {
  id: string;
  serviceId: string;
  productId: string | null;
  agentTier: string | null;
  kind: CommissionKind;
  bps: number | null;
  flatKobo: bigint | null;
  capKobo: bigint | null;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}

export interface CommissionTarget {
  kind: CommissionKind;
  serviceId: string;
  productId: string;
  agentTier: string;
  /** The moment the sale was priced (order creation): rules are applied as they stood then. */
  at: Date;
}

/** Higher wins: product + tier, product, service + tier, service. */
export function ruleSpecificity(rule: Pick<CommissionRuleLike, 'productId' | 'agentTier'>): number {
  return (rule.productId ? 2 : 0) + (rule.agentTier ? 1 : 0);
}

export function ruleApplies(rule: CommissionRuleLike, t: CommissionTarget): boolean {
  return (
    rule.kind === t.kind &&
    rule.serviceId === t.serviceId &&
    (rule.productId === null || rule.productId === t.productId) &&
    (rule.agentTier === null || rule.agentTier === t.agentTier) &&
    rule.effectiveFrom.getTime() <= t.at.getTime() &&
    (rule.effectiveTo === null || rule.effectiveTo.getTime() > t.at.getTime())
  );
}

/**
 * The single rule that applies: the most specific one, and among equally specific rules the one
 * that took effect last (a newer rule replaces an older one without editing it). Ties on both are
 * broken by id so the answer never depends on query order.
 */
export function pickCommissionRule<R extends CommissionRuleLike>(
  rules: readonly R[],
  target: CommissionTarget,
): R | null {
  let best: R | null = null;
  for (const r of rules) {
    if (!ruleApplies(r, target)) continue;
    if (!best) {
      best = r;
      continue;
    }
    const d = ruleSpecificity(r) - ruleSpecificity(best);
    const t = r.effectiveFrom.getTime() - best.effectiveFrom.getTime();
    if (d > 0 || (d === 0 && (t > 0 || (t === 0 && r.id > best.id)))) best = r;
  }
  return best;
}

/**
 * flat + base × bps / 10 000 (rounded down: never pay more than the rule says), then capped.
 * Returns 0 when nothing is due.
 */
export function computeCommission(
  rule: Pick<CommissionRuleLike, 'bps' | 'flatKobo' | 'capKobo'>,
  baseKobo: bigint,
): bigint {
  if (baseKobo <= 0n) return 0n;
  const pct = rule.bps ? (baseKobo * BigInt(rule.bps)) / BPS_DENOMINATOR : 0n;
  let amount = (rule.flatKobo ?? 0n) + pct;
  if (rule.capKobo !== null && amount > rule.capKobo) amount = rule.capKobo;
  return amount > 0n ? amount : 0n;
}
