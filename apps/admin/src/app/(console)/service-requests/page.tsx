'use client';

import { Suspense } from 'react';
import { SERVICE_REQUEST_STATUSES, SERVICE_REQUEST_TYPES } from '@servora/shared';
import { FilterSelect, FilterText, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { useMe } from '@/lib/auth';
import { dateTime } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface RequestRow {
  id: string;
  requestNumber: string;
  type: string;
  title: string;
  status: string;
  channel: string;
  submittedAt: string | null;
  updatedAt: string;
  assignedManagerId: string | null;
}

function Requests() {
  const me = useMe();
  const { values, set, page } = useFilters(['status', 'type', 'mine', 'search'] as const);
  const q = useList<RequestRow>('/admin/service-requests', {
    page,
    status: values.status,
    type: values.type,
    assignedToMe: values.mine === 'yes' ? 'true' : undefined,
    search: values.search,
  });
  return (
    <>
      <PageHeader
        title="Business services"
        description="CAC, NIN and affidavit requests. Claim a request to review it, then assign it to an accredited partner."
      />
      <Toolbar>
        <FilterText
          label="Request number"
          value={values.search}
          onChange={(v) => set({ search: v })}
          placeholder="SR-…"
        />
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={SERVICE_REQUEST_STATUSES.filter((s) => s !== 'DRAFT')}
        />
        <FilterSelect
          label="Type"
          value={values.type}
          onChange={(v) => set({ type: v })}
          options={SERVICE_REQUEST_TYPES}
        />
        <FilterSelect
          label="Manager"
          value={values.mine}
          onChange={(v) => set({ mine: v })}
          options={[{ value: 'yes', label: 'Assigned to me' }]}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Service requests"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(r) => r.id}
          rowHref={(r) => `/service-requests/${r.id}`}
          empty="No requests match these filters."
          columns={[
            { key: 'n', header: 'Request', cell: (r) => r.requestNumber },
            { key: 't', header: 'Service', cell: (r) => r.title },
            { key: 's', header: 'Status', cell: (r) => <Status value={r.status} /> },
            {
              key: 'm',
              header: 'Manager',
              wide: true,
              cell: (r) =>
                !r.assignedManagerId
                  ? 'Unclaimed'
                  : r.assignedManagerId === me.data?.id
                    ? 'You'
                    : 'Another manager',
            },
            { key: 'sub', header: 'Submitted', wide: true, cell: (r) => dateTime(r.submittedAt) },
            { key: 'u', header: 'Updated', cell: (r) => dateTime(r.updatedAt) },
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

export default function ServiceRequestsPage() {
  return (
    <Suspense>
      <Requests />
    </Suspense>
  );
}
