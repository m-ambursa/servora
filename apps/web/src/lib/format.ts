import { formatNaira, toNationalFormat } from '@servora/shared';
import type { OrderStatus } from './types';

/** Kobo string (from the API) → "₦1,000.00". Money stays integer end to end. */
export function naira(kobo: string | bigint | null | undefined): string {
  if (kobo === null || kobo === undefined) return '—';
  return formatNaira(typeof kobo === 'bigint' ? kobo : BigInt(kobo));
}

export function dateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-NG', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'Africa/Lagos',
  }).format(new Date(iso));
}

export function phoneDisplay(e164: string | null | undefined): string {
  if (!e164) return '—';
  try {
    return toNationalFormat(e164);
  } catch {
    return e164;
  }
}

export const STATUS_TEXT: Record<OrderStatus, string> = {
  PENDING_PAYMENT: 'Awaiting payment',
  PAID: 'Paid',
  PROCESSING: 'Processing',
  SUCCESS: 'Successful',
  FAILED: 'Failed',
  REFUND_PENDING: 'Refund pending',
  REFUNDED: 'Refunded',
  CANCELLED: 'Cancelled',
  REQUIRES_REVIEW: 'Under review',
};

export const STATUS_TONE: Record<
  OrderStatus,
  'neutral' | 'success' | 'warning' | 'danger' | 'info'
> = {
  PENDING_PAYMENT: 'warning',
  PAID: 'info',
  PROCESSING: 'info',
  SUCCESS: 'success',
  FAILED: 'danger',
  REFUND_PENDING: 'warning',
  REFUNDED: 'neutral',
  CANCELLED: 'neutral',
  REQUIRES_REVIEW: 'warning',
};

export const TERMINAL: ReadonlySet<OrderStatus> = new Set([
  'SUCCESS',
  'FAILED',
  'REFUNDED',
  'CANCELLED',
]);

export const NETWORK_LABEL: Record<string, string> = {
  MTN: 'MTN',
  AIRTEL: 'Airtel',
  GLO: 'Glo',
  '9MOBILE': '9mobile',
};

export const BILLER_LABEL: Record<string, string> = {
  DSTV: 'DStv',
  GOTV: 'GOtv',
  STARTIMES: 'StarTimes',
  IKEDC: 'Ikeja Electric',
  EKEDC: 'Eko Electric',
  AEDC: 'Abuja Electric',
  IBEDC: 'Ibadan Electric',
  KEDCO: 'Kano Electric',
  PHED: 'Port Harcourt Electric',
  JED: 'Jos Electric',
  KAEDCO: 'Kaduna Electric',
  EEDC: 'Enugu Electric',
  BEDC: 'Benin Electric',
  ABA: 'Aba Power',
  YEDC: 'Yola Electric',
};

/** Whole-naira text input → kobo string, or null when invalid. */
export function nairaInputToKobo(value: string): string | null {
  const v = value.replace(/[₦,\s]/g, '');
  if (!/^\d{1,9}$/.test(v)) return null;
  return (BigInt(v) * 100n).toString();
}
