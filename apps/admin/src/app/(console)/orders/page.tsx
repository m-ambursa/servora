'use client';

import { Suspense } from 'react';
import { ORDER_STATUSES } from '@servora/shared';
import { FilterSelect, FilterText, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { dateTime, humanize, naira } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { type AdminOrder, beneficiaryText } from '@/lib/orders';
import { useFilters } from '@/lib/use-filters';

function Orders() {
  const { values, set, page } = useFilters(['status', 'search', 'userId'] as const);
  const q = useList<AdminOrder>('/admin/orders', {
    page,
    status: values.status,
    search: values.search,
    userId: values.userId,
  });
  return (
    <>
      <PageHeader
        title="Orders"
        description="Search by order number (SRV-…) or payment reference."
      />
      <Toolbar>
        <FilterText
          label="Search"
          value={values.search}
          onChange={(v) => set({ search: v })}
          placeholder="SRV-…"
        />
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={ORDER_STATUSES}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Orders"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(o) => o.id}
          rowHref={(o) => `/orders/${o.id}`}
          empty="No orders match these filters."
          columns={[
            { key: 'n', header: 'Order', cell: (o) => o.orderNumber },
            { key: 's', header: 'Status', cell: (o) => <Status value={o.status} /> },
            { key: 'svc', header: 'Service', cell: (o) => o.service },
            { key: 'b', header: 'For', wide: true, cell: (o) => beneficiaryText(o.beneficiary) },
            { key: 'ch', header: 'Channel', wide: true, cell: (o) => humanize(o.channel) },
            { key: 't', header: 'Total', align: 'right', cell: (o) => naira(o.totalKobo) },
            { key: 'c', header: 'Created', wide: true, cell: (o) => dateTime(o.createdAt) },
          ]}
        />
        {q.data ? (
          <Pager
            page={page}
            totalPages={q.data.totalPages}
            total={q.data.total}
            onPage={(p) => set({ page: String(p) })}
          />
        ) : null}
      </div>
    </>
  );
}

export default function OrdersPage() {
  return (
    <Suspense>
      <Orders />
    </Suspense>
  );
}
