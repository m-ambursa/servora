'use client';

import Link from 'next/link';
import { PERMISSIONS } from '@servora/shared';
import { Alert, Card, Skeleton } from '@servora/ui';
import { PageHeader, Status } from '@/components/page';
import { DataTable } from '@/components/table';
import { errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { naira } from '@/lib/format';
import { useGet } from '@/lib/hooks';

interface Overview {
  asOf: string;
  today: {
    deliveredCount: number;
    deliveredValueKobo: string;
    failedCount: number;
    successRatePct: number | null;
  };
  last7Days: {
    deliveredCount: number;
    deliveredValueKobo: string;
    failedCount: number;
    successRatePct: number | null;
    grossProfitKobo: string;
    newCustomers: number;
  };
  attention: Record<string, number>;
  providerFloats: Array<{
    code: string;
    name: string;
    status: string;
    floatKobo: string;
    thresholdKobo: string | null;
    low: boolean;
  }>;
}

const ATTENTION: Array<{ key: string; label: string; href: string }> = [
  { key: 'ordersInReview', label: 'Orders in review', href: '/orders?status=REQUIRES_REVIEW' },
  {
    key: 'ordersStuck',
    label: 'Orders paid but not finished (15 min+)',
    href: '/orders?status=PROCESSING',
  },
  { key: 'approvals', label: 'Approvals waiting', href: '/approvals?status=PENDING' },
  {
    key: 'refunds',
    label: 'Refunds to approve or retry',
    href: '/refunds?status=PENDING_APPROVAL',
  },
  { key: 'supportTickets', label: 'Open support tickets', href: '/support' },
  { key: 'agentApplications', label: 'Agent applications', href: '/agents?status=PENDING' },
  {
    key: 'businessVerifications',
    label: 'Businesses to verify',
    href: '/businesses?status=PENDING_VERIFICATION',
  },
  {
    key: 'serviceRequests',
    label: 'Business service requests to review',
    href: '/service-requests',
  },
  { key: 'reconciliationItems', label: 'Reconciliation items', href: '/reconciliation' },
  { key: 'lowFloatProviders', label: 'Providers with low float', href: '/providers' },
];

function Stat({ label, value, sub }: { label: string; value: string; sub?: string }) {
  return (
    <Card className="grid gap-1 p-4 sm:p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="text-2xl font-bold tabular-nums">{value}</p>
      {sub ? <p className="text-xs text-muted-foreground">{sub}</p> : null}
    </Card>
  );
}

const rate = (r: number | null) => (r === null ? '—' : `${r}%`);

export default function OverviewPage() {
  const can = useCan();
  const allowed = can(PERMISSIONS.REPORTS_READ);
  const q = useGet<Overview>('/admin/reports/overview', {}, allowed, 60_000);
  if (!allowed)
    return (
      <>
        <PageHeader title="Welcome" />
        <Alert tone="info">Use the menu to open the pages your role gives you access to.</Alert>
      </>
    );
  const d = q.data;
  return (
    <>
      <PageHeader
        title="Overview"
        description={
          d
            ? `Figures as of ${new Date(d.asOf).toLocaleTimeString('en-NG', { timeZone: 'Africa/Lagos' })} (Lagos time). Refreshes every minute.`
            : undefined
        }
      />
      {q.error ? <Alert tone="danger">{errorMessage(q.error)}</Alert> : null}
      {!d ? (
        <Skeleton className="h-64" />
      ) : (
        <div className="grid gap-6">
          <section aria-labelledby="today" className="grid gap-3">
            <h2 id="today" className="text-base font-semibold">
              Today
            </h2>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat label="Delivered" value={d.today.deliveredCount.toLocaleString('en-NG')} />
              <Stat label="Sales value" value={naira(d.today.deliveredValueKobo)} />
              <Stat label="Failed" value={d.today.failedCount.toLocaleString('en-NG')} />
              <Stat label="Success rate" value={rate(d.today.successRatePct)} />
            </div>
          </section>
          <section aria-labelledby="week" className="grid gap-3">
            <h2 id="week" className="text-base font-semibold">
              Last 7 days
            </h2>
            <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
              <Stat
                label="Sales value"
                value={naira(d.last7Days.deliveredValueKobo)}
                sub={`${d.last7Days.deliveredCount.toLocaleString('en-NG')} delivered`}
              />
              <Stat
                label="Gross profit"
                value={naira(d.last7Days.grossProfitKobo)}
                sub="Margin and fees, before commission"
              />
              <Stat
                label="Success rate"
                value={rate(d.last7Days.successRatePct)}
                sub={`${d.last7Days.failedCount} failed`}
              />
              <Stat
                label="New customers"
                value={d.last7Days.newCustomers.toLocaleString('en-NG')}
              />
            </div>
          </section>
          <section aria-labelledby="attention" className="grid gap-3">
            <h2 id="attention" className="text-base font-semibold">
              Needs attention
            </h2>
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {ATTENTION.map((a) => {
                const n = d.attention[a.key] ?? 0;
                return (
                  <li key={a.key}>
                    <Link
                      href={a.href}
                      className={`flex items-center justify-between rounded-card border px-4 py-3 text-sm hover:bg-surface-muted ${n > 0 ? 'border-warning bg-warning-soft/40' : 'border-border'}`}
                    >
                      <span>{a.label}</span>
                      <span className="text-lg font-bold tabular-nums">{n}</span>
                    </Link>
                  </li>
                );
              })}
            </ul>
          </section>
          <section aria-labelledby="floats" className="grid gap-3">
            <h2 id="floats" className="text-base font-semibold">
              Provider float
            </h2>
            <DataTable
              caption="Provider float balances"
              rows={d.providerFloats}
              rowKey={(p) => p.code}
              empty="No active providers."
              columns={[
                { key: 'name', header: 'Provider', cell: (p) => p.name },
                { key: 'status', header: 'Status', cell: (p) => <Status value={p.status} /> },
                {
                  key: 'float',
                  header: 'Float (ledger)',
                  align: 'right',
                  cell: (p) => naira(p.floatKobo),
                },
                {
                  key: 'threshold',
                  header: 'Alert below',
                  align: 'right',
                  cell: (p) => naira(p.thresholdKobo),
                },
                {
                  key: 'low',
                  header: '',
                  cell: (p) => (p.low ? <Status value="LOW_FLOAT" /> : null),
                },
              ]}
            />
          </section>
        </div>
      )}
    </>
  );
}
