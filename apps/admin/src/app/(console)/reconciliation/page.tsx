'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Suspense, useState } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Button, useToast } from '@servora/ui';
import { ActionButton } from '@/components/action';
import { PageHeader, Section, Status } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { api, errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { dateTime, humanize } from '@/lib/format';
import { useGet, useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Run {
  id: string;
  kind: string;
  periodFrom: string;
  periodTo: string;
  status: string;
  summary: Record<string, unknown>;
  startedAt: string;
  finishedAt: string | null;
  itemCount: number;
}
interface Item {
  id: string;
  entityType: string;
  entityId: string | null;
  issue: string;
  details: Record<string, unknown>;
  resolvedAt: string | null;
  resolution?: string | null;
}

function Items({ runId }: { runId: string }) {
  const can = useCan();
  const path = `/admin/reconciliation/runs/${runId}/items`;
  const q = useGet<{ items: Item[] }>(path);
  return (
    <DataTable
      caption="Reconciliation items"
      rows={q.data?.items}
      loading={q.isLoading}
      error={q.error}
      rowKey={(i) => i.id}
      empty="No differences found in this run."
      columns={[
        { key: 'i', header: 'Issue', cell: (i) => humanize(i.issue) },
        {
          key: 'e',
          header: 'Record',
          cell: (i) => `${humanize(i.entityType)} ${i.entityId ?? ''}`,
        },
        {
          key: 'd',
          header: 'Details',
          wide: true,
          cell: (i) => <code className="text-xs break-all">{JSON.stringify(i.details)}</code>,
        },
        {
          key: 's',
          header: '',
          cell: (i) =>
            i.resolvedAt ? (
              <span className="text-xs text-muted-foreground">
                Resolved {dateTime(i.resolvedAt)}
                {i.resolution ? `: ${i.resolution}` : ''}
              </span>
            ) : can(P.RECONCILIATION_MANAGE) ? (
              <ActionButton
                label="Mark resolved"
                path={`/admin/reconciliation/items/${i.id}/resolve`}
                fields={[
                  {
                    name: 'resolution',
                    label: 'What was done',
                    type: 'textarea',
                    required: true,
                    minLength: 5,
                    maxLength: 1000,
                  },
                ]}
                success="Marked resolved."
                invalidate={[[path], ['/admin/reconciliation/runs']]}
              />
            ) : (
              <Status value="OPEN" />
            ),
        },
      ]}
    />
  );
}

function Reconciliation() {
  const can = useCan();
  const qc = useQueryClient();
  const toast = useToast();
  const { set, page } = useFilters([] as const);
  const q = useList<Run>('/admin/reconciliation/runs', { page });
  const [open, setOpen] = useState<string | null>(null);
  const run = useMutation({
    mutationFn: () =>
      api<{ runId: string; issues?: number }>('/admin/reconciliation/ledger-invariants', {
        method: 'POST',
      }),
    onSuccess: async () => {
      toast('Ledger checks finished.', 'success');
      await qc.invalidateQueries({ queryKey: ['/admin/reconciliation/runs'] });
    },
    onError: (e) => toast(errorMessage(e), 'danger'),
  });
  return (
    <>
      <PageHeader
        title="Reconciliation"
        description="Nightly checks compare the ledger, payments and provider records. Each difference must be looked into and marked resolved."
        actions={
          can(P.RECONCILIATION_MANAGE) ? (
            <Button size="sm" loading={run.isPending} onClick={() => run.mutate()}>
              Run ledger checks now
            </Button>
          ) : null
        }
      />
      <div className="grid gap-3">
        <DataTable
          caption="Reconciliation runs"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(r) => r.id}
          empty="No runs yet."
          columns={[
            { key: 'k', header: 'Check', cell: (r) => humanize(r.kind.replaceAll('.', '_')) },
            { key: 's', header: 'Status', cell: (r) => <Status value={r.status} /> },
            { key: 'w', header: 'Started', cell: (r) => dateTime(r.startedAt) },
            { key: 'n', header: 'Differences', align: 'right', cell: (r) => r.itemCount },
            {
              key: 'x',
              header: '',
              cell: (r) =>
                r.itemCount > 0 ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    aria-expanded={open === r.id}
                    onClick={() => setOpen(open === r.id ? null : r.id)}
                  >
                    {open === r.id ? 'Hide' : 'Show'}
                  </Button>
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
        {open ? (
          <Section title="Differences in this run">
            <Items runId={open} />
          </Section>
        ) : null}
      </div>
    </>
  );
}

export default function ReconciliationPage() {
  return (
    <Suspense>
      <Reconciliation />
    </Suspense>
  );
}
