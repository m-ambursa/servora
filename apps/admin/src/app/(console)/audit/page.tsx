'use client';

import { Suspense, useState } from 'react';
import { Button } from '@servora/ui';
import { Dialog } from '@/components/dialog';
import { FilterSelect, FilterText, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Facts, Pager } from '@/components/table';
import { dateTime } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface AuditRow {
  id: string;
  createdAt: string;
  action: string;
  outcome: string;
  actorType: string;
  actorId: string | null;
  actor: { email: string | null; name: string | null } | null;
  entityType: string | null;
  entityId: string | null;
  before: unknown;
  after: unknown;
  metadata: unknown;
  ip: string | null;
  correlationId: string | null;
}

function actorText(r: AuditRow): string {
  if (!r.actor) return r.actorType === 'SYSTEM' ? 'System' : 'Anonymous';
  return r.actor.name || r.actor.email || (r.actorId ?? '').slice(0, 8);
}

function Json({ value }: { value: unknown }) {
  if (value === null || value === undefined) return <span>—</span>;
  return (
    <pre className="max-h-64 overflow-auto rounded-card bg-surface-muted p-2 text-xs whitespace-pre-wrap">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}

function Audit() {
  const { values, set, page } = useFilters([
    'action',
    'entityType',
    'entityId',
    'actorId',
    'outcome',
    'from',
    'to',
  ] as const);
  const q = useList<AuditRow>('/admin/audit-logs', { ...values, page });
  const [open, setOpen] = useState<AuditRow | null>(null);
  return (
    <>
      <PageHeader
        title="Audit log"
        description="Every sensitive action, who did it and when. Entries cannot be changed or deleted. Searches cover up to 92 days; the last 7 by default."
      />
      <Toolbar>
        <FilterText
          label="Action starts with"
          value={values.action}
          onChange={(v) => set({ action: v })}
          placeholder="refund."
        />
        <FilterText
          label="Entity type"
          value={values.entityType}
          onChange={(v) => set({ entityType: v })}
          placeholder="order"
        />
        <FilterText
          label="Entity id"
          value={values.entityId}
          onChange={(v) => set({ entityId: v })}
        />
        <FilterText label="Actor id" value={values.actorId} onChange={(v) => set({ actorId: v })} />
        <FilterSelect
          label="Outcome"
          value={values.outcome}
          onChange={(v) => set({ outcome: v })}
          options={['SUCCESS', 'FAILURE', 'DENIED']}
        />
        <FilterText
          label="From"
          type="date"
          value={values.from}
          onChange={(v) => set({ from: v })}
        />
        <FilterText label="To" type="date" value={values.to} onChange={(v) => set({ to: v })} />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Audit entries"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(r) => r.id}
          empty="No entries match these filters."
          columns={[
            { key: 'at', header: 'When', cell: (r) => dateTime(r.createdAt) },
            {
              key: 'a',
              header: 'Action',
              cell: (r) => <span className="font-mono text-xs">{r.action}</span>,
            },
            { key: 'o', header: 'Outcome', cell: (r) => <Status value={r.outcome} /> },
            { key: 'who', header: 'Who', cell: actorText },
            {
              key: 'e',
              header: 'Entity',
              wide: true,
              cell: (r) =>
                r.entityType ? `${r.entityType} ${r.entityId?.slice(0, 12) ?? ''}` : '—',
            },
            {
              key: 'd',
              header: 'Details',
              cell: (r) => (
                <Button size="sm" variant="secondary" onClick={() => setOpen(r)}>
                  View
                </Button>
              ),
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
      <Dialog open={open !== null} title={open?.action ?? ''} onClose={() => setOpen(null)} wide>
        {open ? (
          <div className="grid gap-3 text-sm">
            <Facts
              items={[
                ['When', dateTime(open.createdAt)],
                ['Who', `${actorText(open)} (${open.actorType.toLowerCase()})`],
                ['Entity', open.entityType ? `${open.entityType} ${open.entityId ?? ''}` : '—'],
                ['IP address', open.ip ?? '—'],
                ['Correlation id', open.correlationId ?? '—'],
              ]}
            />
            <h3 className="font-semibold">Before</h3>
            <Json value={open.before} />
            <h3 className="font-semibold">After</h3>
            <Json value={open.after} />
            <h3 className="font-semibold">Details</h3>
            <Json value={open.metadata} />
          </div>
        ) : null}
      </Dialog>
    </>
  );
}

export default function AuditPage() {
  return (
    <Suspense>
      <Audit />
    </Suspense>
  );
}
