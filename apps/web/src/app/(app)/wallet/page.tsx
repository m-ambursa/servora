'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownLeft, ArrowUpRight, WalletMinimal } from 'lucide-react';
import { useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import {
  Alert,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Field,
  Input,
  Skeleton,
  useToast,
} from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { type Paginated, api, applyFieldErrors, errorMessage, newIdempotencyKey } from '@/lib/api';
import { dateTime, naira, nairaInputToKobo } from '@/lib/format';
import type { PaymentInit, WalletEntry, WalletSummary } from '@/lib/types';

const pinSchema = z
  .object({
    pin: z.string().regex(/^\d{4}$/, 'PIN must be 4 digits'),
    confirm: z.string(),
    password: z.string().min(1, 'Enter your account password'),
  })
  .refine((v) => v.pin === v.confirm, { path: ['confirm'], message: 'PINs do not match' });

function PinForm({ hasPin, onDone }: { hasPin: boolean; onDone: () => void }) {
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<z.infer<typeof pinSchema>>({
    resolver: zodResolver(pinSchema),
    defaultValues: { pin: '', confirm: '', password: '' },
  });
  const e = form.formState.errors;
  const onSubmit = form.handleSubmit(async (v) => {
    setError(null);
    try {
      await api('/wallet/pin', { method: 'POST', body: { pin: v.pin, password: v.password } });
      toast(hasPin ? 'PIN changed.' : 'PIN set. You can now pay from your wallet.', 'success');
      form.reset();
      onDone();
    } catch (err) {
      if (!applyFieldErrors(err, form.setError, ['pin', 'password'])) setError(errorMessage(err));
    }
  });
  return (
    <form method="post" onSubmit={onSubmit} noValidate className="grid gap-4">
      {error ? <Alert tone="danger">{error}</Alert> : null}
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label={hasPin ? 'New PIN' : 'PIN'} error={e.pin?.message}>
          {(p) => (
            <Input
              {...p}
              type="password"
              inputMode="numeric"
              maxLength={4}
              autoComplete="off"
              {...form.register('pin')}
            />
          )}
        </Field>
        <Field label="Confirm PIN" error={e.confirm?.message}>
          {(p) => (
            <Input
              {...p}
              type="password"
              inputMode="numeric"
              maxLength={4}
              autoComplete="off"
              {...form.register('confirm')}
            />
          )}
        </Field>
      </div>
      <Field label="Account password" error={e.password?.message}>
        {(p) => (
          <Input
            {...p}
            type="password"
            autoComplete="current-password"
            {...form.register('password')}
          />
        )}
      </Field>
      <Button type="submit" loading={form.formState.isSubmitting} className="justify-self-start">
        {hasPin ? 'Change PIN' : 'Set PIN'}
      </Button>
    </form>
  );
}

export default function WalletPage() {
  const qc = useQueryClient();
  const [page, setPage] = useState(1);
  const [amount, setAmount] = useState('');
  const [showPin, setShowPin] = useState(false);
  const fundKey = useRef<{ amount: string; key: string } | null>(null);
  const wallet = useQuery({ queryKey: ['wallet'], queryFn: () => api<WalletSummary>('/wallet') });
  const history = useQuery({
    queryKey: ['wallet', 'history', page],
    queryFn: () =>
      api<Paginated<WalletEntry>>('/wallet/transactions', { query: { page, pageSize: 20 } }),
    enabled: Boolean(wallet.data?.walletId),
    placeholderData: (p) => p,
  });
  const fund = useMutation({
    mutationFn: (amountKobo: string) => {
      if (fundKey.current?.amount !== amountKobo)
        fundKey.current = { amount: amountKobo, key: newIdempotencyKey() };
      return api<PaymentInit>('/wallet/fund', {
        method: 'POST',
        body: { amountKobo },
        idempotencyKey: fundKey.current.key,
      });
    },
    onSuccess: (p) => {
      if (p.checkoutUrl) window.location.assign(p.checkoutUrl);
    },
  });
  const amountKobo = nairaInputToKobo(amount);

  if (wallet.isLoading)
    return (
      <div className="grid gap-4" aria-busy="true">
        <span className="sr-only" role="status">
          Loading wallet…
        </span>
        <Skeleton className="h-36" />
        <Skeleton className="h-64" />
      </div>
    );
  if (wallet.isError)
    return (
      <Card>
        <EmptyState
          title="Couldn't load your wallet"
          description={errorMessage(wallet.error)}
          action={
            <Button variant="secondary" onClick={() => void wallet.refetch()}>
              Try again
            </Button>
          }
        />
      </Card>
    );
  const w = wallet.data!;
  if (!w.enabled)
    return (
      <>
        <PageHeader title="Wallet" />
        <Card>
          <EmptyState
            icon={<WalletMinimal />}
            title="Wallets are not available yet"
            description="You can still pay for every order by card, transfer or USSD."
          />
        </Card>
      </>
    );

  return (
    <>
      <PageHeader title="Wallet" description="Fund once, pay in seconds with your PIN." />
      <div className="grid gap-6 lg:grid-cols-[1fr_1fr]">
        <Card className="bg-primary text-primary-foreground">
          <p className="text-sm opacity-90">Available balance</p>
          <p className="mt-1 text-4xl font-bold tracking-tight">{naira(w.balanceKobo)}</p>
          {w.status !== 'ACTIVE' ? (
            <p className="mt-2 text-sm font-medium">
              This wallet is {w.status.toLowerCase()}. Contact support.
            </p>
          ) : null}
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>Fund wallet</CardTitle>
            <CardDescription>Pay by card, bank transfer or USSD.</CardDescription>
          </CardHeader>
          <form
            method="post"
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (amountKobo) fund.mutate(amountKobo);
            }}
          >
            <Field
              label="Amount (₦)"
              error={amount && !amountKobo ? 'Enter a whole naira amount' : undefined}
            >
              {(p) => (
                <Input
                  {...p}
                  inputMode="numeric"
                  placeholder="5000"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                />
              )}
            </Field>
            {fund.isError ? <Alert tone="danger">{errorMessage(fund.error)}</Alert> : null}
            <Button
              type="submit"
              loading={fund.isPending}
              disabled={!amountKobo || w.status !== 'ACTIVE'}
              className="justify-self-start"
            >
              Continue
            </Button>
          </form>
        </Card>
      </div>

      <Card className="mt-6">
        <CardHeader>
          <CardTitle>Wallet PIN</CardTitle>
          <CardDescription>
            {w.hasPin
              ? 'Your PIN is set. Staff will never ask for it.'
              : 'Set a 4-digit PIN to pay from your wallet.'}
          </CardDescription>
        </CardHeader>
        {w.hasPin && !showPin ? (
          <Button variant="secondary" onClick={() => setShowPin(true)}>
            Change PIN
          </Button>
        ) : (
          <PinForm
            hasPin={w.hasPin}
            onDone={() => {
              setShowPin(false);
              void qc.invalidateQueries({ queryKey: ['wallet'] });
            }}
          />
        )}
      </Card>

      <Card className="mt-6 p-0 sm:p-0">
        <h2 className="px-5 pt-5 text-lg font-semibold">History</h2>
        {!w.walletId || (history.data && history.data.data.length === 0) ? (
          <EmptyState
            title="No wallet activity yet"
            description="Top-ups, payments and refunds will show here."
          />
        ) : history.isLoading ? (
          <div className="grid gap-3 p-5">
            {[0, 1, 2].map((i) => (
              <Skeleton key={i} className="h-12" />
            ))}
          </div>
        ) : history.isError ? (
          <EmptyState title="Couldn't load history" description={errorMessage(history.error)} />
        ) : (
          <ul className="mt-3 divide-y divide-border">
            {history.data!.data.map((h) => (
              <li key={h.id} className="flex items-center justify-between gap-3 px-5 py-3">
                <span className="flex min-w-0 items-center gap-3">
                  <span
                    className={`grid size-9 shrink-0 place-items-center rounded-full ${h.direction === 'IN' ? 'bg-primary-soft text-primary-soft-foreground' : 'bg-surface-muted'}`}
                  >
                    {h.direction === 'IN' ? (
                      <ArrowDownLeft className="size-4" aria-hidden="true" />
                    ) : (
                      <ArrowUpRight className="size-4" aria-hidden="true" />
                    )}
                  </span>
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{h.description}</span>
                    <span className="text-sm text-muted-foreground">{dateTime(h.createdAt)}</span>
                  </span>
                </span>
                <span className="text-right">
                  <span
                    className={`block font-semibold ${h.direction === 'IN' ? 'text-primary' : ''}`}
                  >
                    <span className="sr-only">{h.direction === 'IN' ? 'Credit' : 'Debit'} </span>
                    {h.direction === 'IN' ? '+' : '−'}
                    {naira(h.amountKobo)}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    Bal. {naira(h.balanceAfterKobo)}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        )}
        {history.data && history.data.totalPages > 1 ? (
          <nav
            aria-label="Pagination"
            className="flex items-center justify-between border-t border-border px-5 py-3"
          >
            <Button
              size="sm"
              variant="secondary"
              disabled={page <= 1}
              onClick={() => setPage((p) => p - 1)}
            >
              Previous
            </Button>
            <span className="text-sm text-muted-foreground">
              Page {page} of {history.data.totalPages}
            </span>
            <Button
              size="sm"
              variant="secondary"
              disabled={page >= history.data.totalPages}
              onClick={() => setPage((p) => p + 1)}
            >
              Next
            </Button>
          </nav>
        ) : null}
      </Card>
    </>
  );
}
