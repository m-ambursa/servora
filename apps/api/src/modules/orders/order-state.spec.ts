import { describe, expect, it } from 'vitest';
import { ORDER_STATUSES } from '@servora/shared';
import { routeCost } from '../catalogue/pricing.service.js';
import { ORDER_TRANSITIONS } from './order-state.js';

describe('order state machine', () => {
  it('covers every status and has terminal REFUNDED/CANCELLED', () => {
    expect(Object.keys(ORDER_TRANSITIONS).sort()).toEqual([...ORDER_STATUSES].sort());
    expect(ORDER_TRANSITIONS.REFUNDED).toEqual([]);
    expect(ORDER_TRANSITIONS.CANCELLED).toEqual([]);
  });
  it('never allows going back to awaiting payment or skipping payment', () => {
    for (const targets of Object.values(ORDER_TRANSITIONS))
      expect(targets).not.toContain('PENDING_PAYMENT');
    expect(ORDER_TRANSITIONS.PENDING_PAYMENT).not.toContain('PROCESSING');
    expect(ORDER_TRANSITIONS.PENDING_PAYMENT).not.toContain('SUCCESS');
  });
});

describe('routeCost', () => {
  it("uses fixed cost, else bps discount off face value (rounded in the platform's favour)", () => {
    expect(routeCost({ costKobo: 98_000n, costBps: null }, 100_000n)).toBe(98_000n);
    expect(routeCost({ costKobo: null, costBps: 300 }, 100_000n)).toBe(97_000n);
    expect(routeCost({ costKobo: null, costBps: 333 }, 1_001n)).toBe(968n);
  });
});
