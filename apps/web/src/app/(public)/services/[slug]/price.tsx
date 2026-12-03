'use client';

import type { ServiceRequestType } from '@servora/shared';
import { naira } from '@/lib/format';
import { useRequestCatalogue } from '@/lib/requests';

/** Current customer price, fetched live so it always matches checkout. */
export function ServicePrice({ type }: { type: ServiceRequestType }) {
  const q = useRequestCatalogue();
  const entry = q.data?.types.find((t) => t.type === type);
  if (!entry) return null;
  if (!entry.available)
    return (
      <span className="rounded-full bg-surface-muted px-3 py-1 text-sm font-medium text-muted-foreground">
        Not available yet
      </span>
    );
  const min = entry.options.reduce<bigint | null>(
    (m, o) => (m === null || BigInt(o.totalKobo) < m ? BigInt(o.totalKobo) : m),
    null,
  );
  return (
    <span className="rounded-full bg-primary-soft px-3 py-1 text-sm font-semibold text-primary-soft-foreground">
      {entry.options.length > 1 ? 'From ' : ''}
      {naira(min)}
    </span>
  );
}
