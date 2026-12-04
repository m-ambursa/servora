'use client';

import { Suspense, useState } from 'react';
import { Button } from '@servora/ui';
import { ActionButton } from '@/components/action';
import { FilterSelect, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { dateTime, humanize } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Person {
  firstName: string | null;
  lastName: string | null;
  email: string | null;
}
interface Approval {
  id: string;
  action: string;
  entityType: string | null;
  entityId: string | null;
  payload: unknown;
  reason: string;
  status: string;
  requestedBy: Person;
  approvedBy: Person | null;
  decisionNote: string | null;
  decidedAt: string | null;
  expiresAt: string;
  createdAt: string;
  mine: boolean;
}

const ACTION_TEXT: Record<string, string> = {
  'pricing.publish': 'Publish a price',
  'pricing.publish_bulk': 'Bulk price change',
  'provider.float_topup': 'Provider float top-up',
  'wallet.adjust': 'Wallet adjustment',
  'commission_rule.create': 'New commission rule',
  'commission_rule.retire': 'Retire a commission rule',
};

const person = (p: Person | null) =>
  p ? [p.firstName, p.lastName].filter(Boolean).join(' ') || p.email || '—' : '—';

function Payload({ value }: { value: unknown }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="grid gap-1">
      <Button size="sm" variant="link" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {open ? 'Hide details' : 'Show details'}
      </Button>
      {open ? (
        <pre className="max-h-64 max-w-md overflow-auto rounded-control bg-surface-muted p-2 text-xs">
          {JSON.stringify(value, null, 2)}
        </pre>
      ) : null}
    </div>
  );
}

function Approvals() {
  const { values, set, page } = useFilters(['status'] as const, { status: 'PENDING' });
  const q = useList<Approval>('/admin/approvals', { page, status: values.status || undefined });
  const inv = [['/admin/approvals']];
  return (
    <>
      <PageHeader
        title="Approvals"
        description="Maker–checker: changes to prices, wallets and commission rules take effect only after a second person approves them. You cannot approve your own request."
      />
      <Toolbar>
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={['PENDING', 'EXECUTED', 'REJECTED', 'EXPIRED']}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Approval requests"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(a) => a.id}
          empty="Nothing waiting for approval."
          columns={[
            {
              key: 'a',
              header: 'Request',
              cell: (a) => (
                <span className="font-medium">
                  {ACTION_TEXT[a.action] ?? humanize(a.action.replaceAll('.', '_'))}
                </span>
              ),
            },
            { key: 'r', header: 'Reason', cell: (a) => a.reason },
            {
              key: 'by',
              header: 'Requested by',
              cell: (a) => (a.mine ? 'You' : person(a.requestedBy)),
            },
            { key: 's', header: 'Status', cell: (a) => <Status value={a.status} /> },
            { key: 'c', header: 'When', wide: true, cell: (a) => dateTime(a.createdAt) },
            { key: 'p', header: 'Details', cell: (a) => <Payload value={a.payload} /> },
            {
              key: 'x',
              header: '',
              cell: (a) =>
                a.status !== 'PENDING' ? (
                  <span className="text-xs text-muted-foreground">
                    {a.approvedBy ? `${humanize(a.status)} by ${person(a.approvedBy)}` : null}
                    {a.decisionNote ? ` — ${a.decisionNote}` : null}
                  </span>
                ) : a.mine ? (
                  <span className="text-xs text-muted-foreground">Waiting for someone else</span>
                ) : (
                  <span className="flex gap-2">
                    <ActionButton
                      label="Approve"
                      variant="primary"
                      description="Approving applies the change immediately. Check the details first."
                      path={`/admin/approvals/${a.id}/approve`}
                      fields={[{ name: 'note', label: 'Note', type: 'textarea', maxLength: 1000 }]}
                      success="Approved and applied."
                      invalidate={inv}
                    />
                    <ActionButton
                      label="Reject"
                      danger
                      path={`/admin/approvals/${a.id}/reject`}
                      fields={[
                        {
                          name: 'note',
                          label: 'Why',
                          type: 'textarea',
                          required: true,
                          minLength: 3,
                        },
                      ]}
                      success="Rejected."
                      invalidate={inv}
                    />
                  </span>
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
    </>
  );
}

export default function ApprovalsPage() {
  return (
    <Suspense>
      <Approvals />
    </Suspense>
  );
}
