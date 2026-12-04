'use client';

import { Suspense } from 'react';
import { FilterSelect, FilterText, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { dateTime, phoneDisplay } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { type AdminUser, fullName } from '@/lib/people';
import { useFilters } from '@/lib/use-filters';

function Customers() {
  const { values, set, page } = useFilters(['search', 'status', 'role'] as const);
  const q = useList<AdminUser>('/admin/users', {
    page,
    staff: 'false',
    search: values.search,
    status: values.status,
    role: values.role,
  });
  return (
    <>
      <PageHeader
        title="Customers"
        description="Customers and agents. Search by name, phone or email."
      />
      <Toolbar>
        <FilterText
          label="Search"
          value={values.search}
          onChange={(v) => set({ search: v })}
          placeholder="Name, phone or email"
        />
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={['ACTIVE', 'PENDING_VERIFICATION', 'SUSPENDED', 'CLOSED']}
        />
        <FilterSelect
          label="Role"
          value={values.role}
          onChange={(v) => set({ role: v })}
          options={['CUSTOMER', 'AGENT', 'PARTNER']}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Customers"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(u) => u.id}
          rowHref={(u) => `/customers/${u.id}`}
          empty="No customers match these filters."
          columns={[
            { key: 'n', header: 'Name', cell: (u) => fullName(u) },
            { key: 'p', header: 'Phone', cell: (u) => phoneDisplay(u.phone) },
            { key: 'e', header: 'Email', wide: true, cell: (u) => u.email ?? '—' },
            { key: 'r', header: 'Roles', wide: true, cell: (u) => u.roles.join(', ') },
            { key: 's', header: 'Status', cell: (u) => <Status value={u.status} /> },
            { key: 'c', header: 'Joined', wide: true, cell: (u) => dateTime(u.createdAt) },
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

export default function CustomersPage() {
  return (
    <Suspense>
      <Customers />
    </Suspense>
  );
}
