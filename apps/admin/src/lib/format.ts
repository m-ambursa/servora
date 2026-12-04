import { formatNaira, toNationalFormat } from '@servora/shared';

export type Tone = 'neutral' | 'success' | 'warning' | 'danger' | 'info';

/** Kobo string (from the API) → "₦1,000.00". Money stays integer end to end. */
export function naira(kobo: string | bigint | null | undefined): string {
  if (kobo === null || kobo === undefined || kobo === '') return '—';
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

export function day(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Intl.DateTimeFormat('en-NG', { dateStyle: 'medium', timeZone: 'Africa/Lagos' }).format(
    new Date(iso.length === 10 ? `${iso}T12:00:00Z` : iso),
  );
}

export function phoneDisplay(e164: string | null | undefined): string {
  if (!e164) return '—';
  try {
    return toNationalFormat(e164);
  } catch {
    return e164;
  }
}

/** `SOME_STATUS` → "Some status". */
export function humanize(code: string | null | undefined): string {
  if (!code) return '—';
  const s = code.replaceAll('_', ' ').toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const TONES: Record<string, Tone> = {
  SUCCESS: 'success',
  ACTIVE: 'success',
  APPROVED: 'success',
  COMPLETED: 'success',
  CREDITED: 'success',
  EXECUTED: 'success',
  RESOLVED: 'success',
  CLEAN: 'success',
  PAID: 'info',
  PROCESSING: 'info',
  SUBMITTED: 'info',
  IN_PROGRESS: 'info',
  ASSIGNED: 'info',
  UNDER_REVIEW: 'info',
  SUBMITTED_TO_AUTHORITY: 'info',
  OPEN: 'info',
  PENDING: 'warning',
  PENDING_PAYMENT: 'warning',
  PENDING_APPROVAL: 'warning',
  PENDING_VERIFICATION: 'warning',
  PENDING_CUSTOMER: 'warning',
  AWAITING_CUSTOMER_INFO: 'warning',
  REQUIRES_REVIEW: 'warning',
  REFUND_PENDING: 'warning',
  ESCALATED: 'warning',
  UNKNOWN: 'warning',
  FAILED: 'danger',
  REJECTED: 'danger',
  SUSPENDED: 'danger',
  DENIED: 'danger',
  FAILURE: 'danger',
  REVERSED: 'neutral',
  REFUNDED: 'neutral',
  CANCELLED: 'neutral',
  CLOSED: 'neutral',
  EXPIRED: 'neutral',
  DISABLED: 'neutral',
  LOW_FLOAT: 'danger',
};

export function toneFor(status: string | null | undefined): Tone {
  return (status && TONES[status]) || 'neutral';
}

/** Whole or decimal naira text → kobo string, or null when invalid (max 2 decimals). */
export function nairaToKobo(value: string): string | null {
  const v = value.replace(/[₦,\s]/g, '');
  const m = /^(-?)(\d{1,10})(?:\.(\d{1,2}))?$/.exec(v);
  if (!m) return null;
  const k = BigInt(m[2]!) * 100n + BigInt((m[3] ?? '0').padEnd(2, '0'));
  return (m[1] ? -k : k).toString();
}

/** Today in Lagos as YYYY-MM-DD. */
export function lagosToday(): string {
  return new Date(Date.now() + 3_600_000).toISOString().slice(0, 10);
}

export function lagosDaysAgo(n: number): string {
  return new Date(Date.now() + 3_600_000 - n * 86_400_000).toISOString().slice(0, 10);
}

/** Kobo string → plain naira text for an input field ("150050" → "1500.50"), without floats. */
export function koboToNairaInput(k: string | null | undefined): string | undefined {
  if (!k || !/^-?\d+$/.test(k)) return undefined;
  const neg = k.startsWith('-');
  const digits = (neg ? k.slice(1) : k).padStart(3, '0');
  const naira = digits.slice(0, -2).replace(/^0+(?=\d)/, '');
  const kobo = digits.slice(-2);
  return `${neg ? '-' : ''}${naira}${kobo === '00' ? '' : `.${kobo}`}`;
}
