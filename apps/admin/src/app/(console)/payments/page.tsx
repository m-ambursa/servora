'use client';

import Link from 'next/link';
import { Suspense } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { ActionButton } from '@/components/action';
import { FilterSelect, FilterText, PageHeader, Status, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { useCan } from '@/lib/auth';
import { dateTime, humanize, naira } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Payment {
  id: string;
  reference: string;
  purpose: string;
  gateway: string;
  status: string;
  orderId: string | null;
  walletId: string | null;
  expectedKobo: string;
  paidKobo: string | null;
  feeKobo: string | null;
  failureReason: string | null;
  verifiedAt: string | null;
  createdAt: string;
}

const STATUSES = ['INITIALIZED', 'PENDING', 'SUCCESS', 'FAILED', 'ABANDONED', 'REQUIRES_REVIEW'];

function Payments() {
  const can = useCan();
  const { values, set, page } = useFilters(['status', 'reference'] as const);
  const q = useList<Payment>('/admin/payments', {
    page,
    status: values.status,
    reference: values.reference,
  });
  return (
    <>
      <PageHeader
        title="Payments"
        description="Every card, transfer and wallet payment. Verify re-checks a payment with the gateway; it never marks anything paid by itself."
      />
      <Toolbar>
        <FilterText
          label="Reference"
          value={values.reference}
          onChange={(v) => set({ reference: v })}
        />
        <FilterSelect
          label="Status"
          value={values.status}
          onChange={(v) => set({ status: v })}
          options={STATUSES}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Payments"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(p) => p.id}
          empty="No payments match these filters."
          columns={[
            {
              key: 'r',
              header: 'Reference',
              cell: (p) => <span className="font-mono text-xs">{p.reference}</span>,
            },
            {
              key: 'pu',
              header: 'For',
              cell: (p) =>
                p.orderId ? (
                  <Link className="text-primary hover:underline" href={`/orders/${p.orderId}`}>
                    Order
                  </Link>
                ) : (
                  humanize(p.purpose)
                ),
            },
            { key: 'g', header: 'Gateway', wide: true, cell: (p) => p.gateway },
            { key: 's', header: 'Status', cell: (p) => <Status value={p.status} /> },
            { key: 'e', header: 'Expected', align: 'right', cell: (p) => naira(p.expectedKobo) },
            { key: 'p', header: 'Paid', align: 'right', cell: (p) => naira(p.paidKobo) },
            { key: 'c', header: 'Created', wide: true, cell: (p) => dateTime(p.createdAt) },
            {
              key: 'a',
              header: '',
              cell: (p) =>
                can(P.PAYMENTS_MANAGE) &&
                ['INITIALIZED', 'PENDING', 'REQUIRES_REVIEW'].includes(p.status) &&
                p.gateway !== 'WALLET' ? (
                  <ActionButton
                    label="Verify"
                    title={`Verify ${p.reference}`}
                    description="Asks the gateway for the current state of this payment and applies it."
                    path={`/admin/payments/${encodeURIComponent(p.reference)}/verify`}
                    success="Checked with the gateway."
                    invalidate={[['/admin/payments']]}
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
  );
}

export default function PaymentsPage() {
  return (
    <Suspense>
      <Payments />
    </Suspense>
  );
}
