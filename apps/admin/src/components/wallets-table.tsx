'use client';

import Link from 'next/link';
import { PERMISSIONS as P } from '@servora/shared';
import { ActionButton } from '@/components/action';
import { Status } from '@/components/page';
import { DataTable } from '@/components/table';
import { useCan } from '@/lib/auth';
import { dateTime, humanize, naira } from '@/lib/format';
import type { AdminWallet } from '@/lib/people';

/** Wallets with their balance, ledger entries and the manual adjustment action. */
export function WalletsTable({
  rows,
  loading,
  error,
  invalidate,
  showOwner,
}: {
  rows: AdminWallet[] | undefined;
  loading?: boolean;
  error?: unknown;
  invalidate: unknown[][];
  showOwner?: boolean;
}) {
  const can = useCan();
  return (
    <DataTable
      caption="Wallets"
      rows={rows}
      loading={loading}
      error={error}
      rowKey={(w) => w.id}
      empty="No wallets."
      columns={[
        { key: 't', header: 'Type', cell: (w) => humanize(w.type) },
        ...(showOwner
          ? [
              {
                key: 'o',
                header: 'Owner',
                cell: (w: AdminWallet) =>
                  w.organizationId ? (
                    <Link
                      className="text-primary hover:underline"
                      href={`/businesses/${w.organizationId}`}
                    >
                      Business
                    </Link>
                  ) : w.userId ? (
                    <Link className="text-primary hover:underline" href={`/customers/${w.userId}`}>
                      Customer
                    </Link>
                  ) : (
                    '—'
                  ),
              },
            ]
          : []),
        { key: 's', header: 'Status', cell: (w) => <Status value={w.status} /> },
        {
          key: 'b',
          header: 'Balance',
          align: 'right',
          cell: (w) => <strong>{naira(w.balanceKobo)}</strong>,
        },
        { key: 'c', header: 'Opened', wide: true, cell: (w) => dateTime(w.createdAt) },
        {
          key: 'x',
          header: '',
          cell: (w) => (
            <span className="flex flex-wrap gap-2">
              {can(P.LEDGER_READ) ? (
                <Link
                  className="text-sm font-medium text-primary hover:underline"
                  href={`/ledger/${w.ledgerAccountId}`}
                >
                  Entries
                </Link>
              ) : null}
              {can(P.WALLETS_ADJUST) ? (
                <ActionButton
                  label="Adjust"
                  title="Manual wallet adjustment"
                  description="Credits or debits this wallet against the adjustments expense account. Large amounts need a second approver."
                  path={`/admin/wallets/${w.id}/adjustments`}
                  fields={[
                    {
                      name: 'direction',
                      label: 'Direction',
                      type: 'select',
                      required: true,
                      options: [
                        { value: 'CREDIT', label: 'Credit (add money)' },
                        { value: 'DEBIT', label: 'Debit (take money)' },
                      ],
                    },
                    { name: 'amountKobo', label: 'Amount (₦)', type: 'naira', required: true },
                    {
                      name: 'reason',
                      label: 'Reason',
                      type: 'textarea',
                      required: true,
                      minLength: 10,
                      maxLength: 500,
                      hint: 'Include the ticket or order number. Recorded in the audit log.',
                    },
                  ]}
                  success={(r) =>
                    (r as { status?: string }).status === 'PENDING_APPROVAL'
                      ? 'Adjustment requested. It needs a second approver.'
                      : 'Wallet adjusted.'
                  }
                  invalidate={invalidate}
                />
              ) : null}
            </span>
          ),
        },
      ]}
    />
  );
}
