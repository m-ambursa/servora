'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { useRef } from 'react';
import { api, newIdempotencyKey } from './api';
import type { Order, Product, Quote, ServiceSummary, Verification } from './types';

export function useServices() {
  return useQuery({
    queryKey: ['services'],
    queryFn: () =>
      api<{ categories: Array<{ code: string; name: string; services: ServiceSummary[] }> }>(
        '/services',
      ),
    staleTime: 5 * 60_000,
  });
}

/** Products (with customer prices) for a service code such as "AIRTIME". */
export function useProducts(serviceCode: string) {
  const services = useServices();
  const service = services.data?.categories
    .flatMap((c) => c.services)
    .find((s) => s.code === serviceCode);
  const products = useQuery({
    queryKey: ['products', service?.id],
    queryFn: () => api<{ products: Product[] }>(`/services/${service!.id}/products`),
    enabled: Boolean(service),
    staleTime: 60_000,
  });
  return {
    service,
    products: products.data?.products ?? [],
    isLoading: services.isLoading || (Boolean(service) && products.isLoading),
    isError: services.isError || products.isError,
    unavailable: services.isSuccess && !service,
    refetch: () => void (service ? products.refetch() : services.refetch()),
  };
}

export function useQuote(productId: string | undefined, amountKobo: string | undefined | null) {
  return useQuery({
    queryKey: ['quote', productId, amountKobo],
    queryFn: () =>
      api<Quote>('/orders/quote', {
        method: 'POST',
        body: { productId, ...(amountKobo ? { amountKobo } : {}) },
      }),
    enabled: Boolean(productId) && amountKobo !== null,
    staleTime: 30_000,
  });
}

export function useVerifyCustomer() {
  return useMutation({
    mutationFn: (input: { productId: string; identifier: string }) =>
      api<Verification>('/services/verify-customer', { method: 'POST', body: input }),
  });
}

/**
 * Creates an order. The idempotency key is kept for identical retries (double taps, network
 * errors) and renewed whenever the order details change.
 */
export function useCreateOrder() {
  const last = useRef<{ fingerprint: string; key: string } | null>(null);
  return useMutation({
    mutationFn: (input: {
      productId: string;
      amountKobo?: string;
      attributes: Record<string, string>;
    }) => {
      const fingerprint = JSON.stringify(input);
      if (last.current?.fingerprint !== fingerprint)
        last.current = { fingerprint, key: newIdempotencyKey() };
      return api<Order>('/orders', {
        method: 'POST',
        body: { ...input, channel: 'WEB' },
        idempotencyKey: last.current.key,
      });
    },
  });
}
