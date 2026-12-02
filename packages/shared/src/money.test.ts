import { describe, expect, it } from 'vitest';
import {
  applyBps,
  divide,
  formatNaira,
  MoneyError,
  nairaToKobo,
  parseKobo,
  sumKobo,
} from './money.js';

describe('nairaToKobo', () => {
  it.each([
    ['0', 0n],
    ['1', 100n],
    ['1500', 150_000n],
    ['1,500', 150_000n],
    ['1,500.5', 150_050n],
    ['1500.05', 150_005n],
    ['  20.00 ', 2_000n],
    ['1,000,000.99', 100_000_099n],
  ])('parses %s', (input, expected) => {
    expect(nairaToKobo(input)).toBe(expected);
  });

  it.each(['', '-1', '1.234', 'abc', '1,50', '1e3', '.5', '1.', 'NaN', '1,5000'])(
    'rejects %s',
    (input) => {
      expect(() => nairaToKobo(input)).toThrow(MoneyError);
    },
  );

  it('handles amounts beyond Number.MAX_SAFE_INTEGER kobo without precision loss', () => {
    expect(nairaToKobo('900719925474099.99')).toBe(90071992547409999n);
  });
});

describe('parseKobo', () => {
  it('accepts canonical non-negative integers', () => {
    expect(parseKobo('0')).toBe(0n);
    expect(parseKobo('150000')).toBe(150_000n);
  });
  it.each(['-1', '01', '1.0', '', ' 1', '1e2'])('rejects %s', (input) => {
    expect(() => parseKobo(input)).toThrow(MoneyError);
  });
});

describe('formatNaira', () => {
  it('formats with grouping and two decimals', () => {
    expect(formatNaira(150_050n)).toBe('₦1,500.50');
    expect(formatNaira(5n)).toBe('₦0.05');
    expect(formatNaira(0n)).toBe('₦0.00');
    expect(formatNaira(-123_456_789n)).toBe('-₦1,234,567.89');
    expect(formatNaira(100n, { symbol: false })).toBe('1.00');
  });
});

describe('divide', () => {
  it('rounds half up (away from zero)', () => {
    expect(divide(5n, 2n)).toBe(3n);
    expect(divide(-5n, 2n)).toBe(-3n);
    expect(divide(4n, 3n)).toBe(1n);
    expect(divide(-4n, 3n)).toBe(-1n);
  });
  it('supports floor and ceil', () => {
    expect(divide(5n, 2n, 'FLOOR')).toBe(2n);
    expect(divide(-5n, 2n, 'FLOOR')).toBe(-3n);
    expect(divide(5n, 2n, 'CEIL')).toBe(3n);
    expect(divide(-5n, 2n, 'CEIL')).toBe(-2n);
  });
  it('rejects division by zero', () => {
    expect(() => divide(1n, 0n)).toThrow(MoneyError);
  });
});

describe('applyBps', () => {
  it('computes percentages in basis points', () => {
    expect(applyBps(100_000n, 250)).toBe(2_500n); // 2.5% of ₦1,000
    expect(applyBps(333n, 150)).toBe(5n); // 4.995 -> 5
    expect(applyBps(333n, 150, 'FLOOR')).toBe(4n);
    expect(applyBps(100n, 10_000)).toBe(100n);
  });
  it('rejects non-integer bps', () => {
    expect(() => applyBps(100n, 1.5)).toThrow(MoneyError);
  });
});

describe('sumKobo', () => {
  it('sums bigints', () => {
    expect(sumKobo([1n, 2n, 3n])).toBe(6n);
    expect(sumKobo([])).toBe(0n);
  });
});
