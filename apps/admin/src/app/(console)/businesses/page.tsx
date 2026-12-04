'use client';

import { Suspense } from 'react';
import { FilterSelect, FilterText, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { dateTime } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Org {
  id: string;
  name: string;
  rcNumber: string | null;
  status: string;
  billingEmail: string | null;
  members: number;
  verifiedAt: string | null;
  createdAt: string;
}

function Businesses() {
  const { values, set, page } = useFilters(['status', 'q'] as const);
  const q = useList<Org>('/admin/organizations', { page, status: values.status, q: values.q });
  return (
    <>
      <PageHeader
        title="Business accounts"
        description="Check the CAC registration before verifying a business: verifying turns on its shared wallet."
      />
      <Toolbar>
        <FilterText
          label="Search"
          value={values.q}
          onChange={(v) => set({ q: v })}
          placeholder="Name or RC number"
        />
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={['PENDING_VERIFICATION', 'ACTIVE', 'SUSPENDED', 'REJECTED']}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Business accounts"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(o) => o.id}
          rowHref={(o) => `/businesses/${o.id}`}
          empty="No business accounts match these filters."
          columns={[
            { key: 'n', header: 'Business', cell: (o) => o.name },
            { key: 'rc', header: 'RC number', cell: (o) => o.rcNumber ?? '—' },
            { key: 's', header: 'Status', cell: (o) => <Status value={o.status} /> },
            { key: 'm', header: 'Members', align: 'right', cell: (o) => o.members },
            { key: 'c', header: 'Opened', wide: true, cell: (o) => dateTime(o.createdAt) },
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

export default function BusinessesPage() {
  return (
    <Suspense>
      <Businesses />
    </Suspense>
  );
}
