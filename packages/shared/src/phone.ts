/**
 * Nigerian mobile number handling.
 *
 * Network detection from prefixes is only a HINT: mobile number portability means a number
 * may have moved networks. Purchases always use the network the customer selects.
 */

export const NETWORKS = ['MTN', 'AIRTEL', 'GLO', 'NINEMOBILE'] as const;
export type Network = (typeof NETWORKS)[number];

export const NETWORK_LABELS: Record<Network, string> = {
  MTN: 'MTN',
  AIRTEL: 'Airtel',
  GLO: 'Glo',
  NINEMOBILE: '9mobile',
};

// Prefixes in national format (leading 0). Longer prefixes are checked first.
const PREFIXES: Record<Network, readonly string[]> = {
  MTN: [
    '07025',
    '07026',
    '0703',
    '0704',
    '0706',
    '0803',
    '0806',
    '0810',
    '0813',
    '0814',
    '0816',
    '0903',
    '0906',
    '0913',
    '0916',
  ],
  AIRTEL: ['0701', '0708', '0802', '0808', '0812', '0901', '0902', '0904', '0907', '0911', '0912'],
  GLO: ['0705', '0805', '0807', '0811', '0815', '0905', '0915'],
  NINEMOBILE: ['0809', '0817', '0818', '0908', '0909'],
};

const PREFIX_TABLE: ReadonlyArray<readonly [string, Network]> = (
  Object.entries(PREFIXES) as Array<[Network, readonly string[]]>
)
  .flatMap(([network, prefixes]) => prefixes.map((p) => [p, network] as const))
  .sort((a, b) => b[0].length - a[0].length);

// National significant number: 10 digits, mobile ranges start 70, 71, 80, 81, 90, 91.
const NSN_PATTERN = /^[789][01]\d{8}$/;

/**
 * Normalise to E.164 (+234XXXXXXXXXX). Accepts 0803..., 803..., 234803..., +234 803 ...
 * Returns null when the input is not a valid Nigerian mobile number.
 */
export function normalizeNigerianPhone(input: string): string | null {
  const digits = input.replace(/[\s\-().]/g, '');
  let nsn: string;
  if (/^\+234\d+$/.test(digits)) nsn = digits.slice(4);
  else if (/^234\d+$/.test(digits)) nsn = digits.slice(3);
  else if (/^0\d+$/.test(digits)) nsn = digits.slice(1);
  else if (/^\d+$/.test(digits)) nsn = digits;
  else return null;
  return NSN_PATTERN.test(nsn) ? `+234${nsn}` : null;
}

export function isValidNigerianPhone(input: string): boolean {
  return normalizeNigerianPhone(input) !== null;
}

/** E.164 -> national format, e.g. +2348031234567 -> 08031234567 (what VTU providers expect). */
export function toNationalFormat(e164: string): string {
  const normalized = normalizeNigerianPhone(e164);
  if (!normalized) throw new Error('Invalid Nigerian phone number');
  return `0${normalized.slice(4)}`;
}

/** Best-effort network hint from prefix. May be wrong for ported numbers. */
export function guessNetwork(input: string): Network | null {
  const normalized = normalizeNigerianPhone(input);
  if (!normalized) return null;
  const national = `0${normalized.slice(4)}`;
  return PREFIX_TABLE.find(([prefix]) => national.startsWith(prefix))?.[1] ?? null;
}

/** Mask for display in logs/messages: +2348031234567 -> +234803****567 */
export function maskPhone(input: string): string {
  const normalized = normalizeNigerianPhone(input) ?? input;
  if (normalized.length < 8) return '****';
  return `${normalized.slice(0, 7)}****${normalized.slice(-3)}`;
}
