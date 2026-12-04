'use client';

import Link from 'next/link';
import { use } from 'react';
import { AGENT_TIERS, PERMISSIONS as P } from '@servora/shared';
import { Alert, Skeleton } from '@servora/ui';
import { ActionButton, reasonField } from '@/components/action';
import { PageHeader, Section, Status } from '@/components/page';
import { DataTable, Facts } from '@/components/table';
import { errorMessage } from '@/lib/api';
import { useCan } from '@/lib/auth';
import { dateTime, humanize, naira } from '@/lib/format';
import { useGet, useList } from '@/lib/hooks';

interface AgentDetail {
  id: string;
  businessName: string;
  status: string;
  statusReason: string | null;
  tier: string;
  referralCode: string;
  phone: string | null;
  email: string | null;
  appliedAt: string;
  approvedAt: string | null;
  businessAddress: { line?: string; city?: string; state?: string };
  verificationNotes: string | null;
  applicant: { name: string; phoneVerified: boolean };
  referredBy: { id: string; businessName: string } | null;
  approvedBy: string | null;
  deliveredOrders: number;
  referredCustomers: number;
}

interface Commission {
  id: string;
  orderNumber?: string;
  orderId: string;
  kind: string;
  status: string;
  amountKobo: string;
  baseKobo: string;
  availableAt: string;
  createdAt: string;
}

export default function AgentPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const can = useCan();
  const path = `/admin/agents/${id}`;
  const a = useGet<AgentDetail>(path);
  const commissions = useList<Commission>(
    '/admin/commissions',
    { agentId: id, pageSize: 10 },
    can(P.COMMISSIONS_READ),
  );
  if (a.error) return <Alert tone="danger">{errorMessage(a.error)}</Alert>;
  if (!a.data) return <Skeleton className="h-96" />;
  const agent = a.data;
  const inv = [[path], ['/admin/agents']];
  const addr = agent.businessAddress;
  return (
    <>
      <PageHeader
        back={{ href: '/agents', label: 'Agents' }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {agent.businessName} <Status value={agent.status} />
          </span>
        }
        description={`Applied ${dateTime(agent.appliedAt)} · ${humanize(agent.tier)} tier`}
        actions={
          <>
            {can(P.AGENTS_APPROVE) && agent.status === 'PENDING' ? (
              <>
                <ActionButton
                  label="Approve"
                  variant="primary"
                  description="Gives them the agent role, an agent wallet and agent prices."
                  path={`${path}/approve`}
                  fields={[
                    {
                      name: 'tier',
                      label: 'Tier',
                      type: 'select',
                      options: AGENT_TIERS,
                      initial: 'BRONZE',
                    },
                    {
                      name: 'notes',
                      label: 'Verification notes',
                      type: 'textarea',
                      maxLength: 1000,
                      hint: 'What you checked (ID, shop visit…).',
                    },
                  ]}
                  success="Agent approved."
                  invalidate={inv}
                />
                <ActionButton
                  label="Reject"
                  danger
                  path={`${path}/reject`}
                  fields={[reasonField('Reason (shown to the applicant)', 3)]}
                  success="Application rejected."
                  invalidate={inv}
                />
              </>
            ) : null}
            {can(P.AGENTS_MANAGE) && agent.status === 'APPROVED' ? (
              <>
                <ActionButton
                  label="Change tier"
                  path={`${path}/tier`}
                  fields={[
                    {
                      name: 'tier',
                      label: 'New tier',
                      type: 'select',
                      required: true,
                      options: AGENT_TIERS,
                      initial: agent.tier,
                    },
                    reasonField('Reason', 3),
                  ]}
                  success="Tier changed."
                  invalidate={inv}
                />
                <ActionButton
                  label="Suspend"
                  danger
                  description="They can no longer buy at agent prices or earn commission until reinstated."
                  path={`${path}/suspend`}
                  fields={[reasonField('Reason', 3)]}
                  success="Agent suspended."
                  invalidate={inv}
                />
              </>
            ) : null}
            {can(P.AGENTS_MANAGE) && agent.status === 'SUSPENDED' ? (
              <ActionButton
                label="Reinstate"
                path={`${path}/reinstate`}
                fields={[reasonField('Reason', 3)]}
                success="Agent reinstated."
                invalidate={inv}
              />
            ) : null}
          </>
        }
      />
      <div className="grid gap-5">
        <Section title="Details">
          <Facts
            items={[
              [
                'Applicant',
                `${agent.applicant.name || '—'}${agent.applicant.phoneVerified ? '' : ' (phone not verified)'}`,
              ],
              ['Phone', agent.phone ?? '—'],
              ['Email', agent.email ?? '—'],
              ['Address', [addr.line, addr.city, addr.state].filter(Boolean).join(', ') || '—'],
              [
                'Referral code',
                <span key="c" className="font-mono">
                  {agent.referralCode}
                </span>,
              ],
              [
                'Recruited by',
                agent.referredBy ? (
                  <Link
                    key="r"
                    className="text-primary hover:underline"
                    href={`/agents/${agent.referredBy.id}`}
                  >
                    {agent.referredBy.businessName}
                  </Link>
                ) : (
                  '—'
                ),
              ],
              [
                'Approved',
                agent.approvedAt
                  ? `${dateTime(agent.approvedAt)} by ${agent.approvedBy ?? '—'}`
                  : '—',
              ],
              ['Status reason', agent.statusReason ?? '—'],
              ['Delivered orders', agent.deliveredOrders.toLocaleString('en-NG')],
              ['Customers referred', agent.referredCustomers.toLocaleString('en-NG')],
              ['Verification notes', agent.verificationNotes ?? '—'],
            ]}
          />
        </Section>
        {can(P.COMMISSIONS_READ) ? (
          <Section
            title="Latest commissions"
            actions={
              <Link
                className="text-sm font-medium text-primary hover:underline"
                href={`/commissions?agentId=${id}`}
              >
                All commissions
              </Link>
            }
          >
            <DataTable
              caption="Latest commissions"
              rows={commissions.data?.data}
              loading={commissions.isLoading}
              error={commissions.error}
              rowKey={(c) => c.id}
              empty="No commissions yet."
              columns={[
                { key: 'k', header: 'Kind', cell: (c) => humanize(c.kind) },
                { key: 's', header: 'Status', cell: (c) => <Status value={c.status} /> },
                { key: 'a', header: 'Amount', align: 'right', cell: (c) => naira(c.amountKobo) },
                {
                  key: 'o',
                  header: 'Order',
                  cell: (c) => (
                    <Link className="text-primary hover:underline" href={`/orders/${c.orderId}`}>
                      {c.orderNumber ?? 'Open'}
                    </Link>
                  ),
                },
                { key: 'c', header: 'Earned', wide: true, cell: (c) => dateTime(c.createdAt) },
              ]}
            />
          </Section>
        ) : null}
      </div>
    </>
  );
}
