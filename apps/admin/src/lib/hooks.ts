'use client';

import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { type Paginated, api } from './api';

type Query = Record<string, string | number | undefined>;

/** A paginated admin list. The key starts with the path, so actions can refresh it by prefix. */
export function useList<T>(path: string, query: Query = {}, enabled = true) {
  return useQuery({
    queryKey: [path, query],
    queryFn: () => api<Paginated<T>>(path, { query: { pageSize: 25, ...query } }),
    placeholderData: keepPreviousData,
    enabled,
  });
}

export function useGet<T>(path: string, query: Query = {}, enabled = true, refetchMs?: number) {
  return useQuery({
    queryKey: [path, query],
    queryFn: () => api<T>(path, { query }),
    enabled,
    ...(refetchMs ? { refetchInterval: refetchMs } : {}),
  });
}
