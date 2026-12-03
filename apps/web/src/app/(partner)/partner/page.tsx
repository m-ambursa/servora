'use client';

import { useQuery } from '@tanstack/react-query';
import { Inbox } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Badge, Button, Card, EmptyState, Skeleton, cn } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { RequestStatusBadge } from '@/components/request-bits';
import { api, errorMessage } from '@/lib/api';
import { dateTime, naira } from '@/lib/format';
import type { PartnerAssignment } from '@/lib/types';

const TABS = [
  { status: 'OFFERED', label: 'New offers' },
  { status: 'ACCEPTED', label: 'In progress' },
  { status: 'COMPLETED', label: 'Completed' },
] as const;

export default function PartnerHome() {
  const [tab, setTab] = useState<(typeof TABS)[number]['status']>('OFFERED');
  const q = useQuery({
    queryKey: ['partner-assignments', tab],
    queryFn: () => api<PartnerAssignment[]>('/partner/assignments', { query: { status: tab } }),
    refetchInterval: 60_000,
  });
  return (
    <>
      <PageHeader
        title="Assignments"
        description="Requests we have offered to you. Customer details unlock once you accept."
      />
      <div role="tablist" aria-label="Assignment status" className="mb-4 flex gap-2">
        {TABS.map((t) => (
          <button
            key={t.status}
            role="tab"
            type="button"
            aria-selected={tab === t.status}
            onClick={() => setTab(t.status)}
            className={cn(
              'rounded-full px-4 py-2 text-sm font-medium',
              tab === t.status
                ? 'bg-primary-soft text-primary-soft-foreground'
                : 'text-muted-foreground hover:bg-surface-muted',
            )}
          >
            {t.label}
          </button>
        ))}
      </div>
      <Card className="p-0 sm:p-0" role="tabpanel">
        {q.isLoading ? (
          <div className="grid gap-3 p-5" aria-busy="true">
            <span className="sr-only" role="status">
              Loading assignments…
            </span>
            <Skeleton className="h-14" />
            <Skeleton className="h-14" />
          </div>
        ) : q.isError ? (
          <EmptyState
            title="Couldn't load assignments"
            description={errorMessage(q.error)}
            action={
              <Button variant="secondary" onClick={() => void q.refetch()}>
                Try again
              </Button>
            }
          />
        ) : q.data && q.data.length > 0 ? (
          <ul className="divide-y divide-border">
            {q.data.map((a) => (
              <li key={a.id}>
                <Link
                  href={`/partner/requests/${a.request.id}`}
                  className="flex items-center justify-between gap-4 px-4 py-3 hover:bg-surface-muted sm:px-5"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{a.request.title}</span>
                    <span className="block text-sm text-muted-foreground">
                      {a.request.requestNumber} · offered {dateTime(a.createdAt)}
                      {a.feeKobo ? ` · your fee ${naira(a.feeKobo)}` : ''}
                    </span>
                  </span>
                  {a.status === 'OFFERED' ? (
                    <Badge tone="warning">Awaiting your answer</Badge>
                  ) : (
                    <RequestStatusBadge status={a.request.status} />
                  )}
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState icon={<Inbox />} title="Nothing here" description="New offers appear here." />
        )}
      </Card>
    </>
  );
}
