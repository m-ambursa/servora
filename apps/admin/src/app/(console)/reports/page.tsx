'use client';

import Link from 'next/link';
import { Suspense } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Button } from '@servora/ui';
import { CsvLink } from '@/components/csv-link';
import { FilterText, PageHeader, Section, Toolbar } from '@/components/page';
import { DataTable, Facts } from '@/components/table';
import { useCan } from '@/lib/auth';
import { day, humanize, naira } from '@/lib/format';
import { useGet } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Money {
  deliveredCount: number;
  salesKobo: string;
  marginKobo: string;
  feesKobo: string;
  commissionKobo: string;
  grossProfitKobo: string;
}
interface Revenue {
  range: { from: string; to: string };
  totals: Money & { refundsCompletedCount: number; refundsCompletedKobo: string };
  byDay: Array<Money & { day: string }>;
  byService: Array<Money & { service: string }>;
}
interface ProviderPerf {
  range: { from: string; to: string };
  providers: Array<{
    code: string;
    name: string;
    attempts: number;
    success: number;
    failed: number;
    pending: number;
    unknown: number;
    successRatePct: number | null;
    requeries: number;
    avgLatencyMs: number | null;
    p95LatencyMs: number | null;
    reportedCostKobo: string;
  }>;
}
interface AgentPerf {
  range: { from: string; to: string };
  agents: Array<{
    id: string;
    businessName: string;
    referralCode: string;
    tier: string;
    status: string;
    deliveredCount: number;
    salesKobo: string;
    saleCommissionKobo: string;
    referralCommissionKobo: string;
    reversedCommissionKobo: string;
    customersReferred: number;
  }>;
}

type Range = { from?: string; to?: string };

const moneyColumns = <T extends Money>() => [
  {
    key: 'n',
    header: 'Delivered',
    align: 'right' as const,
    cell: (r: T) => r.deliveredCount.toLocaleString('en-NG'),
  },
  { key: 's', header: 'Sales', align: 'right' as const, cell: (r: T) => naira(r.salesKobo) },
  {
    key: 'm',
    header: 'Margin',
    align: 'right' as const,
    wide: true,
    cell: (r: T) => naira(r.marginKobo),
  },
  {
    key: 'f',
    header: 'Fees',
    align: 'right' as const,
    wide: true,
    cell: (r: T) => naira(r.feesKobo),
  },
  {
    key: 'c',
    header: 'Commission',
    align: 'right' as const,
    wide: true,
    cell: (r: T) => naira(r.commissionKobo),
  },
  {
    key: 'g',
    header: 'Gross profit',
    align: 'right' as const,
    cell: (r: T) => <strong>{naira(r.grossProfitKobo)}</strong>,
  },
];

function RevenueReport({ range, exportable }: { range: Range; exportable: boolean }) {
  const q = useGet<Revenue>('/admin/reports/revenue', range);
  const t = q.data?.totals;
  return (
    <div className="grid gap-5">
      <Section
        title="Totals"
        actions={exportable ? <CsvLink path="/admin/reports/revenue.csv" query={range} /> : null}
      >
        {t ? (
          <Facts
            items={[
              ['Delivered orders', t.deliveredCount.toLocaleString('en-NG')],
              ['Sales', naira(t.salesKobo)],
              ['Margin', naira(t.marginKobo)],
              ['Service fees', naira(t.feesKobo)],
              ['Agent commission', naira(t.commissionKobo)],
              ['Gross profit', <strong key="g">{naira(t.grossProfitKobo)}</strong>],
              ['Refunds paid', `${t.refundsCompletedCount} · ${naira(t.refundsCompletedKobo)}`],
            ]}
          />
        ) : null}
        <p className="text-xs text-muted-foreground">
          Sales are delivered orders by completion date (Lagos time). Margin, fees and commission
          come from the ledger, so a reversal in the period reduces them.
        </p>
      </Section>
      <Section title="By service">
        <DataTable
          caption="Revenue by service"
          rows={q.data?.byService}
          loading={q.isLoading}
          error={q.error}
          rowKey={(r) => r.service}
          empty="No sales in this period."
          columns={[
            { key: 'sv', header: 'Service', cell: (r) => humanize(r.service) },
            ...moneyColumns<Revenue['byService'][number]>(),
          ]}
        />
      </Section>
      <Section title="By day">
        <DataTable
          caption="Revenue by day"
          rows={q.data?.byDay}
          loading={q.isLoading}
          error={q.error}
          rowKey={(r) => r.day}
          columns={[
            { key: 'd', header: 'Day', cell: (r) => day(r.day) },
            ...moneyColumns<Revenue['byDay'][number]>(),
          ]}
        />
      </Section>
    </div>
  );
}

