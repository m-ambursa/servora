'use client';

import { useQuery } from '@tanstack/react-query';
import { Users } from 'lucide-react';
import { Alert, Card, CardHeader, CardTitle, EmptyState, Skeleton } from '@servora/ui';
import { AgentNav } from '@/components/agent-nav';
import { PageHeader } from '@/components/app-shell';
import { CopyButton, Stat } from '@/components/commercial-bits';
import { api, errorMessage } from '@/lib/api';
import type { Referrals } from '@/lib/commercial';
import { dateTime, naira } from '@/lib/format';

export default function ReferralsPage() {
  const q = useQuery({
    queryKey: ['agent', 'referrals'],
    queryFn: () => api<Referrals>('/agents/me/referrals'),
  });
  return (
    <>
      <PageHeader title="Referrals" description="People and agents who joined with your link." />
      <AgentNav />
      {q.isLoading ? (
        <Skeleton className="h-64" />
      ) : q.isError || !q.data ? (
        <Alert tone="danger">{errorMessage(q.error)}</Alert>
      ) : (
        <div className="grid gap-6">
          <div className="grid gap-4 sm:grid-cols-3">
            <Stat label="Customers referred" value={String(q.data.customers.length)} />
            <Stat label="Agents referred" value={String(q.data.agents.length)} />
            <Stat label="Referral commission" value={naira(q.data.earnedKobo)} />
          </div>
          <Card>
            <CardHeader>
              <CardTitle>Share your link</CardTitle>
            </CardHeader>
            <p className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border p-3">
              <span className="min-w-0 break-all font-mono text-sm">{q.data.referralLink}</span>
              <CopyButton value={q.data.referralLink} label="Referral link" />
            </p>
          </Card>
          <div className="grid gap-6 lg:grid-cols-2">
            <Card className="p-0 sm:p-0">
              <h2 className="px-5 pt-5 text-lg font-semibold">Customers</h2>
              {q.data.customers.length ? (
                <ul className="mt-2 divide-y divide-border">
                  {q.data.customers.map((c, i) => (
                    <li key={`${c.name}-${i}`} className="flex justify-between gap-4 px-5 py-3">
                      <span>{c.name}</span>
                      <span className="text-sm text-muted-foreground">{dateTime(c.joinedAt)}</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState
                  icon={<Users />}
                  title="No customers yet"
                  description="Share your link to get started."
                />
              )}
            </Card>
            <Card className="p-0 sm:p-0">
              <h2 className="px-5 pt-5 text-lg font-semibold">Agents</h2>
              {q.data.agents.length ? (
                <ul className="mt-2 divide-y divide-border">
                  {q.data.agents.map((a, i) => (
                    <li
                      key={`${a.businessName}-${i}`}
                      className="flex justify-between gap-4 px-5 py-3"
                    >
                      <span>{a.businessName}</span>
                      <span className="text-sm text-muted-foreground">
                        {a.status.toLowerCase()}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : (
                <EmptyState icon={<Users />} title="No agents yet" />
              )}
            </Card>
          </div>
        </div>
      )}
    </>
  );
}
