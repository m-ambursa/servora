'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowRight, BadgeCheck, Clock, ShoppingBag } from 'lucide-react';
import Link from 'next/link';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { NIGERIAN_STATES, agentApplicationSchema } from '@servora/shared';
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
} from '@servora/ui';
import { AgentNav } from '@/components/agent-nav';
import { PageHeader } from '@/components/app-shell';
import { CopyButton, ReservedAccountCard, Stat } from '@/components/commercial-bits';
import { api, applyFieldErrors, errorMessage } from '@/lib/api';
import { useMe } from '@/lib/auth';
import { type AgentDashboard, type AgentMe, useAgentMe } from '@/lib/commercial';
import { dateTime, naira } from '@/lib/format';

type In = z.input<typeof agentApplicationSchema>;

function ApplyForm({ previous }: { previous?: Extract<AgentMe, { id: string }> }) {
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<In>({
    resolver: zodResolver(agentApplicationSchema),
    defaultValues: {
      businessName: previous?.businessName ?? '',
      businessAddress: { line: '', city: '', state: 'Lagos' },
      acceptAgentTerms: undefined as unknown as true,
    },
  });
  const e = form.formState.errors;
  const onSubmit = form.handleSubmit(async ({ referralCode, ...v }) => {
    setError(null);
    try {
      await api('/agents/application', {
        method: 'POST',
        body: { ...v, ...(referralCode ? { referralCode } : {}) },
      });
      await qc.invalidateQueries({ queryKey: ['agent', 'me'] });
    } catch (err) {
      if (!applyFieldErrors(err, form.setError, ['businessName', 'referralCode']))
        setError(errorMessage(err));
    }
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>{previous ? 'Apply again' : 'Become a Servora agent'}</CardTitle>
        <CardDescription>
          Sell airtime, data and bill payments to your customers at agent prices and earn commission
          on every sale. We review applications within two working days.
        </CardDescription>
      </CardHeader>
      <form method="post" onSubmit={onSubmit} noValidate className="grid gap-4">
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <Field label="Business or shop name" error={e.businessName?.message}>
          {(p) => <Input {...p} autoComplete="organization" {...form.register('businessName')} />}
        </Field>
        <Field label="Business address" error={e.businessAddress?.line?.message}>
          {(p) => (
            <Input
              {...p}
              autoComplete="street-address"
              {...form.register('businessAddress.line')}
            />
          )}
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="City or town" error={e.businessAddress?.city?.message}>
            {(p) => (
              <Input
                {...p}
                autoComplete="address-level2"
                {...form.register('businessAddress.city')}
              />
            )}
          </Field>
          <Field label="State" error={e.businessAddress?.state?.message}>
            {(p) => (
              <Select {...p} {...form.register('businessAddress.state')}>
                {NIGERIAN_STATES.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </div>
        <Field
          label="Referral code (optional)"
          hint="If another agent introduced you."
          error={e.referralCode?.message}
        >
          {(p) => (
            <Input
              {...p}
              autoCapitalize="characters"
              autoComplete="off"
              {...form.register('referralCode', { setValueAs: (v: string) => v || undefined })}
            />
          )}
        </Field>
        <div className="grid gap-1">
          <label className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-5 accent-[var(--primary)]"
              aria-invalid={e.acceptAgentTerms ? true : undefined}
              aria-describedby={e.acceptAgentTerms ? 'agent-terms-error' : undefined}
              {...form.register('acceptAgentTerms')}
            />
            <span>
              I accept the{' '}
              <Link
                href="/terms#agents"
                target="_blank"
                className="font-medium text-primary hover:underline"
              >
                agent terms
              </Link>
              , including that I will not charge customers more than the displayed price plus my own
              clearly stated service fee.
            </span>
          </label>
          {e.acceptAgentTerms ? (
            <p id="agent-terms-error" className="text-sm font-medium text-danger">
              {e.acceptAgentTerms.message}
            </p>
          ) : null}
        </div>
        <Button type="submit" loading={form.formState.isSubmitting} className="justify-self-start">
          Submit application
        </Button>
      </form>
    </Card>
  );
}

function Dashboard({ agent }: { agent: Extract<AgentMe, { id: string }> }) {
  const me = useMe();
  const d = useQuery({
    queryKey: ['agent', 'dashboard'],
    queryFn: () => api<AgentDashboard>('/agents/me/dashboard'),
  });
  if (d.isLoading)
    return (
      <div className="grid gap-4 sm:grid-cols-3" aria-busy="true">
        <Skeleton className="h-28" />
        <Skeleton className="h-28" />
        <Skeleton className="h-28" />
      </div>
    );
  if (d.isError || !d.data) return <Alert tone="danger">{errorMessage(d.error)}</Alert>;
  const x = d.data;
  return (
    <div className="grid gap-6">
      {agent.status === 'SUSPENDED' ? (
        <Alert tone="warning">
          Your agent account is suspended{agent.statusReason ? `: ${agent.statusReason}` : ''}. You
          can see your history, but new sales use customer prices. Contact support.
        </Alert>
      ) : null}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <Stat label="Agent wallet" value={naira(x.walletBalanceKobo)} hint={`${x.tier} tier`} />
        <Stat
          label="Sales delivered (30 days)"
          value={naira(x.sales.deliveredValueKobo)}
          hint={`${x.sales.deliveredCount} orders · ${x.sales.inProgressCount} in progress`}
        />
        <Stat
          label="Commission earned (30 days)"
          value={naira(x.commissions.earnedInRangeKobo)}
          hint={`${naira(x.commissions.pendingKobo)} on hold`}
        />
        <Stat
          label="Referrals"
          value={String(x.referrals.customers + x.referrals.agents)}
          hint={`${x.referrals.customers} customers · ${x.referrals.agents} agents`}
        />
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Sell to a customer</CardTitle>
            <CardDescription>
              Buy for any phone number, meter or smartcard. You pay agent prices from your agent
              wallet; commission is added after delivery.
            </CardDescription>
          </CardHeader>
          <Link href="/buy" className={buttonVariants()}>
            <ShoppingBag className="size-5" aria-hidden="true" /> Start a sale
          </Link>
        </Card>
        {agent.referralLink ? (
          <Card>
            <CardHeader>
              <CardTitle>Your referral link</CardTitle>
              <CardDescription>
                You earn on purchases by customers and agents who sign up with it.
              </CardDescription>
            </CardHeader>
            <p className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-border p-3">
              <span className="min-w-0 break-all font-mono text-sm">{agent.referralLink}</span>
              <CopyButton value={agent.referralLink} label="Referral link" />
            </p>
            <p className="mt-2 text-sm text-muted-foreground">
              Code: <strong className="font-mono text-foreground">{agent.referralCode}</strong>
            </p>
          </Card>
        ) : null}
      </div>
      {x.sales.byService.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Sales by service (30 days)</CardTitle>
          </CardHeader>
          <ul className="divide-y divide-border">
            {x.sales.byService.map((s) => (
              <li key={s.service} className="flex justify-between gap-4 py-2">
                <span>{s.service}</span>
                <span className="tabular-nums text-muted-foreground">
                  {s.count} · {naira(s.valueKobo)}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      <ReservedAccountCard path="/wallet/reserved-account" needsEmail={!me.data?.email} />
      <Link
        href="/agent/commissions"
        className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
      >
        See all commissions <ArrowRight className="size-4" aria-hidden="true" />
      </Link>
    </div>
  );
}

export default function AgentPage() {
  const agent = useAgentMe();
  const qc = useQueryClient();
  const refresh = useMutation({ mutationFn: () => qc.invalidateQueries({ queryKey: ['agent'] }) });
  const a = agent.data;
  const active = a && a.status !== 'NONE' && (a.status === 'APPROVED' || a.status === 'SUSPENDED');
  return (
    <>
      <PageHeader
        title="Agent"
        description={
          a && 'businessName' in a ? a.businessName : 'Earn by selling Servora services.'
        }
        action={
          active ? (
            <Badge tone={a.status === 'APPROVED' ? 'success' : 'warning'}>
              {a.status === 'APPROVED' ? 'Approved agent' : 'Suspended'}
            </Badge>
          ) : null
        }
      />
      {active ? <AgentNav /> : null}
      {agent.isLoading ? (
        <Skeleton className="h-64" />
      ) : agent.isError || !a ? (
        <Card>
          <EmptyState
            title="Couldn't load your agent account"
            description={errorMessage(agent.error)}
            action={
              <Button variant="secondary" onClick={() => refresh.mutate()}>
                Try again
              </Button>
            }
          />
        </Card>
      ) : a.status === 'NONE' ? (
        <ApplyForm />
      ) : a.status === 'PENDING' ? (
        <Card>
          <EmptyState
            icon={<Clock />}
            title="Application under review"
            description={`We received your application on ${dateTime(a.appliedAt)}. We'll notify you when it has been reviewed.`}
          />
        </Card>
      ) : a.status === 'REJECTED' ? (
        <div className="grid gap-4">
          <Alert tone="warning">
            Your application was not approved{a.statusReason ? `: ${a.statusReason}` : '.'} You can
            correct the details and apply again.
          </Alert>
          <ApplyForm previous={a} />
        </div>
      ) : (
        <>
          {a.status === 'APPROVED' && a.approvedAt ? (
            <p className="mb-4 flex items-center gap-2 text-sm text-muted-foreground">
              <BadgeCheck className="size-4 text-primary" aria-hidden="true" /> Agent since{' '}
              {dateTime(a.approvedAt)}
            </p>
          ) : null}
          <Dashboard agent={a} />
        </>
      )}
    </>
  );
}
