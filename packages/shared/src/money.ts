/**
 * Money utilities. All amounts are integer kobo (1 NGN = 100 kobo) held as `bigint`.
 * Never use `number` arithmetic on money. See docs/architecture/adr/0003-money-representation.md.
 */

export type Kobo = bigint;

export const KOBO_PER_NAIRA = 100n;
export const BPS_DENOMINATOR = 10_000n;

export type Rounding = 'HALF_UP' | 'FLOOR' | 'CEIL';

export class MoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoneyError';
  }
}

const NAIRA_PATTERN = /^(\d{1,3}(,\d{3})+|\d+)(\.\d{1,2})?$/;
const KOBO_PATTERN = /^(0|[1-9]\d*)$/;

/** Parse a user-entered naira amount ("1,500", "1500.5", "1500.50") into kobo. Rejects negatives and >2 decimals. */
export function nairaToKobo(input: string): Kobo {
  const value = input.trim();
  if (!NAIRA_PATTERN.test(value)) {
    throw new MoneyError(`Invalid naira amount: "${input}"`);
  }
  const [whole = '0', fraction = ''] = value.replaceAll(',', '').split('.');
  return BigInt(whole) * KOBO_PER_NAIRA + BigInt(fraction.padEnd(2, '0'));
}

/** Parse a non-negative kobo amount transported as a decimal string (API wire format). */
export function parseKobo(input: string): Kobo {
  if (!KOBO_PATTERN.test(input)) {
    throw new MoneyError(`Invalid kobo amount: "${input}"`);
  }
  return BigInt(input);
}

/** Serialise kobo for the API wire format. */
export function koboToString(amount: Kobo): string {
  return amount.toString();
}

/** Format kobo as a display string, e.g. 150050n -> "₦1,500.50". */
export function formatNaira(amount: Kobo, opts: { symbol?: boolean } = {}): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const whole = (abs / KOBO_PER_NAIRA).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  const fraction = (abs % KOBO_PER_NAIRA).toString().padStart(2, '0');
  const symbol = opts.symbol === false ? '' : '₦';
  return `${negative ? '-' : ''}${symbol}${whole}.${fraction}`;
}

/** Integer division with explicit rounding. Half-up rounds halves away from zero. */
export function divide(
  numerator: bigint,
  denominator: bigint,
  rounding: Rounding = 'HALF_UP',
): bigint {
  if (denominator === 0n) throw new MoneyError('Division by zero');
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  const quotient = numerator / denominator; // truncates toward zero
  const remainder = numerator % denominator;
  if (remainder === 0n) return quotient;
  switch (rounding) {
    case 'FLOOR':
      return numerator < 0n ? quotient - 1n : quotient;
    case 'CEIL':
      return numerator > 0n ? quotient + 1n : quotient;
    case 'HALF_UP': {
      const twiceRemainder = (remainder < 0n ? -remainder : remainder) * 2n;
      if (twiceRemainder >= denominator) return numerator < 0n ? quotient - 1n : quotient + 1n;
      return quotient;
    }
  }
}

/** Apply basis points (1 bps = 0.01%) to an amount, rounding once at the end. */
export function applyBps(amount: Kobo, bps: bigint | number, rounding: Rounding = 'HALF_UP'): Kobo {
  const b = typeof bps === 'number' ? toBigIntStrict(bps) : bps;
  return divide(amount * b, BPS_DENOMINATOR, rounding);
}

export function sumKobo(amounts: Iterable<Kobo>): Kobo {
  let total = 0n;
  for (const a of amounts) total += a;
  return total;
}

export function minKobo(a: Kobo, b: Kobo): Kobo {
  return a < b ? a : b;
}

export function maxKobo(a: Kobo, b: Kobo): Kobo {
  return a > b ? a : b;
}

function toBigIntStrict(n: number): bigint {
  if (!Number.isSafeInteger(n)) throw new MoneyError(`Expected a safe integer, got ${n}`);
  return BigInt(n);
}
