'use client';

import { PERMISSIONS as P } from '@servora/shared';
import { Alert } from '@servora/ui';
import { ActionButton } from '@/components/action';
import { PageHeader, Section } from '@/components/page';
import { DataTable } from '@/components/table';
import { useCan } from '@/lib/auth';
import { dateTime, humanize } from '@/lib/format';
import { useGet } from '@/lib/hooks';

interface QueueStats {
  queues: Array<{
    name: string;
    counts: Record<'waiting' | 'active' | 'delayed' | 'completed' | 'failed', number>;
  }>;
  outboxPending: number;
}
interface DeadLetter {
  id: string;
  topic: string;
  queue: string;
  error: string;
  attemptsMade: number;
  failedAt: string;
  payload: unknown;
}

export default function JobsPage() {
  const can = useCan();
  const stats = useGet<QueueStats>('/admin/jobs/queues', {}, true, 15_000);
  const dead = useGet<{ items: DeadLetter[] }>('/admin/jobs/dead-letter', {}, true, 30_000);
  const manage = can(P.JOBS_MANAGE);
  return (
    <>
      <PageHeader
        title="Background jobs"
        description="Fulfilment, requeries, notifications and scheduled checks run as background jobs. Refreshes every 15 seconds."
      />
      <div className="grid gap-5">
        {stats.data && stats.data.outboxPending > 100 ? (
          <Alert tone="warning">
            {stats.data.outboxPending} events are waiting to be published. If this keeps growing,
            check that the worker is running.
          </Alert>
        ) : null}
        <Section
          title={`Queues${stats.data ? ` · ${stats.data.outboxPending} outbox events pending` : ''}`}
        >
          <DataTable
            caption="Queues"
            rows={stats.data?.queues}
            loading={stats.isLoading}
            error={stats.error}
            rowKey={(q) => q.name}
            columns={[
              { key: 'n', header: 'Queue', cell: (q) => humanize(q.name) },
              { key: 'w', header: 'Waiting', align: 'right', cell: (q) => q.counts.waiting },
              { key: 'a', header: 'Active', align: 'right', cell: (q) => q.counts.active },
              { key: 'd', header: 'Delayed', align: 'right', cell: (q) => q.counts.delayed },
              { key: 'f', header: 'Failed', align: 'right', cell: (q) => q.counts.failed },
              {
                key: 'c',
                header: 'Done (24 h)',
                wide: true,
                align: 'right',
                cell: (q) => q.counts.completed,
              },
            ]}
          />
        </Section>
        <Section title="Dead letters">
          <p className="text-sm text-muted-foreground">
            Jobs that failed every retry. Find and fix the cause before retrying: jobs that talk to
            providers check their state first, so a retry never repeats a purchase blindly.
          </p>
          <DataTable
            caption="Dead-lettered jobs"
            rows={dead.data?.items}
            loading={dead.isLoading}
            error={dead.error}
            rowKey={(j) => j.id}
            empty="Nothing here."
            columns={[
              {
                key: 't',
                header: 'Job',
                cell: (j) => <span className="font-mono text-xs">{j.topic}</span>,
              },
              { key: 'q', header: 'Queue', wide: true, cell: (j) => j.queue },
              {
                key: 'e',
                header: 'Last error',
                cell: (j) => <span className="text-xs break-all">{j.error}</span>,
              },
              {
                key: 'n',
                header: 'Attempts',
                wide: true,
                align: 'right',
                cell: (j) => j.attemptsMade,
              },
              { key: 'f', header: 'Failed', wide: true, cell: (j) => dateTime(j.failedAt) },
              {
                key: 'r',
                header: 'Retry',
                cell: (j) =>
                  manage ? (
                    <ActionButton
                      label="Retry"
                      description={
                        <pre className="max-h-48 overflow-auto rounded-card bg-surface-muted p-2 text-xs">
                          {JSON.stringify(j.payload, null, 2)}
                        </pre>
                      }
                      path={`/admin/jobs/dead-letter/${encodeURIComponent(j.id)}/retry`}
                      success="Job queued again."
                      invalidate={[['/admin/jobs/dead-letter'], ['/admin/jobs/queues']]}
                    />
                  ) : null,
              },
            ]}
          />
        </Section>
      </div>
    </>
  );
}
