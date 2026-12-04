'use client';

import Link from 'next/link';
import { use } from 'react';
import { PERMISSIONS as P } from '@servora/shared';
import { Alert, Skeleton } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { PageHeader, Section, Status } from '@/components/page';
import { DataTable, Facts } from '@/components/table';
import { errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { dateTime, humanize, naira } from '@/lib/format';
import { useGet } from '@/lib/hooks';

interface OrgDetail {
  id: string;
  name: string;
  rcNumber: string | null;
  status: string;
  statusReason: string | null;
  billingEmail: string | null;
  address: { line?: string; city?: string; state?: string };
  verifiedAt: string | null;
  createdAt: string;
  walletId: string | null;
  walletBalanceKobo: string;
  members: Array<{
    userId: string;
    role: string;
    name: string;
    phone: string | null;
    email: string | null;
  }>;
}

export default function BusinessPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const can = useCan();
  const path = `/admin/organizations/${id}`;
  const q = useGet<OrgDetail>(path);
  if (q.error) return <Alert tone="danger">{errorMessage(q.error)}</Alert>;
  if (!q.data) return <Skeleton className="h-96" />;
  const o = q.data;
  const manage = can(P.CUSTOMERS_MANAGE);
  const inv = [[path], ['/admin/organizations']];
  return (
    <>
      <PageHeader
        back={{ href: '/businesses', label: 'Business accounts' }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {o.name} <Status value={o.status} />
          </span>
        }
        description={`Opened ${dateTime(o.createdAt)}`}
        actions={
          manage ? (
            <>
              {o.status === 'PENDING_VERIFICATION' ? (
                <>
                  <ActionButton
                    label="Verify"
                    variant="primary"
                    description="Confirms the CAC registration matches and turns on the business wallet. The owners are notified."
                    path={`${path}/verify`}
                    success="Business verified."
                    invalidate={inv}
                  />
                  <ActionButton
                    label="Reject"
                    danger
                    path={`${path}/reject`}
                    fields={[reasonField('Reason (shown to the owners)', 3)]}
                    success="Business rejected."
                    invalidate={inv}
                  />
                </>
              ) : null}
              {o.status === 'ACTIVE' ? (
                <ActionButton
                  label="Suspend"
                  danger
                  description="Members can no longer buy from or fund the business wallet."
                  path={`${path}/suspend`}
                  fields={[reasonField('Reason', 3)]}
                  success="Business suspended."
                  invalidate={inv}
                />
              ) : null}
              {o.status === 'SUSPENDED' ? (
                <ActionButton
                  label="Reinstate"
                  path={`${path}/reinstate`}
                  fields={[reasonField('Reason', 3)]}
                  success="Business reinstated."
                  invalidate={inv}
                />
              ) : null}
            </>
          ) : null
        }
      />
      <div className="grid gap-5">
        <Section title="Details">
          <Facts
            items={[
              ['RC number', o.rcNumber ?? '—'],
              ['Billing email', o.billingEmail ?? '—'],
              [
                'Address',
                [o.address.line, o.address.city, o.address.state].filter(Boolean).join(', ') || '—',
              ],
              ['Verified', dateTime(o.verifiedAt)],
              ['Status reason', o.statusReason ?? '—'],
              [
                'Wallet balance',
                o.walletId ? (
                  <strong key="b">{naira(o.walletBalanceKobo)}</strong>
                ) : (
                  'No wallet yet'
                ),
              ],
            ]}
          />
          {o.walletId && can(P.WALLETS_READ) ? (
            <Link
              className="text-sm font-medium text-primary hover:underline"
              href={`/wallets?organizationId=${o.id}`}
            >
              Open wallet
            </Link>
          ) : null}
        </Section>
        <Section title="Members">
          <DataTable
            caption="Members"
            rows={o.members}
            rowKey={(m) => m.userId}
            rowHref={(m) => `/customers/${m.userId}`}
            columns={[
              { key: 'n', header: 'Name', cell: (m) => m.name || '—' },
              { key: 'r', header: 'Role', cell: (m) => humanize(m.role) },
              { key: 'p', header: 'Phone', cell: (m) => m.phone ?? '—' },
              { key: 'e', header: 'Email', wide: true, cell: (m) => m.email ?? '—' },
            ]}
          />
        </Section>
      </div>
    </>
  );
}
