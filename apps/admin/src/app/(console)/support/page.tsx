'use client';

import { Suspense } from 'react';
import { FilterSelect, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { dateTime, humanize } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Ticket {
  id: string;
  ticketNumber: string;
  subject: string;
  status: string;
  priority: string;
  channel: string;
  orderId: string | null;
  assigneeId: string | null;
  createdAt: string;
  updatedAt: string;
}

function Support() {
  const { values, set, page } = useFilters(['status', 'channel', 'assignedToMe'] as const);
  const q = useList<Ticket>('/admin/support/tickets', {
    page,
    status: values.status,
    channel: values.channel,
    assignedToMe: values.assignedToMe,
  });
  return (
    <>
      <PageHeader
        title="Support inbox"
        description="Tickets from the website and WhatsApp handovers. WhatsApp replies can only be sent within 24 hours of the customer's last message."
      />
      <Toolbar>
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={['OPEN', 'PENDING_CUSTOMER', 'ESCALATED', 'RESOLVED', 'CLOSED']}
        />
        <FilterSelect
          label="Channel"
          value={values.channel}
          onChange={(v) => set({ channel: v })}
          options={['WEB', 'WHATSAPP']}
        />
        <FilterSelect
          label="Assigned"
          value={values.assignedToMe}
          onChange={(v) => set({ assignedToMe: v })}
          options={[{ value: 'true', label: 'To me' }]}
          all="Anyone"
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Support tickets"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(t) => t.id}
          rowHref={(t) => `/support/${t.id}`}
          empty="No tickets match these filters."
          columns={[
            { key: 'n', header: 'Ticket', cell: (t) => t.ticketNumber },
            { key: 's', header: 'Subject', cell: (t) => t.subject },
            { key: 'st', header: 'Status', cell: (t) => <Status value={t.status} /> },
            { key: 'p', header: 'Priority', cell: (t) => humanize(t.priority) },
            { key: 'c', header: 'Channel', wide: true, cell: (t) => humanize(t.channel) },
            { key: 'u', header: 'Updated', wide: true, cell: (t) => dateTime(t.updatedAt) },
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

export default function SupportPage() {
  return (
    <Suspense>
      <Support />
    </Suspense>
  );
}
