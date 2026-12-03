'use client';

import { useQuery } from '@tanstack/react-query';
import { Receipt } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { Button, Card, EmptyState, Select, Skeleton, buttonVariants } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { OrderRow } from '@/components/order-bits';
import { type Paginated, api, errorMessage } from '@/lib/api';
import { STATUS_TEXT } from '@/lib/format';
import type { Order, OrderStatus } from '@/lib/types';

export default function OrdersPage() {
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<OrderStatus | ''>('');
  const q = useQuery({
    queryKey: ['orders', page, status],
    queryFn: () => api<Paginated<Order>>('/orders', { query: { page, pageSize: 20, status } }),
    placeholderData: (prev) => prev,
  });
  return (
    <>
      <PageHeader
        title="Transactions"
        description="Every order you've placed, on the web or WhatsApp."
        action={
          <div className="w-48">
            <label htmlFor="status-filter" className="sr-only">
              Filter by status
            </label>
            <Select
              id="status-filter"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value as OrderStatus | '');
                setPage(1);
              }}
            >
              <option value="">All statuses</option>
              {Object.entries(STATUS_TEXT).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </Select>
          </div>
        }
      />
      <Card className="p-0 sm:p-0">
        {q.isLoading ? (
          <div className="grid gap-3 p-5" aria-busy="true">
            <span className="sr-only" role="status">
              Loading transactions…
            </span>
            {[0, 1, 2, 3].map((i) => (
              <Skeleton key={i} className="h-14" />
            ))}
          </div>
        ) : q.isError ? (
          <EmptyState
            title="Couldn't load your transactions"
            description={errorMessage(q.error)}
            action={
              <Button variant="secondary" onClick={() => void q.refetch()}>
                Try again
              </Button>
            }
          />
        ) : q.data && q.data.data.length > 0 ? (
          <ul className="divide-y divide-border">
            {q.data.data.map((o) => (
              <OrderRow key={o.id} order={o} />
            ))}
          </ul>
        ) : (
          <EmptyState
            icon={<Receipt />}
            title={status ? 'No transactions with this status' : 'No transactions yet'}
            description="Your purchases will appear here."
            action={
              <Link href="/buy" className={buttonVariants()}>
                Buy something
              </Link>
            }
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
