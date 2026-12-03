'use client';

import { useQuery } from '@tanstack/react-query';
import { Briefcase, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Button, Card, EmptyState, Skeleton } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { RequestStatusBadge } from '@/components/request-bits';
import { type Paginated, api, errorMessage } from '@/lib/api';
import { dateTime, naira } from '@/lib/format';
import { slugForType, useRequestCatalogue } from '@/lib/requests';
import type { RequestSummary } from '@/lib/types';

function StartList() {
  const catalogue = useRequestCatalogue();
  if (catalogue.isLoading) return <Skeleton className="h-40" />;
  if (!catalogue.data) return null;
  return (
    <ul className="grid gap-3 sm:grid-cols-2">
      {catalogue.data.types.map((t) => {
        const from = t.options.reduce<bigint | null>(
          (min, o) => (min === null || BigInt(o.totalKobo) < min ? BigInt(o.totalKobo) : min),
          null,
        );
        return (
          <li key={t.type}>
            {t.available ? (
              <Link
                href={`/requests/new/${slugForType(t.type)}`}
                className="flex h-full items-center justify-between gap-3 rounded-card border border-border bg-surface p-4 hover:border-primary"
              >
                <span>
                  <span className="block font-semibold">{t.title}</span>
                  <span className="block text-sm text-muted-foreground">
                    {from !== null ? `From ${naira(from)} · ` : ''}
                    {t.typicalDuration}
                  </span>
                </span>
                <ChevronRight
                  className="size-5 shrink-0 text-muted-foreground"
                  aria-hidden="true"
                />
              </Link>
            ) : (
              <div className="h-full rounded-card border border-dashed border-border p-4 text-muted-foreground">
                <span className="block font-semibold">{t.title}</span>
                <span className="block text-sm">Not available yet</span>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default function RequestsPage() {
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ['requests', page],
    queryFn: () =>
      api<Paginated<RequestSummary>>('/service-requests', { query: { page, pageSize: 20 } }),
    placeholderData: (prev) => prev,
  });
  return (
    <>
      <PageHeader
        title="Business services"
        description="CAC registration, NIN assistance and affidavits, handled by licensed partners."
      />
      <section aria-labelledby="start-heading" className="mb-8">
        <h2 id="start-heading" className="mb-3 text-lg font-semibold">
          Start a request
        </h2>
        <StartList />
      </section>
      <section aria-labelledby="mine-heading">
        <h2 id="mine-heading" className="mb-3 text-lg font-semibold">
          Your requests
        </h2>
        <Card className="p-0 sm:p-0">
          {q.isLoading ? (
            <div className="grid gap-3 p-5" aria-busy="true">
              <span className="sr-only" role="status">
                Loading requests…
              </span>
              <Skeleton className="h-14" />
              <Skeleton className="h-14" />
            </div>
          ) : q.isError ? (
            <EmptyState
              title="Couldn't load your requests"
              description={errorMessage(q.error)}
              action={
                <Button variant="secondary" onClick={() => void q.refetch()}>
                  Try again
                </Button>
              }
            />
          ) : q.data && q.data.data.length > 0 ? (
            <ul className="divide-y divide-border">
              {q.data.data.map((r) => (
                <li key={r.id}>
                  <Link
                    href={`/requests/${r.id}`}
                    className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-surface-muted sm:px-5"
                  >
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{r.title}</span>
                      <span className="block text-sm text-muted-foreground">
                        {r.requestNumber} · {dateTime(r.createdAt)}
                      </span>
                    </span>
                    <RequestStatusBadge status={r.status} />
                  </Link>
                </li>
              ))}
            </ul>
          ) : (
            <EmptyState
              icon={<Briefcase />}
              title="No requests yet"
              description="Choose a service above to get started."
            />
          )}
        </Card>
        {q.data && q.data.totalPages > 1 ? (
          <nav aria-label="Pagination" className="mt-4 flex items-center justify-between">
            <Button variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
              Previous
            </Button>
            <span className="text-sm text-muted-foreground">
              Page {q.data.page} of {q.data.totalPages}
            </span>
            <Button
              variant="secondary"
              disabled={page >= q.data.totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </nav>
        ) : null}
      </section>
      <p className="mt-8 text-sm text-muted-foreground">
        Servora is an independent service provider, not a government agency, court or regulator.{' '}
        <Link href="/terms" className="font-medium text-primary hover:underline">
          Terms
        </Link>
      </p>
    </>
  );
}
