'use client';

import Link from 'next/link';
import { Suspense } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { ActionButton } from '@/components/action';
import { FilterSelect, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { useCan, useMe } from '@/lib/auth';
import { dateTime, humanize, naira } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Refund {
  id: string;
  orderId: string;
  orderNumber: string;
  amountKobo: string;
  destination: string;
  source: string;
  status: string;
  reason: string;
  requestedById: string | null;
  failureReason?: string | null;
  createdAt: string;
}

const STATUSES = ['PENDING_APPROVAL', 'APPROVED', 'PROCESSING', 'COMPLETED', 'FAILED', 'REJECTED'];

function Refunds() {
  const can = useCan();
  const me = useMe().data;
  const { values, set, page } = useFilters(['status'] as const);
  const q = useList<Refund>('/admin/refunds', { page, status: values.status });
  const approver = can(P.REFUNDS_APPROVE);
  const inv = [['/admin/refunds']];
  return (
    <>
      <PageHeader
        title="Refunds"
        description="Refunds requested by staff need a second person to approve them. Automatic refunds for failed deliveries appear here too."
      />
      <Toolbar>
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={STATUSES}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Refunds"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(r) => r.id}
          empty="No refunds match these filters."
          columns={[
            {
              key: 'o',
              header: 'Order',
              cell: (r) => (
                <Link
                  className="font-medium text-primary hover:underline"
                  href={`/orders/${r.orderId}`}
                >
                  {r.orderNumber}
                </Link>
              ),
            },
            { key: 'a', header: 'Amount', align: 'right', cell: (r) => naira(r.amountKobo) },
            { key: 'd', header: 'To', cell: (r) => humanize(r.destination) },
            { key: 's', header: 'Status', cell: (r) => <Status value={r.status} /> },
            { key: 'r', header: 'Reason', wide: true, cell: (r) => r.reason },
            { key: 'c', header: 'Requested', wide: true, cell: (r) => dateTime(r.createdAt) },
            {
              key: 'x',
              header: '',
              cell: (r) =>
                !approver ? null : r.status === 'PENDING_APPROVAL' ? (
                  r.requestedById === me?.id ? (
                    <span className="text-xs text-muted-foreground">
                      Another person must approve
                    </span>
                  ) : (
                    <span className="flex gap-2">
                      <ActionButton
                        label="Approve"
                        variant="primary"
                        description={`Refund ${naira(r.amountKobo)} for ${r.orderNumber} to the ${humanize(r.destination).toLowerCase()}.`}
                        path={`/admin/refunds/${r.id}/approve`}
                        fields={[
                          { name: 'note', label: 'Note', type: 'textarea', maxLength: 1000 },
                        ]}
                        success="Refund approved."
                        invalidate={inv}
                      />
                      <ActionButton
                        label="Reject"
                        danger
                        path={`/admin/refunds/${r.id}/reject`}
                        fields={[
                          {
                            name: 'note',
                            label: 'Why',
                            type: 'textarea',
                            required: true,
                            minLength: 3,
                          },
                        ]}
                        success="Refund rejected."
                        invalidate={inv}
                      />
                    </span>
                  )
                ) : r.status === 'FAILED' ? (
                  <ActionButton
                    label="Retry"
                    description="Sends the refund to the gateway again. Only after checking it did not go through."
                    path={`/admin/refunds/${r.id}/retry`}
                    success="Refund retried."
                    invalidate={inv}
                  />
                ) : null,
            },
          ]}
        />
        {q.data ? (
          <Pager
            page={page}
            totalPages={q.data.totalPages}
            total={q.data.total}
            onPage={(n) => set({ page: String(n) })}
          />
        ) : null}
      </div>
    </>
  );
}

export default function RefundsPage() {
  return (
    <Suspense>
      <Refunds />
    </Suspense>
  );
}
