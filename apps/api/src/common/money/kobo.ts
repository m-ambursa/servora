/** API wire format for money: integer kobo as a decimal string (ADR-0003). */
export function kobo(value: bigint): string;
export function kobo(value: bigint | null | undefined): string | null;
export function kobo(value: bigint | null | undefined): string | null {
  return value === null || value === undefined ? null : value.toString();
}