function ProvidersReport({ range, exportable }: { range: Range; exportable: boolean }) {
  const q = useGet<ProviderPerf>('/admin/reports/providers', range);
  return (
    <Section
      title="Provider performance"
      actions={exportable ? <CsvLink path="/admin/reports/providers.csv" query={range} /> : null}
    >
      <DataTable
        caption="Provider performance"
        rows={q.data?.providers}
        loading={q.isLoading}
        error={q.error}
        rowKey={(r) => r.code}
        empty="No provider attempts in this period."
        columns={[
          { key: 'n', header: 'Provider', cell: (r) => r.name },
          { key: 'a', header: 'Attempts', align: 'right', cell: (r) => r.attempts },
          {
            key: 'r',
            header: 'Success rate',
            align: 'right',
            cell: (r) => (r.successRatePct === null ? '—' : `${r.successRatePct}%`),
          },
          { key: 'f', header: 'Failed', align: 'right', cell: (r) => r.failed },
          {
            key: 'u',
            header: 'Pending or unknown',
            align: 'right',
            wide: true,
            cell: (r) => r.pending + r.unknown,
          },
          { key: 'q', header: 'Requeries', align: 'right', wide: true, cell: (r) => r.requeries },
          {
            key: 'l',
            header: 'Avg / p95 time',
            align: 'right',
            cell: (r) =>
              r.avgLatencyMs === null ? '—' : `${r.avgLatencyMs} / ${r.p95LatencyMs ?? '—'} ms`,
          },
          {
            key: 'c',
            header: 'Reported cost',
            align: 'right',
            wide: true,
            cell: (r) => naira(r.reportedCostKobo),
          },
        ]}
      />
      <p className="text-xs text-muted-foreground">
        Success rate counts settled attempts only (success ÷ success + failed).
      </p>
    </Section>
  );
}

function AgentsReport({ range, exportable }: { range: Range; exportable: boolean }) {
  const q = useGet<AgentPerf>('/admin/reports/agents', { ...range, limit: 100 });
  return (
    <Section
      title="Agent performance (top 100 by sales)"
      actions={exportable ? <CsvLink path="/admin/reports/agents.csv" query={range} /> : null}
    >
      <DataTable
        caption="Agent performance"
        rows={q.data?.agents}
        loading={q.isLoading}
        error={q.error}
        rowKey={(r) => r.id}
        rowHref={(r) => `/agents/${r.id}`}
        empty="No agent activity in this period."
        columns={[
          { key: 'n', header: 'Agent', cell: (r) => r.businessName },
          { key: 't', header: 'Tier', wide: true, cell: (r) => humanize(r.tier) },
          { key: 'd', header: 'Delivered', align: 'right', cell: (r) => r.deliveredCount },
          { key: 's', header: 'Sales', align: 'right', cell: (r) => naira(r.salesKobo) },
          {
            key: 'c',
            header: 'Sale commission',
            align: 'right',
            wide: true,
            cell: (r) => naira(r.saleCommissionKobo),
          },
          {
            key: 'rc',
            header: 'Referral commission',
            align: 'right',
            wide: true,
            cell: (r) => naira(r.referralCommissionKobo),
          },
          {
            key: 'rv',
            header: 'Reversed',
            align: 'right',
            wide: true,
            cell: (r) => naira(r.reversedCommissionKobo),
          },
          { key: 'rf', header: 'Referred', align: 'right', cell: (r) => r.customersReferred },
        ]}
      />
    </Section>
  );
}

function Reports() {
  const can = useCan();
  const { values, set } = useFilters(['tab', 'from', 'to'] as const);
  const range: Range = { from: values.from || undefined, to: values.to || undefined };
  const exportable = can(P.REPORTS_EXPORT);
  return (
    <>
      <PageHeader
        title="Reports"
        description="Dates are Lagos calendar days; the last 30 days by default, up to a year."
      />
      <div role="tablist" aria-label="Report" className="mb-4 flex flex-wrap gap-2">
        {[
          ['', 'Revenue'],
          ['providers', 'Providers'],
          ['agents', 'Agents'],
        ].map(([k, label]) => (
          <Button
            key={k}
            role="tab"
            aria-selected={values.tab === k}
            size="sm"
            variant={values.tab === k ? 'primary' : 'secondary'}
            onClick={() => set({ tab: k })}
          >
            {label}
          </Button>
        ))}
      </div>
      <Toolbar>
        <FilterText
          label="From"
          type="date"
          value={values.from}
          onChange={(v) => set({ from: v })}
        />
        <FilterText label="To" type="date" value={values.to} onChange={(v) => set({ to: v })} />
        {values.from || values.to ? (
          <Link className="self-end pb-2 text-sm text-primary hover:underline" href="/reports">
            Last 30 days
          </Link>
        ) : null}
      </Toolbar>
      {values.tab === 'providers' ? (
        <ProvidersReport range={range} exportable={exportable} />
      ) : values.tab === 'agents' ? (
        <AgentsReport range={range} exportable={exportable} />
      ) : (
        <RevenueReport range={range} exportable={exportable} />
      )}
    </>
  );
}

export default function ReportsPage() {
  return (
    <Suspense>
      <Reports />
    </Suspense>
  );
}
