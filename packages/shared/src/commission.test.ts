import { describe, expect, it } from 'vitest';
import { type CommissionRuleLike, computeCommission, pickCommissionRule } from './commission.js';
import { commissionRuleSchema } from './schemas/commercial.js';

const SERVICE = 'svc-airtime';
const PRODUCT = 'prod-mtn';
const JAN = new Date('2027-01-01T00:00:00Z');
const FEB = new Date('2027-02-01T00:00:00Z');
const MAR = new Date('2027-03-01T00:00:00Z');

let n = 0;
function rule(over: Partial<CommissionRuleLike> = {}): CommissionRuleLike {
  return {
    id: `r${(++n).toString().padStart(3, '0')}`,
    serviceId: SERVICE,
    productId: null,
    agentTier: null,
    kind: 'SALE',
    bps: 100,
    flatKobo: null,
    capKobo: null,
    effectiveFrom: JAN,
    effectiveTo: null,
    ...over,
  };
}
const target = (over: Partial<Parameters<typeof pickCommissionRule>[1]> = {}) => ({
  kind: 'SALE' as const,
  serviceId: SERVICE,
  productId: PRODUCT,
  agentTier: 'SILVER',
  at: new Date('2027-02-15T12:00:00Z'),
  ...over,
});

describe('computeCommission', () => {
  it('percentage in basis points, rounded down', () => {
    // 1.5% of ₦1,000.99 = 1501.485 kobo → 1501.
    expect(computeCommission({ bps: 150, flatKobo: null, capKobo: null }, 100_099n)).toBe(1_501n);
  });

  it('flat amount, and flat plus percentage', () => {
    expect(computeCommission({ bps: null, flatKobo: 5_000n, capKobo: null }, 100_000n)).toBe(
      5_000n,
    );
    expect(computeCommission({ bps: 100, flatKobo: 5_000n, capKobo: null }, 100_000n)).toBe(6_000n);
  });

  it('caps the total', () => {
    expect(computeCommission({ bps: 500, flatKobo: 1_000n, capKobo: 20_000n }, 1_000_000n)).toBe(
      20_000n,
    );
    expect(computeCommission({ bps: 500, flatKobo: null, capKobo: 20_000n }, 100_000n)).toBe(
      5_000n,
    );
  });

  it('nothing on a zero sale or a zero rule', () => {
    expect(computeCommission({ bps: 100, flatKobo: null, capKobo: null }, 0n)).toBe(0n);
    expect(computeCommission({ bps: 0, flatKobo: 0n, capKobo: null }, 100_000n)).toBe(0n);
    expect(computeCommission({ bps: 1, flatKobo: null, capKobo: null }, 99n)).toBe(0n);
  });

  it('stays exact on very large amounts (bigint)', () => {
    expect(
      computeCommission({ bps: 33, flatKobo: null, capKobo: null }, 9_007_199_254_740_993n),
    ).toBe(29_723_757_540_645n);
  });
});

describe('pickCommissionRule', () => {
  it('product + tier beats product, which beats tier, which beats service-wide', () => {
    const service = rule();
    const tier = rule({ agentTier: 'SILVER' });
    const product = rule({ productId: PRODUCT });
    const both = rule({ productId: PRODUCT, agentTier: 'SILVER' });
    expect(pickCommissionRule([service, tier, product, both], target())).toBe(both);
    expect(pickCommissionRule([service, tier, product], target())).toBe(product);
    expect(pickCommissionRule([service, tier], target())).toBe(tier);
    expect(pickCommissionRule([service], target())).toBe(service);
  });

  it('a tier override applies only to that tier', () => {
    const gold = rule({ agentTier: 'GOLD', bps: 300 });
    const base = rule();
    expect(pickCommissionRule([gold, base], target({ agentTier: 'SILVER' }))).toBe(base);
    expect(pickCommissionRule([gold, base], target({ agentTier: 'GOLD' }))).toBe(gold);
  });

  it('respects effective dates: start inclusive, end exclusive, applied at sale time', () => {
    const old = rule({ effectiveFrom: JAN, effectiveTo: FEB });
    const current = rule({ effectiveFrom: FEB });
    expect(
      pickCommissionRule([old, current], target({ at: new Date('2027-01-31T23:59:59Z') })),
    ).toBe(old);
    expect(pickCommissionRule([old, current], target({ at: FEB }))).toBe(current);
    const future = rule({ effectiveFrom: MAR });
    expect(pickCommissionRule([future], target())).toBeNull();
  });

  it('among equally specific rules the newest in effect wins', () => {
    const jan = rule({ effectiveFrom: JAN, bps: 100 });
    const feb = rule({ effectiveFrom: FEB, bps: 200 });
    expect(pickCommissionRule([feb, jan], target())).toBe(feb);
  });

  it('kind, service and product must match', () => {
    expect(pickCommissionRule([rule({ kind: 'REFERRAL' })], target())).toBeNull();
    expect(pickCommissionRule([rule({ serviceId: 'svc-data' })], target())).toBeNull();
    expect(pickCommissionRule([rule({ productId: 'prod-glo' })], target())).toBeNull();
  });
});

describe('commission rule input', () => {
  const base = { serviceId: '0190f5a0-0000-7000-8000-000000000001', kind: 'SALE' };
  it('needs a non-zero percentage or flat amount, within bounds', () => {
    expect(commissionRuleSchema.safeParse({ ...base, bps: 150 }).success).toBe(true);
    expect(commissionRuleSchema.safeParse({ ...base, flatKobo: '5000' }).success).toBe(true);
    expect(commissionRuleSchema.safeParse(base).success).toBe(false);
    expect(commissionRuleSchema.safeParse({ ...base, bps: 0 }).success).toBe(false);
    expect(commissionRuleSchema.safeParse({ ...base, bps: 10_001 }).success).toBe(false);
    expect(commissionRuleSchema.safeParse({ ...base, flatKobo: '-1' }).success).toBe(false);
    expect(commissionRuleSchema.safeParse({ ...base, bps: 10, capKobo: '0' }).success).toBe(false);
  });

  it('the end date must follow the start date', () => {
    expect(
      commissionRuleSchema.safeParse({
        ...base,
        bps: 10,
        effectiveFrom: '2027-02-01T00:00:00Z',
        effectiveTo: '2027-01-01T00:00:00Z',
      }).success,
    ).toBe(false);
  });
});
