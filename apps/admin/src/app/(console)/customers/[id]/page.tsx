'use client';

import { use } from 'react';
import { PERMISSIONS as P, ROLE_CODES } from '@servora/shared';
import { Alert, Skeleton } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { PageHeader, Section, Status } from '@/components/page';
import { DataTable, Facts } from '@/components/table';
import { WalletsTable } from '@/components/wallets-table';
import { errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { dateTime, naira, phoneDisplay } from '@/lib/format';
import { useGet, useList } from '@/lib/hooks';
import { type AdminOrder, beneficiaryText } from '@/lib/orders';
import { type AdminUser, type AdminWallet, fullName } from '@/lib/people';

export default function CustomerPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const can = useCan();
  const path = `/admin/users/${id}`;
  const u = useGet<AdminUser>(path);
  const wallets = useList<AdminWallet>('/admin/wallets', { userId: id }, can(P.WALLETS_READ));
  const orders = useList<AdminOrder>(
    '/admin/orders',
    { userId: id, pageSize: 10 },
    can(P.ORDERS_READ),
  );
  if (u.error) return <Alert tone="danger">{errorMessage(u.error)}</Alert>;
  if (!u.data) return <Skeleton className="h-96" />;
  const user = u.data;
  const staff = user.roles.some((r) => !['CUSTOMER', 'AGENT', 'PARTNER'].includes(r));
  const inv = [[path], ['/admin/users']];
  return (
    <>
      <PageHeader
        back={{ href: staff ? '/staff' : '/customers', label: staff ? 'Staff' : 'Customers' }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {fullName(user)} <Status value={user.status} />
          </span>
        }
        description={`Joined ${dateTime(user.createdAt)}`}
        actions={
          <>
            {can(P.CUSTOMERS_MANAGE) &&
            (!staff || can(P.STAFF_MANAGE)) &&
            user.status === 'ACTIVE' ? (
              <ActionButton
                label="Suspend"
                danger
                description="Signs them out everywhere and blocks sign-in until reactivated."
                path={`${path}/suspend`}
                fields={[reasonField()]}
                success="Account suspended."
                invalidate={inv}
              />
            ) : null}
            {can(P.CUSTOMERS_MANAGE) &&
            (!staff || can(P.STAFF_MANAGE)) &&
            user.status === 'SUSPENDED' ? (
              <ActionButton
                label="Reactivate"
                path={`${path}/reactivate`}
                fields={[reasonField()]}
                success="Account reactivated."
                invalidate={inv}
              />
            ) : null}
            {can(P.ROLES_MANAGE) ? (
              <ActionButton
                label="Change roles"
                description="Replaces all roles. The person is signed out so the change applies at once."
                path={`${path}/roles`}
                method="PUT"
                fields={[
                  {
                    name: 'roles',
                    label: 'Roles (comma separated)',
                    type: 'text',
                    required: true,
                    initial: user.roles.join(', '),
                    hint: `Available: ${ROLE_CODES.join(', ')}`,
                  },
                  reasonField(),
                ]}
                body={(v) => ({
                  roles: String(v.roles)
                    .split(',')
                    .map((r) => r.trim().toUpperCase())
                    .filter(Boolean),
                  reason: v.reason,
                })}
                success="Roles updated."
                invalidate={inv}
              />
            ) : null}
          </>
        }
      />
      <div className="grid gap-5">
        <Section title="Account">
          <Facts
            items={[
              [
                'Phone',
                `${phoneDisplay(user.phone)}${user.phone ? (user.phoneVerified ? ' (verified)' : ' (not verified)') : ''}`,
              ],
              ['Email', user.email ?? '—'],
              ['Roles', user.roles.join(', ')],
              ['Two-step verification', user.mfaEnabled ? 'On' : 'Off'],
              ['Last sign-in', dateTime(user.lastLoginAt)],
              ['Locked until', dateTime(user.lockedUntil)],
            ]}
          />
        </Section>
        {can(P.WALLETS_READ) ? (
          <Section title="Wallets">
            <WalletsTable
              rows={wallets.data?.data}
              loading={wallets.isLoading}
              error={wallets.error}
              invalidate={[['/admin/wallets']]}
            />
          </Section>
        ) : null}
        {can(P.ORDERS_READ) ? (
          <Section title="Recent orders">
            <DataTable
              caption="Recent orders"
              rows={orders.data?.data}
              loading={orders.isLoading}
              error={orders.error}
              rowKey={(o) => o.id}
              rowHref={(o) => `/orders/${o.id}`}
              empty="No orders yet."
              columns={[
                { key: 'n', header: 'Order', cell: (o) => o.orderNumber },
                { key: 's', header: 'Status', cell: (o) => <Status value={o.status} /> },
                { key: 'svc', header: 'Service', cell: (o) => o.service },
                {
                  key: 'b',
                  header: 'For',
                  wide: true,
                  cell: (o) => beneficiaryText(o.beneficiary),
                },
                { key: 't', header: 'Total', align: 'right', cell: (o) => naira(o.totalKobo) },
                { key: 'c', header: 'Created', wide: true, cell: (o) => dateTime(o.createdAt) },
              ]}
            />
          </Section>
        ) : null}
      </div>
    </>
  );
}
