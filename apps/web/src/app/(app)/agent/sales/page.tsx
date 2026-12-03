'use client';

import { useQuery } from '@tanstack/react-query';
import { Receipt } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Alert, Badge, Button, Card, EmptyState, Skeleton } from '@servora/ui';
import { AgentNav } from '@/components/agent-nav';
import { PageHeader } from '@/components/app-shell';
import { CsvLink, DateRange } from '@/components/commercial-bits';
import { StatusBadge } from '@/components/order-bits';
import { api, errorMessage } from '@/lib/api';
import { type AgentSales, COMMISSION_TONE, lagosDate } from '@/lib/commercial';
import { dateTime, naira } from '@/lib/format';

const PAGE_SIZE = 25;

export default function AgentSalesPage() {
  const [range, setRange] = useState({ from: lagosDate(29), to: lagosDate() });
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ['agent', 'sales', range, page],
    queryFn: () =>
      api<AgentSales>('/agents/me/sales', { query: { ...range, page, pageSize: PAGE_SIZE } }),
    placeholderData: (p) => p,
  });
  const pages = q.data ? Math.max(1, Math.ceil(q.data.total / PAGE_SIZE)) : 1;
  const csv = `/api/v1/agents/me/sales.csv?from=${range.from}&to=${range.to}`;
  return (
    <>
      <PageHeader title="Sales" description="Everything you sold, with the commission on each." />
      <AgentNav />
      <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
        <DateRange
          {...range}
          onChange={(v) => {
            setRange(v);
            setPage(1);
          }}
        />
        <CsvLink href={csv} />
      </div>
      {q.data ? (
        <p className="mb-3 text-sm text-muted-foreground">
          {q.data.total} orders · {naira(q.data.deliveredValueKobo)} delivered
        </p>
      ) : null}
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
          <div className="overflow-x-auto">
            <table className="w-full min-w-[42rem] text-sm">
              <caption className="sr-only">
                Sales from {range.from} to {range.to}
              </caption>
              <thead className="border-b border-border text-left text-muted-foreground">
                <tr>
                  <th scope="col" className="px-4 py-3 font-medium">
                    Order
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">
                    Product
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">
                    Customer
                  </th>
                  <th scope="col" className="px-4 py-3 font-medium">
                    Status
                  </th>
                  <th scope="col" className="px-4 py-3 text-right font-medium">
                    Amount
                  </th>
                  <th scope="col" className="px-4 py-3 text-right font-medium">
                    Commission
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-border">
                {q.data.data.map((s) => (
                  <tr key={s.id}>
                    <td className="px-4 py-3">
                      <Link
                        href={`/orders/${s.id}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {s.orderNumber}
                      </Link>
                      <span className="block text-xs text-muted-foreground">
                        {dateTime(s.createdAt)}
                      </span>
                    </td>
                    <td className="px-4 py-3">{s.product}</td>
                    <td className="px-4 py-3 font-mono">{s.beneficiary}</td>
                    <td className="px-4 py-3">
                      <StatusBadge status={s.status} />
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums">{naira(s.totalKobo)}</td>
                    <td className="px-4 py-3 text-right tabular-nums">
                      {s.commission ? (
                        <span className="inline-flex items-center gap-2">
                          {naira(s.commission.amountKobo)}
                          <Badge tone={COMMISSION_TONE[s.commission.status]}>
                            {s.commission.status.toLowerCase()}
                          </Badge>
                        </span>
                      ) : (
                        '—'
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <EmptyState
            icon={<Receipt />}
            title="No sales in this period"
            description="Try a wider date range."
          />
        )}
      </Card>
      {pages > 1 ? (
        <nav aria-label="Pagination" className="mt-4 flex items-center justify-between">
          <Button variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            Previous
          </Button>
          <span className="text-sm text-muted-foreground">
            Page {page} of {pages}
          </span>
          <Button
            variant="secondary"
            disabled={page >= pages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </Button>
        </nav>
      ) : null}
    </>
  );
}
