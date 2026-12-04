'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { use, useState } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Alert, Button, Skeleton, useToast } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { PageHeader, Section, Status } from '@/components/page';
import { DataTable, Facts } from '@/components/table';
import { api, errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { dateTime, humanize, naira } from '@/lib/format';
import { useGet } from '@/lib/hooks';
import { type AdminOrderDetail, beneficiaryText } from '@/lib/orders';

function TokenReveal({ id }: { id: string }) {
  const [token, setToken] = useState<{ token: string; units?: string | null } | null>(null);
  const reveal = useMutation({
    mutationFn: () => api<{ token: string; units?: string | null }>(`/admin/orders/${id}/token`),
    onSuccess: setToken,
  });
  if (token)
    return (
      <p className="font-mono text-lg font-semibold tracking-wider">
        {token.token}
        {token.units ? (
          <span className="ml-2 text-sm font-normal">({token.units} units)</span>
        ) : null}
      </p>
    );
  return (
    <div className="grid gap-2">
      {reveal.isError ? <Alert tone="danger">{errorMessage(reveal.error)}</Alert> : null}
      <Button
        size="sm"
        variant="secondary"
        loading={reveal.isPending}
        onClick={() => reveal.mutate()}
      >
        Reveal token (audited)
      </Button>
    </div>
  );
}

export default function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const can = useCan();
  const qc = useQueryClient();
  const toast = useToast();
  const path = `/admin/orders/${id}`;
  const q = useGet<AdminOrderDetail>(path);
  const requery = useMutation({
    mutationFn: () => api<unknown>(`${path}/requery`, { method: 'POST' }),
    onSuccess: async () => {
      toast('Requery sent to the provider.', 'success');
      await qc.invalidateQueries({ queryKey: [path] });
    },
    onError: (e) => toast(errorMessage(e), 'danger'),
  });
  const o = q.data;
  if (q.error) return <Alert tone="danger">{errorMessage(q.error)}</Alert>;
  if (!o) return <Skeleton className="h-96" />;
  const manage = can(P.ORDERS_MANAGE);
  const inv = [[path], ['/admin/orders']];
  const attempt = o.providerTransactions.at(-1);
  const delivered = o.status === 'SUCCESS';
  const hasToken = delivered && o.service.toLowerCase().includes('electric');

  return (
    <>
      <PageHeader
        back={{ href: '/orders', label: 'Orders' }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {o.orderNumber} <Status value={o.status} />
          </span>
        }
        description={`${o.service} · ${humanize(o.channel)} · created ${dateTime(o.createdAt)}`}
        actions={
          manage ? (
            <>
              {attempt && ['PENDING', 'UNKNOWN'].includes(attempt.status) ? (
                <Button
                  size="sm"
                  variant="secondary"
                  loading={requery.isPending}
                  onClick={() => requery.mutate()}
                >
                  Requery provider
                </Button>
              ) : null}
              {o.status === 'REQUIRES_REVIEW' ? (
                <ActionButton
                  label="Resolve"
                  title="Resolve this order"
                  description="Only after confirming the outcome with the provider. Failed refunds the customer in full."
                  path={`${path}/resolve`}
                  fields={[
                    {
                      name: 'outcome',
                      label: 'Outcome confirmed by the provider',
                      type: 'select',
                      required: true,
                      options: [
                        { value: 'SUCCESS', label: 'Delivered' },
                        { value: 'FAILED', label: 'Not delivered (refund)' },
                      ],
                    },
                    reasonField('What the provider confirmed', 10),
                  ]}
                  success="Order resolved."
                  invalidate={inv}
                />
              ) : null}
              {delivered ? (
                <ActionButton
                  label="Provider reversed it"
                  title="Reverse a delivered order"
                  description="Use only when the provider has reversed this transaction and refunded our float. The customer is refunded in full and commissions are reversed."
                  path={`${path}/reverse-delivery`}
                  danger
                  fields={[
                    {
                      name: 'providerReversalConfirmed',
                      label: 'I confirmed the reversal with the provider',
                      type: 'checkbox',
                      required: true,
                    },
                    reasonField('Provider reference or ticket', 10),
                  ]}
                  success="Order reversed and refund started."
                  invalidate={inv}
                />
              ) : null}
            </>
          ) : null
        }
      />
      <div className="grid gap-5">
        <Section title="Summary">
          <Facts
            items={[
              ['For', beneficiaryText(o.beneficiary)],
              [
                'Customer',
                <Link
                  key="c"
                  className="text-primary hover:underline"
                  href={`/customers/${o.userId}`}
                >
                  Open customer
                </Link>,
              ],
              ['Price', naira(o.subtotalKobo)],
              ['Fee', naira(o.feeKobo)],
              ['Total', <strong key="t">{naira(o.totalKobo)}</strong>],
              ['Payment method', humanize(o.paymentMethod)],
              ['Paid', dateTime(o.paidAt)],
              ['Completed', dateTime(o.completedAt)],
              ['Failure reason', o.failureReason ?? '—'],
              ['Cost to us', naira(o.items[0]?.unitCostKobo)],
            ]}
          />
          {hasToken && manage ? <TokenReveal id={id} /> : null}
        </Section>

        <Section title="Status history">
          <ol className="grid gap-2 text-sm">
            {o.history.map((h, i) => (
              <li key={i} className="flex flex-wrap gap-x-3">
                <span className="text-muted-foreground">{dateTime(h.at)}</span>
                <Status value={h.to} />
                <span>{h.reason}</span>
              </li>
            ))}
          </ol>
        </Section>

        <Section title="Payments">
          <DataTable
            caption="Payments for this order"
            rows={o.payments}
            rowKey={(p) => p.id}
            empty="No payment yet."
            columns={[
              {
                key: 'r',
                header: 'Reference',
                cell: (p) => <span className="font-mono text-xs">{p.reference}</span>,
              },
              { key: 'g', header: 'Gateway', cell: (p) => p.gateway },
              { key: 's', header: 'Status', cell: (p) => <Status value={p.status} /> },
              { key: 'e', header: 'Expected', align: 'right', cell: (p) => naira(p.expectedKobo) },
              { key: 'p', header: 'Paid', align: 'right', cell: (p) => naira(p.paidKobo) },
              { key: 'v', header: 'Verified', wide: true, cell: (p) => dateTime(p.verifiedAt) },
            ]}
          />
        </Section>

        <Section title="Provider attempts">
          <DataTable
            caption="Provider attempts"
            rows={o.providerTransactions}
            rowKey={(t) => t.id}
            empty="Not sent to a provider."
            columns={[
              { key: 'a', header: '#', cell: (t) => t.attemptNo },
              { key: 'p', header: 'Provider', cell: (t) => t.provider },
              { key: 's', header: 'Status', cell: (t) => <Status value={t.status} /> },
              {
                key: 'ref',
                header: 'Provider ref',
                wide: true,
                cell: (t) => (
                  <span className="font-mono text-xs">{t.providerReference ?? '—'}</span>
                ),
              },
              { key: 'rq', header: 'Requeries', align: 'right', cell: (t) => t.requeryCount },
              {
                key: 'l',
                header: 'Latency',
                align: 'right',
                wide: true,
                cell: (t) => (t.latencyMs === null ? '—' : `${t.latencyMs} ms`),
              },
            ]}
          />
        </Section>

        <Section
          title="Refunds"
          actions={
            can(P.REFUNDS_REQUEST) &&
            ['PAID', 'PROCESSING', 'REQUIRES_REVIEW', 'FAILED'].includes(o.status) &&
            o.refunds.length === 0 ? (
              <ActionButton
                label="Request refund"
                description={`A full refund of ${naira(o.totalKobo)}. A second person with refund approval must approve it.`}
                path="/admin/refunds"
                fields={[
                  {
                    name: 'destination',
                    label: 'Refund to',
                    type: 'select',
                    options: [
                      { value: 'WALLET', label: 'Customer wallet' },
                      { value: 'ORIGINAL_METHOD', label: 'Original payment method' },
                    ],
                  },
                  reasonField('Reason', 10),
                ]}
                body={(v) => ({
                  orderId: id,
                  reason: v.reason,
                  ...(v.destination ? { destination: v.destination } : {}),
                })}
                success="Refund requested. It now needs approval."
                invalidate={[[path], ['/admin/refunds']]}
              />
            ) : null
          }
        >
          <DataTable
            caption="Refunds"
            rows={o.refunds}
            rowKey={(r) => r.id}
            empty="No refunds."
            columns={[
              { key: 'a', header: 'Amount', cell: (r) => naira(r.amountKobo) },
              { key: 's', header: 'Status', cell: (r) => <Status value={r.status} /> },
              { key: 'd', header: 'To', cell: (r) => humanize(r.destination) },
              { key: 'r', header: 'Reason', wide: true, cell: (r) => r.reason },
              { key: 'c', header: 'Requested', wide: true, cell: (r) => dateTime(r.createdAt) },
            ]}
          />
        </Section>
      </div>
    </>
  );
}
