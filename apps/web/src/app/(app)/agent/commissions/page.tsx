'use client';

import { useQuery } from '@tanstack/react-query';
import { Coins } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Alert, Badge, Button, Card, EmptyState, Field, Select, Skeleton } from '@servora/ui';
import { AgentNav } from '@/components/agent-nav';
import { PageHeader } from '@/components/app-shell';
import { type Paginated, api, errorMessage } from '@/lib/api';
import { COMMISSION_TONE, type Commission, type CommissionStatus } from '@/lib/commercial';
import { dateTime, naira } from '@/lib/format';

const STATUS_TEXT: Record<CommissionStatus, string> = {
  PENDING: 'On hold',
  CREDITED: 'Paid to wallet',
  REVERSED: 'Reversed',
};

export default function CommissionsPage() {
  const [status, setStatus] = useState<CommissionStatus | ''>('');
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ['agent', 'commissions', status, page],
    queryFn: () =>
      api<Paginated<Commission> & { owedKobo: string }>('/agents/me/commissions', {
        query: { page, pageSize: 25, status: status || undefined },
      }),
    placeholderData: (p) => p,
  });
  return (
    <>
      <PageHeader
        title="Commissions"
        description="Commission is held for a short period after delivery, then paid into your agent wallet."
      />
      <AgentNav />
      {q.data && BigInt(q.data.owedKobo) > 0n ? (
        <Alert tone="warning" className="mb-4">
          {naira(q.data.owedKobo)} from reversed sales is still owed and will be taken from your
          next commissions.
        </Alert>
      ) : null}
      <Field label="Show" className="mb-4 w-48">
        {(p) => (
          <Select
            {...p}
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as CommissionStatus | '');
              setPage(1);
            }}
          >
            <option value="">All</option>
            <option value="PENDING">On hold</option>
            <option value="CREDITED">Paid to wallet</option>
            <option value="REVERSED">Reversed</option>
          </Select>
        )}
      </Field>
      <Card className="p-0 sm:p-0">
        {q.isLoading ? (
          <div className="grid gap-3 p-5" aria-busy="true">
            <Skeleton className="h-12" />
            <Skeleton className="h-12" />
          </div>
        ) : q.isError ? (
          <div className="p-5">
            <Alert tone="danger">{errorMessage(q.error)}</Alert>
          </div>
        ) : q.data && q.data.data.length > 0 ? (
          <ul className="divide-y divide-border">
            {q.data.data.map((c) => (
              <li
                key={c.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5"
              >
                <span className="min-w-0">
                  <span className="block font-medium">
                    {c.kind === 'SALE' ? 'Sale' : 'Referral'} ·{' '}
                    <Link href={`/orders/${c.orderId}`} className="text-primary hover:underline">
                      {c.orderNumber}
                    </Link>
                  </span>
                  <span className="block text-sm text-muted-foreground">
                    {c.status === 'PENDING'
                      ? `Pays on ${dateTime(c.availableAt)}`
                      : c.status === 'CREDITED'
                        ? `Paid ${dateTime(c.creditedAt)}`
                        : `Reversed ${dateTime(c.reversedAt)}${c.reversalReason ? ` — ${c.reversalReason}` : ''}`}
                  </span>
                </span>
                <span className="flex items-center gap-3">
                  <span className="font-semibold tabular-nums">{naira(c.amountKobo)}</span>
                  <Badge tone={COMMISSION_TONE[c.status]}>{STATUS_TEXT[c.status]}</Badge>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState
            icon={<Coins />}
            title="No commissions yet"
            description="Commission appears here after each delivered sale."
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
    </>
  );
}
