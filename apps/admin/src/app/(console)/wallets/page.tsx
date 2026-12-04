'use client';

import { Suspense } from 'react';
import { Button } from '@servora/ui';
import { FilterSelect, PageHeader, Toolbar } from '@/components/page';
import { Pager } from '@/components/table';
import { WalletsTable } from '@/components/wallets-table';
import { useList } from '@/lib/hooks';
import type { AdminWallet } from '@/lib/people';
import { useFilters } from '@/lib/use-filters';

function Wallets() {
  const { values, set, page } = useFilters(['type', 'userId', 'organizationId'] as const);
  const q = useList<AdminWallet>('/admin/wallets', {
    page,
    type: values.type,
    userId: values.userId,
    organizationId: values.organizationId,
  });
  return (
    <>
      <PageHeader
        title="Wallets"
        description="Closed-loop wallets: balances come from the ledger. Adjustments are recorded against the adjustments expense account and need a second approver above the threshold."
      />
      <Toolbar>
        <FilterSelect
          label="Type"
          value={values.type}
          onChange={(v) => set({ type: v })}
          options={['CUSTOMER', 'AGENT', 'ORGANIZATION']}
        />
        {values.userId || values.organizationId ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() => set({ userId: '', organizationId: '' })}
          >
            Show all wallets
          </Button>
        ) : null}
      </Toolbar>
      <div className="grid gap-3">
        <WalletsTable
          rows={q.data?.data}
          loading={q.isLoading}
          error={q.error}
          invalidate={[['/admin/wallets']]}
          showOwner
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

export default function WalletsPage() {
  return (
    <Suspense>
      <Wallets />
    </Suspense>
  );
}
