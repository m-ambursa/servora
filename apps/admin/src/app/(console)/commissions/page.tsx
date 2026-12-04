'use client';

import Link from 'next/link';
import { Suspense, useState } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Button } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { Dialog } from '@/components/dialog';
import { FilterSelect, PageHeader, Section, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { useCan } from '@/lib/auth';
import { dateTime, humanize, naira } from '@/lib/format';
import { useGet, useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';
import { RuleForm } from './rule-form';

interface Commission {
  id: string;
  orderId: string;
  orderNumber: string | null;
  kind: string;
  baseKobo: string;
  amountKobo: string;
  status: string;
  availableAt: string;
  creditedAt: string | null;
  reversedAt: string | null;
  reversalReason: string | null;
  createdAt: string;
  agentId: string;
  agentBusinessName: string;
}
interface Rule {
  id: string;
  serviceId: string;
  productId: string | null;
  agentTier: string | null;
  kind: string;
  name: string | null;
  bps: number | null;
  flatKobo: string | null;
  capKobo: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
}
interface Targets {
  services: Array<{ id: string; name: string; products: Array<{ id: string; name: string }> }>;
}

function ruleText(r: Rule) {
  const parts = [];
  if (r.bps) parts.push(`${r.bps / 100}%`);
  if (r.flatKobo && r.flatKobo !== '0') parts.push(naira(r.flatKobo));
  return `${parts.join(' + ')}${r.capKobo ? ` (max ${naira(r.capKobo)})` : ''}`;
}

function Rules() {
  const can = useCan();
  const [open, setOpen] = useState(false);
  const [now] = useState(() => new Date().toISOString());
  const rules = useGet<Rule[]>('/admin/commissions/rules', { activeAt: now });
  const upcoming = useGet<Rule[]>('/admin/commissions/rules');
  const targets = useGet<Targets>('/admin/commissions/rules/targets');
  const svc = new Map(targets.data?.services.map((s) => [s.id, s.name]));
  const prod = new Map(
    targets.data?.services.flatMap((s) => s.products.map((p) => [p.id, p.name] as const)),
  );
  const future = (upcoming.data ?? []).filter((r) => r.effectiveFrom > now);
  const columns = [
    { key: 'k', header: 'Kind', cell: (r: Rule) => humanize(r.kind) },
    {
      key: 's',
      header: 'Applies to',
      cell: (r: Rule) =>
        [
          svc.get(r.serviceId) ?? 'Service',
          r.productId ? (prod.get(r.productId) ?? 'one product') : 'all products',
          r.agentTier ? `${humanize(r.agentTier)} tier` : 'all tiers',
        ].join(' · '),
    },
    { key: 'r', header: 'Commission', cell: (r: Rule) => ruleText(r) },
    { key: 'f', header: 'From', wide: true, cell: (r: Rule) => dateTime(r.effectiveFrom) },
    { key: 't', header: 'Until', wide: true, cell: (r: Rule) => dateTime(r.effectiveTo) },
    {
      key: 'x',
      header: '',
      cell: (r: Rule) =>
        can(P.COMMISSIONS_MANAGE) ? (
          <ActionButton
            label="Retire"
            danger
            description="Ends this rule now (or removes it if it has not started). Needs a second approver."
            path={`/admin/commissions/rules/${r.id}/retire`}
            fields={[reasonField('Reason', 3)]}
            success="Retirement requested. It needs a second approver."
            invalidate={[['/admin/approvals']]}
          />
        ) : null,
    },
  ];
  return (
    <div className="grid gap-5">
      <Section
        title="Rules in effect now"
        actions={
          can(P.COMMISSIONS_MANAGE) ? (
            <Button size="sm" onClick={() => setOpen(true)}>
              New rule
            </Button>
          ) : null
        }
      >
        <p className="text-sm text-muted-foreground">
          The most specific rule wins: product and tier, then product, then tier, then the whole
          service. Rules are never edited; add a new one with a later start, or retire the old one.
        </p>
        <DataTable
          caption="Rules in effect"
          rows={rules.data}
          loading={rules.isLoading}
          error={rules.error}
          rowKey={(r) => r.id}
          empty="No commission rules in effect."
          columns={columns}
        />
      </Section>
      {future.length ? (
        <Section title="Starting later">
          <DataTable caption="Future rules" rows={future} rowKey={(r) => r.id} columns={columns} />
        </Section>
      ) : null}
      <Dialog
        open={open}
        title="New commission rule"
        description="Preview what it pays, then send it for approval."
        onClose={() => setOpen(false)}
        wide
      >
        <RuleForm onDone={() => setOpen(false)} />
      </Dialog>
    </div>
  );
}

function Commissions() {
  const can = useCan();
  const { values, set, page } = useFilters(['tab', 'status', 'agentId'] as const);
  const q = useList<Commission>(
    '/admin/commissions',
    { page, status: values.status, agentId: values.agentId },
    values.tab !== 'rules',
  );
  return (
    <>
      <PageHeader
        title="Commissions"
        description="Commission paid to agents on their sales and on referred customers' purchases."
      />
      <div role="tablist" aria-label="Commission views" className="mb-4 flex gap-2">
        {[
          ['', 'Commissions'],
          ['rules', 'Rules'],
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
      {values.tab === 'rules' ? (
        <Rules />
      ) : (
        <>
          <Toolbar>
            <FilterSelect
              label="Status"
              value={values.status}
              onChange={(v) => set({ status: v })}
              options={['PENDING', 'CREDITED', 'REVERSED']}
            />
            {values.agentId ? (
              <Button size="sm" variant="secondary" onClick={() => set({ agentId: '' })}>
                Show all agents
              </Button>
            ) : null}
          </Toolbar>
          <div className="grid gap-3">
            <DataTable
              caption="Commissions"
              rows={q.data?.data}
              loading={q.isLoading}
              error={q.error}
              rowKey={(c) => c.id}
              empty="No commissions match these filters."
              columns={[
                {
                  key: 'a',
                  header: 'Agent',
                  cell: (c) => (
                    <Link className="text-primary hover:underline" href={`/agents/${c.agentId}`}>
                      {c.agentBusinessName}
                    </Link>
                  ),
                },
                { key: 'k', header: 'Kind', cell: (c) => humanize(c.kind) },
                {
                  key: 'o',
                  header: 'Order',
                  wide: true,
                  cell: (c) => (
                    <Link className="text-primary hover:underline" href={`/orders/${c.orderId}`}>
                      {c.orderNumber ?? 'Open'}
                    </Link>
                  ),
                },
                {
                  key: 'b',
                  header: 'Sale',
                  align: 'right',
                  wide: true,
                  cell: (c) => naira(c.baseKobo),
                },
                {
                  key: 'm',
                  header: 'Commission',
                  align: 'right',
                  cell: (c) => naira(c.amountKobo),
                },
                { key: 's', header: 'Status', cell: (c) => <Status value={c.status} /> },
                {
                  key: 'd',
                  header: 'Pays out',
                  wide: true,
                  cell: (c) =>
                    c.status === 'PENDING'
                      ? dateTime(c.availableAt)
                      : c.status === 'CREDITED'
                        ? dateTime(c.creditedAt)
                        : (c.reversalReason ?? '—'),
                },
                {
                  key: 'x',
                  header: '',
                  cell: (c) =>
                    can(P.COMMISSIONS_MANAGE) && c.status !== 'REVERSED' ? (
                      <ActionButton
                        label="Reverse"
                        danger
                        description={
                          c.status === 'CREDITED'
                            ? 'Takes the amount back from the agent wallet; anything it cannot cover is recorded as owed.'
                            : 'Cancels this commission before it is paid.'
                        }
                        path={`/admin/commissions/${c.id}/reverse`}
                        fields={[reasonField('Reason', 3)]}
                        success="Commission reversed."
                        invalidate={[['/admin/commissions']]}
                      />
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
          </div>
        </>
      )}
    </>
  );
}

export default function CommissionsPage() {
  return (
    <Suspense>
      <Commissions />
    </Suspense>
  );
}
