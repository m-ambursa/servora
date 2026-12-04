'use client';

import { Suspense } from 'react';
import { FilterSelect, PageHeader, Toolbar } from '@/components/page';
import { DataTable, Pager } from '@/components/table';
import { humanize, naira } from '@/lib/format';
import { useList } from '@/lib/hooks';
import { useFilters } from '@/lib/use-filters';

interface Account {
  id: string;
  code: string;
  name: string;
  type: string;
  normalSide: string;
  balanceKobo: string;
  allowNegative: boolean;
}

const PREFIXES = [
  { value: 'ASSET:', label: 'Assets' },
  { value: 'LIABILITY:', label: 'Liabilities (incl. wallets and escrow)' },
  { value: 'LIABILITY:WALLET:', label: 'Wallets only' },
  { value: 'REVENUE:', label: 'Revenue' },
  { value: 'EXPENSE:', label: 'Expenses' },
  { value: 'EQUITY:', label: 'Equity' },
];

function Ledger() {
  const { values, set, page } = useFilters(['codePrefix'] as const);
  const q = useList<Account>('/admin/ledger/accounts', {
    page,
    codePrefix: values.codePrefix,
    pageSize: 50,
  });
  return (
    <>
      <PageHeader
        title="Ledger"
        description="Double-entry accounts. Balances are kept by the database and every entry is permanent; corrections are new entries."
      />
      <Toolbar>
        <FilterSelect
          label="Accounts"
          value={values.codePrefix}
          onChange={(v) => set({ codePrefix: v })}
          options={PREFIXES}
        />
      </Toolbar>
      <div className="grid gap-3">
        <DataTable
          caption="Ledger accounts"
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          rowKey={(a) => a.id}
          rowHref={(a) => `/ledger/${a.id}`}
          columns={[
            {
              key: 'c',
              header: 'Code',
              cell: (a) => <span className="font-mono text-xs">{a.code}</span>,
            },
            { key: 'n', header: 'Name', wide: true, cell: (a) => a.name },
            { key: 't', header: 'Type', cell: (a) => humanize(a.type) },
            { key: 'b', header: 'Balance', align: 'right', cell: (a) => naira(a.balanceKobo) },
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

export default function LedgerPage() {
  return (
    <Suspense>
      <Ledger />
    </Suspense>
  );
}
