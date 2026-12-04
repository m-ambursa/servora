'use client';

import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useMemo } from 'react';

/**
 * List filters kept in the URL, so a filtered view can be reloaded, shared and navigated back
 * to. Changing any filter other than `page` goes back to page 1.
 */
export function useFilters<K extends string>(
  keys: readonly K[],
  defaults: Partial<Record<K, string>> = {},
) {
  const params = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();
  const values = useMemo(() => {
    const v = {} as Record<K | 'page', string>;
    for (const k of keys) v[k] = params.get(k) ?? defaults[k] ?? '';
    v.page = params.get('page') ?? '1';
    return v;
  }, [params]);
  const set = useCallback(
    (patch: Partial<Record<K | 'page', string>>) => {
      const next = new URLSearchParams(params.toString());
      for (const [k, v] of Object.entries(patch) as Array<[string, string | undefined]>) {
        if (v) next.set(k, v);
        else next.delete(k);
      }
      if (!('page' in patch)) next.delete('page');
      const qs = next.toString();
      router.replace(qs ? `${pathname}?${qs}` : pathname, { scroll: false });
    },
    [params, pathname, router],
  );
  return { values, set, page: Math.max(1, Number(values.page) || 1) };
}
