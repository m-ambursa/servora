'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, ShoppingBag, Trash2 } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { ORGANIZATION_ROLES, addMemberSchema } from '@servora/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Field,
  Input,
  Select,
  Skeleton,
  buttonVariants,
  cn,
  useToast,
} from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { CsvLink, DateRange, ReservedAccountCard, Stat } from '@/components/commercial-bits';
import { StatusBadge } from '@/components/order-bits';
import { type Paginated, api, applyFieldErrors, errorMessage, newIdempotencyKey } from '@/lib/api';
import { useMe } from '@/lib/auth';
import {
  ORG_STATUS_TEXT,
  type OrgMember,
  type OrganizationDetail,
  ROLE_TEXT,
  type Statement,
  lagosDate,
} from '@/lib/commercial';
import { dateTime, naira, nairaInputToKobo } from '@/lib/format';
import type { OrderStatus, PaymentInit } from '@/lib/types';

type Tab = 'wallet' | 'members' | 'statement' | 'orders';

function FundCard({ org }: { org: OrganizationDetail }) {
  const [amount, setAmount] = useState('');
  const key = useRef<{ amount: string; key: string } | null>(null);
  const fund = useMutation({
    mutationFn: (amountKobo: string) => {
      if (key.current?.amount !== amountKobo)
        key.current = { amount: amountKobo, key: newIdempotencyKey() };
      return api<PaymentInit>(`/organizations/${org.id}/wallet/fund`, {
        method: 'POST',
        body: { amountKobo },
        idempotencyKey: key.current.key,
      });
    },
    onSuccess: (p) => {
      if (p.checkoutUrl) window.location.assign(p.checkoutUrl);
    },
  });
  const kobo = nairaInputToKobo(amount);
  return (
    <Card>
      <CardHeader>
        <CardTitle>Fund by card</CardTitle>
        <CardDescription>
          Pay with a card, transfer or USSD through our payment partner.
        </CardDescription>
      </CardHeader>
      <form
        method="post"
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (kobo) fund.mutate(kobo);
        }}
      >
        <Field
          label="Amount (₦)"
          className="w-48"
          error={fund.isError ? errorMessage(fund.error) : undefined}
        >
          {(p) => (
            <Input
              {...p}
              inputMode="numeric"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              placeholder="50,000"
            />
          )}
        </Field>
        <Button type="submit" disabled={!kobo} loading={fund.isPending}>
          Continue to payment
        </Button>
      </form>
    </Card>
  );
}

function WalletTab({ org }: { org: OrganizationDetail }) {
  const active = org.status === 'ACTIVE';
  return (
    <div className="grid gap-6">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {org.wallet.balanceKobo !== null ? (
          <Stat label="Business wallet" value={naira(org.wallet.balanceKobo)} />
        ) : null}
        {org.myLimit ? (
          <Stat
            label="Your spending this month"
            value={naira(org.myLimit.spentThisMonthKobo)}
            hint={
              org.myLimit.monthlySpendLimitKobo
                ? `Limit ${naira(org.myLimit.monthlySpendLimitKobo)}`
                : 'No monthly limit'
            }
          />
        ) : null}
      </div>
      {org.rights.buy && active ? (
        <Card>
          <CardHeader>
            <CardTitle>Buy for the business</CardTitle>
            <CardDescription>
              Place an order as usual, then choose “Pay from {org.name}” on the payment step.
            </CardDescription>
          </CardHeader>
          <Link href="/buy" className={cn(buttonVariants(), 'justify-self-start')}>
            <ShoppingBag className="size-5" aria-hidden="true" /> Buy now
          </Link>
        </Card>
      ) : null}
      {org.rights.fund && active ? (
        <>
          <FundCard org={org} />
          <ReservedAccountCard
            path={`/organizations/${org.id}/wallet/reserved-account`}
            needsEmail={!org.billingEmail}
          />
        </>
      ) : null}
    </div>
  );
}

const memberForm = addMemberSchema;
type MemberIn = z.input<typeof memberForm>;

