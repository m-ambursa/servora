'use client';

import { useQuery } from '@tanstack/react-query';
import { ArrowRight, BadgePercent, Building2, Phone, Tv, Wifi, Zap } from 'lucide-react';
import Link from 'next/link';
import { Card, EmptyState, Skeleton, buttonVariants } from '@servora/ui';
import { OrderRow } from '@/components/order-bits';
import { type Paginated, api } from '@/lib/api';
import { useMe } from '@/lib/auth';
import { naira } from '@/lib/format';
import type { Order, WalletSummary } from '@/lib/types';

const QUICK = [
  { href: '/buy/airtime', label: 'Airtime', icon: Phone },
  { href: '/buy/data', label: 'Data', icon: Wifi },
  { href: '/buy/electricity', label: 'Electricity', icon: Zap },
  { href: '/buy/cable', label: 'Cable TV', icon: Tv },
];

export default function DashboardPage() {
  const me = useMe();
  const wallet = useQuery({ queryKey: ['wallet'], queryFn: () => api<WalletSummary>('/wallet') });
  const orders = useQuery({
    queryKey: ['orders', 1, ''],
    queryFn: () => api<Paginated<Order>>('/orders', { query: { page: 1, pageSize: 20 } }),
  });
  const recent = orders.data?.data.slice(0, 5) ?? [];
  const hour = Number(
    new Intl.DateTimeFormat('en-NG', {
      hour: 'numeric',
      hour12: false,
      timeZone: 'Africa/Lagos',
    }).format(new Date()),
  );
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';

  return (
    <div className="grid gap-6">
      <div>
        <h1 className="text-2xl font-bold tracking-tight sm:text-3xl">
          {greeting}
          {me.data?.firstName ? `, ${me.data.firstName}` : ''}
        </h1>
        <p className="text-muted-foreground">What would you like to do today?</p>
      </div>

      <div className="grid gap-6 lg:grid-cols-[1fr_20rem]">
        <section aria-labelledby="quick-heading">
          <h2 id="quick-heading" className="sr-only">
            Quick actions
          </h2>
          <ul className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            {QUICK.map((q) => (
              <li key={q.href}>
                <Link
                  href={q.href}
                  className="flex flex-col items-center gap-2 rounded-card border border-border bg-surface px-3 py-5 text-center font-medium hover:border-primary"
                >
                  <span className="grid size-11 place-items-center rounded-full bg-primary-soft text-primary-soft-foreground">
                    <q.icon className="size-5" aria-hidden="true" />
                  </span>
                  {q.label}
                </Link>
              </li>
            ))}
          </ul>
        </section>
        {wallet.data?.enabled !== false ? (
          <Card className="flex flex-col justify-between bg-primary text-primary-foreground">
            <p className="text-sm opacity-90">Wallet balance</p>
            {wallet.isLoading ? (
              <Skeleton className="mt-2 h-9 w-32 bg-white/20" />
            ) : (
              <p className="mt-1 text-3xl font-bold">{naira(wallet.data?.balanceKobo ?? '0')}</p>
            )}
            <Link
              href="/wallet"
              className="mt-4 inline-flex items-center gap-1 text-sm font-semibold underline-offset-4 hover:underline"
            >
              Fund wallet <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </Card>
        ) : null}
      </div>

      <section aria-labelledby="more-heading" className="grid gap-3 sm:grid-cols-2">
        <h2 id="more-heading" className="sr-only">
          More ways to use Servora
        </h2>
        <Link
          href="/agent"
          className="flex items-center gap-3 rounded-card border border-border bg-surface p-4 hover:border-primary"
        >
          <BadgePercent className="size-6 shrink-0 text-primary" aria-hidden="true" />
          <span>
            <span className="block font-semibold">
              {me.data?.roles.includes('AGENT') ? 'Agent portal' : 'Become an agent'}
            </span>
            <span className="block text-sm text-muted-foreground">
              {me.data?.roles.includes('AGENT')
                ? 'Sales, commissions and referrals.'
                : 'Sell to customers and earn commission.'}
            </span>
          </span>
        </Link>
        <Link
          href="/business"
          className="flex items-center gap-3 rounded-card border border-border bg-surface p-4 hover:border-primary"
        >
          <Building2 className="size-6 shrink-0 text-primary" aria-hidden="true" />
          <span>
            <span className="block font-semibold">Business accounts</span>
            <span className="block text-sm text-muted-foreground">
              A shared wallet for your team, with limits and statements.
            </span>
          </span>
        </Link>
      </section>

      <Card className="p-0 sm:p-0">
        <div className="flex items-center justify-between px-5 pt-5">
          <h2 className="text-lg font-semibold">Recent transactions</h2>
          <Link href="/orders" className="text-sm font-medium text-primary hover:underline">
            See all
          </Link>
        </div>
        {orders.isLoading ? (
          <div className="grid gap-3 p-5">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-14" />
            ))}
          </div>
        ) : recent.length === 0 ? (
          <EmptyState
            title="No transactions yet"
            description="Buy airtime, data or pay a bill to get started."
            action={
              <Link href="/buy/airtime" className={buttonVariants()}>
                Buy airtime
              </Link>
            }
          />
        ) : (
          <ul className="mt-3 divide-y divide-border">
            {recent.map((o) => (
              <OrderRow key={o.id} order={o} />
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
