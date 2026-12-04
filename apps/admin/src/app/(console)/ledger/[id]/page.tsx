'use client';

import Link from 'next/link';
import { Suspense, use, useState } from 'react';
import { Button } from '@servora/ui';
import { Dialog } from '@/components/dialog';
import { PageHeader } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { dateTime, humanize, naira } from '@/lib/format';
import { useGet, useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Entry {
  id: string;
  ledgerTransactionId: string;
  kind: string;
  description: string;
  orderId: string | null;
  direction: string;
  amountKobo: string;
  balanceAfterKobo: string;
  createdAt: string;
}
interface Txn {
  id: string;
  kind: string;
  idempotencyKey: string;
  description: string;
  createdAt: string;
  entries: Array<{ account: string; direction: string; amountKobo: string }>;
}

function Transaction({ id, onClose }: { id: string | null; onClose: () => void }) {
  const q = useGet<Txn>(`/admin/ledger/transactions/${id}`, {}, id !== null);
  return (
    <Dialog
      open={id !== null}
      title="Ledger transaction"
      description={q.data ? `${q.data.description} · ${dateTime(q.data.createdAt)}` : undefined}
      onClose={onClose}
      wide
    >
      <p className="font-mono text-xs text-muted-foreground">{q.data?.idempotencyKey}</p>
      <DataTable
        caption="Entries"
        rows={q.data?.entries}
        loading={q.isLoading}
        rowKey={(e) => `${e.account}-${e.direction}`}
        columns={[
          {
            key: 'a',
            header: 'Account',
            cell: (e) => <span className="font-mono text-xs">{e.account}</span>,
          },
          {
            key: 'd',
            header: 'Debit',
            align: 'right',
            cell: (e) => (e.direction === 'DEBIT' ? naira(e.amountKobo) : ''),
          },
          {
            key: 'c',
            header: 'Credit',
            align: 'right',
            cell: (e) => (e.direction === 'CREDIT' ? naira(e.amountKobo) : ''),
          },
        ]}
      />
    </Dialog>
  );
}

function Entries({ id }: { id: string }) {
  const { values, set, page } = useFilters([] as const);
  void values;
  const q = useList<Entry>(`/admin/ledger/accounts/${id}/entries`, { page, pageSize: 50 });
  const [txn, setTxn] = useState<string | null>(null);
  return (
    <>
      <PageHeader
        back={{ href: '/ledger', label: 'Ledger' }}
        title="Account entries"
        description="Newest first. Open a line to see the whole transaction."
      />
      <div className="grid gap-3">
        <DataTable
          caption="Account entries"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(e) => e.id}
          empty="No entries yet."
          columns={[
            { key: 'w', header: 'When', cell: (e) => dateTime(e.createdAt) },
            {
              key: 'k',
              header: 'What',
              cell: (e) => (
                <Button size="sm" variant="link" onClick={() => setTxn(e.ledgerTransactionId)}>
                  {e.description || humanize(e.kind.replaceAll('.', '_'))}
                </Button>
              ),
            },
            {
              key: 'o',
              header: 'Order',
              wide: true,
              cell: (e) =>
                e.orderId ? (
                  <Link className="text-primary hover:underline" href={`/orders/${e.orderId}`}>
                    Open
                  </Link>
                ) : (
                  '—'
                ),
            },
            {
              key: 'd',
              header: 'Debit',
              align: 'right',
              cell: (e) => (e.direction === 'DEBIT' ? naira(e.amountKobo) : ''),
            },
            {
              key: 'c',
              header: 'Credit',
              align: 'right',
              cell: (e) => (e.direction === 'CREDIT' ? naira(e.amountKobo) : ''),
            },
            {
              key: 'b',
              header: 'Balance after',
              align: 'right',
              cell: (e) => naira(e.balanceAfterKobo),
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
      <Transaction id={txn} onClose={() => setTxn(null)} />
    </>
  );
}

export default function LedgerAccountPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <Suspense>
      <Entries id={id} />
    </Suspense>
  );
}