function MembersTab({ org }: { org: OrganizationDetail }) {
  const qc = useQueryClient();
  const toast = useToast();
  const me = useMe();
  const [error, setError] = useState<string | null>(null);
  const key = ['organization', org.id, 'members'];
  const members = useQuery({
    queryKey: key,
    queryFn: () => api<OrgMember[]>(`/organizations/${org.id}/members`),
  });
  const form = useForm<MemberIn>({
    resolver: zodResolver(memberForm),
    defaultValues: { identifier: '', role: 'BUYER', monthlySpendLimitKobo: null },
  });
  const [limit, setLimit] = useState('');
  const e = form.formState.errors;
  const add = form.handleSubmit(async (v) => {
    setError(null);
    const limitKobo = limit ? nairaInputToKobo(limit) : null;
    if (limit && !limitKobo) {
      setError('Enter the monthly limit in whole naira.');
      return;
    }
    try {
      await api(`/organizations/${org.id}/members`, {
        method: 'POST',
        body: { ...v, monthlySpendLimitKobo: limitKobo },
      });
      form.reset();
      setLimit('');
      toast('Member added.', 'success');
      await qc.invalidateQueries({ queryKey: key });
    } catch (err) {
      if (!applyFieldErrors(err, form.setError, ['identifier', 'role']))
        setError(errorMessage(err));
    }
  });
  const update = useMutation({
    mutationFn: (v: { userId: string; body: Record<string, unknown> }) =>
      api(`/organizations/${org.id}/members/${v.userId}`, { method: 'PATCH', body: v.body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (err) => toast(errorMessage(err), 'danger'),
  });
  const remove = useMutation({
    mutationFn: (userId: string) =>
      api(`/organizations/${org.id}/members/${userId}`, { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (err) => toast(errorMessage(err), 'danger'),
  });
  const assignable = ORGANIZATION_ROLES.filter((r) => r !== 'OWNER' || org.role === 'OWNER');

  return (
    <div className="grid gap-6">
      <Card>
        <CardHeader>
          <CardTitle>Add a member</CardTitle>
          <CardDescription>
            They need a Servora account. Buyers spend from the wallet; viewers see statements.
          </CardDescription>
        </CardHeader>
        <form method="post" onSubmit={add} noValidate className="grid gap-4">
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <div className="grid gap-4 sm:grid-cols-[1fr_10rem_12rem]">
            <Field label="Phone or email" error={e.identifier?.message}>
              {(p) => <Input {...p} autoComplete="off" {...form.register('identifier')} />}
            </Field>
            <Field label="Role" error={e.role?.message}>
              {(p) => (
                <Select {...p} {...form.register('role')}>
                  {assignable.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_TEXT[r]}
                    </option>
                  ))}
                </Select>
              )}
            </Field>
            <Field label="Monthly limit (₦)" hint="Blank = no limit">
              {(p) => (
                <Input
                  {...p}
                  inputMode="numeric"
                  value={limit}
                  onChange={(ev) => setLimit(ev.target.value)}
                />
              )}
            </Field>
          </div>
          <Button
            type="submit"
            loading={form.formState.isSubmitting}
            className="justify-self-start"
          >
            Add member
          </Button>
        </form>
      </Card>
      <Card className="p-0 sm:p-0">
        {members.isLoading ? (
          <Skeleton className="m-5 h-24" />
        ) : members.isError ? (
          <div className="p-5">
            <Alert tone="danger">{errorMessage(members.error)}</Alert>
          </div>
        ) : (
          <ul className="divide-y divide-border">
            {(members.data ?? []).map((m) => {
              const self = m.userId === me.data?.id;
              const locked = m.role === 'OWNER' && org.role !== 'OWNER';
              return (
                <li
                  key={m.userId}
                  className="grid gap-3 px-4 py-4 sm:grid-cols-[1fr_auto] sm:items-center sm:px-5"
                >
                  <span className="min-w-0">
                    <span className="block font-medium">
                      {m.name || m.email || m.phone}
                      {self ? <span className="text-muted-foreground"> (you)</span> : null}
                    </span>
                    <span className="block text-sm text-muted-foreground">
                      {[m.phone, m.email].filter(Boolean).join(' · ')}
                    </span>
                    <span className="block text-sm text-muted-foreground">
                      Spent {naira(m.spentThisMonthKobo)} this month
                      {m.monthlySpendLimitKobo ? ` of ${naira(m.monthlySpendLimitKobo)}` : ''}
                    </span>
                  </span>
                  <span className="flex flex-wrap items-center gap-2">
                    <label className="sr-only" htmlFor={`role-${m.userId}`}>
                      Role for {m.name || 'member'}
                    </label>
                    <Select
                      id={`role-${m.userId}`}
                      className="h-9 w-32"
                      value={m.role}
                      disabled={locked || update.isPending}
                      onChange={(ev) =>
                        update.mutate({
                          userId: m.userId,
                          body: { role: ev.target.value },
                        })
                      }
                    >
                      {(locked ? ORGANIZATION_ROLES : assignable).map((r) => (
                        <option key={r} value={r}>
                          {ROLE_TEXT[r]}
                        </option>
                      ))}
                    </Select>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${m.name || 'member'}`}
                      disabled={locked || remove.isPending}
                      onClick={() => {
                        if (window.confirm(`Remove ${m.name || 'this member'} from ${org.name}?`))
                          remove.mutate(m.userId);
                      }}
                    >
                      <Trash2 className="size-4" aria-hidden="true" />
                    </Button>
                  </span>
                </li>
              );
            })}
          </ul>
        )}
      </Card>
    </div>
  );
}

function StatementTab({ org }: { org: OrganizationDetail }) {
  const [range, setRange] = useState({ from: lagosDate(30), to: lagosDate() });
  const q = useQuery({
    queryKey: ['organization', org.id, 'statement', range],
    queryFn: () => api<Statement>(`/organizations/${org.id}/statement`, { query: range }),
    placeholderData: (p) => p,
  });
  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <DateRange {...range} onChange={setRange} />
        <CsvLink
          href={`/api/v1/organizations/${org.id}/statement.csv?from=${range.from}&to=${range.to}`}
        />
      </div>
      {q.isLoading ? (
        <Skeleton className="h-48" />
      ) : q.isError || !q.data ? (
        <Alert tone="danger">{errorMessage(q.error)}</Alert>
      ) : (
        <>
          <div className="grid gap-4 sm:grid-cols-4">
            <Stat label="Opening balance" value={naira(q.data.openingBalanceKobo)} />
            <Stat label="Money in" value={naira(q.data.totalInKobo)} />
            <Stat label="Money out" value={naira(q.data.totalOutKobo)} />
            <Stat label="Closing balance" value={naira(q.data.closingBalanceKobo)} />
          </div>
          {q.data.truncated ? (
            <Alert tone="warning">
              This period has too many entries to show; download the CSV or choose a shorter range.
            </Alert>
          ) : null}
          <Card className="p-0 sm:p-0">
            {q.data.entries.length ? (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[38rem] text-sm">
                  <caption className="sr-only">
                    Statement from {q.data.from} to {q.data.to}
                  </caption>
                  <thead className="border-b border-border text-left text-muted-foreground">
                    <tr>
                      <th scope="col" className="px-4 py-3 font-medium">
                        Date
                      </th>
                      <th scope="col" className="px-4 py-3 font-medium">
                        Description
                      </th>
                      <th scope="col" className="px-4 py-3 font-medium">
                        Member
                      </th>
                      <th scope="col" className="px-4 py-3 text-right font-medium">
                        Amount
                      </th>
                      <th scope="col" className="px-4 py-3 text-right font-medium">
                        Balance
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {q.data.entries.map((r) => (
                      <tr key={r.id}>
                        <td className="whitespace-nowrap px-4 py-3">{dateTime(r.at)}</td>
                        <td className="px-4 py-3">{r.description}</td>
                        <td className="px-4 py-3">{r.member ?? '—'}</td>
                        <td
                          className={cn(
                            'px-4 py-3 text-right tabular-nums',
                            r.direction === 'IN' && 'text-primary',
                          )}
                        >
                          {r.direction === 'IN' ? '+' : '−'}
                          {naira(r.amountKobo)}
                        </td>
                        <td className="px-4 py-3 text-right tabular-nums">
                          {naira(r.balanceAfterKobo)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <EmptyState title="No activity in this period" />
            )}
          </Card>
        </>
      )}
    </div>
  );
}

interface OrgOrder {
  id: string;
  orderNumber: string;
  service: string;
  status: OrderStatus;
  totalKobo: string;
  member: string | null;
  createdAt: string;
}

function OrdersTab({ org }: { org: OrganizationDetail }) {
  const [page, setPage] = useState(1);
  const q = useQuery({
    queryKey: ['organization', org.id, 'orders', page],
    queryFn: () =>
      api<Paginated<OrgOrder>>(`/organizations/${org.id}/orders`, {
        query: { page, pageSize: 25 },
      }),
    placeholderData: (p) => p,
  });
  return (
    <>
      <Card className="p-0 sm:p-0">
        {q.isLoading ? (
          <Skeleton className="m-5 h-24" />
        ) : q.isError ? (
          <div className="p-5">
            <Alert tone="danger">{errorMessage(q.error)}</Alert>
          </div>
        ) : q.data && q.data.data.length ? (
          <ul className="divide-y divide-border">
            {q.data.data.map((o) => (
              <li
                key={o.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-5"
              >
                <span>
                  <span className="block font-medium">
                    {o.service} · {o.orderNumber}
                  </span>
                  <span className="block text-sm text-muted-foreground">
                    {o.member ?? '—'} · {dateTime(o.createdAt)}
                  </span>
                </span>
                <span className="flex items-center gap-3">
                  <span className="font-semibold tabular-nums">{naira(o.totalKobo)}</span>
                  <StatusBadge status={o.status} />
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <EmptyState title="No purchases yet" />
        )}
      </Card>
      {q.data && q.data.totalPages > 1 ? (
        <nav aria-label="Pagination" className="mt-4 flex items-center justify-between">
          <Button variant="secondary" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
            Previous
          </Button>
          <span className="text-sm text-muted-foreground">
            Page {q.data.page} of {q.data.totalPages}
          </span>
          <Button
            variant="secondary"
            disabled={page >= q.data.totalPages}
            onClick={() => setPage((p) => p + 1)}
          >
            Next
          </Button>
        </nav>
      ) : null}
    </>
  );
}

export default function BusinessDetailPage() {
  const { id } = useParams<{ id: string }>();
  const org = useQuery({
    queryKey: ['organization', id],
    queryFn: () => api<OrganizationDetail>(`/organizations/${id}`),
  });
  const [tab, setTab] = useState<Tab>('wallet');
  const o = org.data;
  const tabs: Array<{ id: Tab; label: string; show: boolean }> = o
    ? [
        { id: 'wallet', label: 'Wallet', show: true },
        { id: 'members', label: 'Members', show: o.rights.manageMembers },
        { id: 'statement', label: 'Statement', show: o.rights.statements },
        { id: 'orders', label: 'Purchases', show: o.rights.statements },
      ]
    : [];
  const visible = tabs.filter((t) => t.show);
  const current = visible.some((t) => t.id === tab) ? tab : 'wallet';

  return (
    <>
      <Link
        href="/business"
        className="mb-4 inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
      >
        <ArrowLeft className="size-4" aria-hidden="true" /> Business accounts
      </Link>
      {org.isLoading ? (
        <Skeleton className="h-64" />
      ) : org.isError || !o ? (
        <Card>
          <EmptyState title="Business account not found" description={errorMessage(org.error)} />
        </Card>
      ) : (
        <>
          <PageHeader
            title={o.name}
            description={`${ROLE_TEXT[o.role]}${o.rcNumber ? ` · ${o.rcNumber}` : ''}`}
            action={
              <Badge
                tone={
                  o.status === 'ACTIVE'
                    ? 'success'
                    : o.status === 'PENDING_VERIFICATION'
                      ? 'warning'
                      : 'neutral'
                }
              >
                {ORG_STATUS_TEXT[o.status]}
              </Badge>
            }
          />
          {o.status === 'PENDING_VERIFICATION' ? (
            <Alert tone="info" className="mb-6">
              We are verifying this business. You can add members now; the wallet opens once it is
              verified.
            </Alert>
          ) : o.status !== 'ACTIVE' ? (
            <Alert tone="warning" className="mb-6">
              This business account is {ORG_STATUS_TEXT[o.status].toLowerCase()}
              {o.statusReason ? `: ${o.statusReason}` : '.'} Contact support for help.
            </Alert>
          ) : null}
          {visible.length > 1 ? (
            <div
              role="tablist"
              aria-label="Business account"
              className="-mx-4 mb-6 flex gap-1 overflow-x-auto border-b border-border px-4"
            >
              {visible.map((t) => (
                <button
                  key={t.id}
                  role="tab"
                  type="button"
                  id={`tab-${t.id}`}
                  aria-selected={current === t.id}
                  aria-controls={`panel-${t.id}`}
                  onClick={() => setTab(t.id)}
                  className={cn(
                    '-mb-px whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground',
                    current === t.id && 'border-primary text-foreground',
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>
          ) : null}
          <div
            role="tabpanel"
            id={`panel-${current}`}
            aria-labelledby={visible.length > 1 ? `tab-${current}` : undefined}
          >
            {current === 'wallet' ? <WalletTab org={o} /> : null}
            {current === 'members' ? <MembersTab org={o} /> : null}
            {current === 'statement' ? <StatementTab org={o} /> : null}
            {current === 'orders' ? <OrdersTab org={o} /> : null}
          </div>
        </>
      )}
    </>
  );
}
