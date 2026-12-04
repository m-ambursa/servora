'use client';

import { Suspense } from 'react';
import { AGENT_STATUSES } from '@servora/shared';
import { FilterSelect, FilterText, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { dateTime, humanize } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Agent {
  id: string;
  businessName: string;
  status: string;
  statusReason: string | null;
  tier: string;
  referralCode: string;
  phone: string | null;
  email: string | null;
  appliedAt: string;
  approvedAt: string | null;
}

function Agents() {
  const { values, set, page } = useFilters(['status', 'q'] as const);
  const q = useList<Agent>('/admin/agents', { page, status: values.status, q: values.q });
  return (
    <>
      <PageHeader
        title="Agents"
        description="Applications, approved agents and their tiers. Search by business name, referral code or phone."
      />
      <Toolbar>
        <FilterText label="Search" value={values.q} onChange={(v) => set({ q: v })} />
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={AGENT_STATUSES}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Agents"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(a) => a.id}
          rowHref={(a) => `/agents/${a.id}`}
          empty="No agents match these filters."
          columns={[
            { key: 'n', header: 'Business', cell: (a) => a.businessName },
            { key: 's', header: 'Status', cell: (a) => <Status value={a.status} /> },
            { key: 't', header: 'Tier', cell: (a) => humanize(a.tier) },
            {
              key: 'c',
              header: 'Code',
              wide: true,
              cell: (a) => <span className="font-mono">{a.referralCode}</span>,
            },
            { key: 'p', header: 'Phone', wide: true, cell: (a) => a.phone ?? '—' },
            { key: 'd', header: 'Applied', wide: true, cell: (a) => dateTime(a.appliedAt) },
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

export default function AgentsPage() {
  return (
    <Suspense>
      <Agents />
    </Suspense>
  );
}
