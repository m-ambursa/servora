'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Building2, Copy, Download } from 'lucide-react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { reservedAccountRequestSchema } from '@servora/shared';
import {
  Alert,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Select,
  Skeleton,
  buttonVariants,
  cn,
  useToast,
} from '@servora/ui';
import { api, applyFieldErrors, errorMessage } from '@/lib/api';
import type { ReservedAccount } from '@/lib/commercial';

/** Secondary tabs under a page header. */
export function SubNav({ items }: { items: ReadonlyArray<{ href: string; label: string }> }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Section" className="-mx-4 mb-6 overflow-x-auto px-4">
      <ul className="flex gap-1 border-b border-border">
        {items.map((i) => {
          const on = pathname === i.href;
          return (
            <li key={i.href}>
              <Link
                href={i.href}
                aria-current={on ? 'page' : undefined}
                className={cn(
                  '-mb-px inline-block whitespace-nowrap border-b-2 border-transparent px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground',
                  on && 'border-primary text-foreground',
                )}
              >
                {i.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/** Inclusive Lagos date range picker; parent owns the values. */
export function DateRange({
  from,
  to,
  onChange,
}: {
  from: string;
  to: string;
  onChange: (v: { from: string; to: string }) => void;
}) {
  return (
    <div className="flex flex-wrap items-end gap-3">
      <Field label="From" className="w-40">
        {(p) => (
          <Input
            {...p}
            type="date"
            value={from}
            max={to}
            onChange={(e) => onChange({ from: e.target.value, to })}
          />
        )}
      </Field>
      <Field label="To" className="w-40">
        {(p) => (
          <Input
            {...p}
            type="date"
            value={to}
            min={from}
            onChange={(e) => onChange({ from, to: e.target.value })}
          />
        )}
      </Field>
    </div>
  );
}

/** Same-origin link to a CSV endpoint; the session cookie authorises the download. */
export function CsvLink({ href, label = 'Download CSV' }: { href: string; label?: string }) {
  return (
    <a href={href} className={buttonVariants({ variant: 'secondary' })} download>
      <Download className="size-4" aria-hidden="true" /> {label}
    </a>
  );
}

export function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <Card>
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className="mt-1 text-2xl font-bold tabular-nums">{value}</p>
      {hint ? <p className="mt-1 text-xs text-muted-foreground">{hint}</p> : null}
    </Card>
  );
}

export function CopyButton({ value, label }: { value: string; label: string }) {
  const toast = useToast();
  return (
    <Button
      variant="secondary"
      size="sm"
      onClick={() => {
        void navigator.clipboard
          .writeText(value)
          .then(() => toast(`${label} copied.`, 'success'))
          .catch(() => toast('Copy failed. Select the text and copy it.', 'danger'));
      }}
    >
      <Copy className="size-4" aria-hidden="true" /> Copy
    </Button>
  );
}

type ReservedIn = z.input<typeof reservedAccountRequestSchema>;

/**
 * Dedicated bank account for wallet top-ups. `path` is the API resource
 * (`/wallet/reserved-account` or `/organizations/{id}/wallet/reserved-account`).
 */
export function ReservedAccountCard({ path, needsEmail }: { path: string; needsEmail: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const q = useQuery({
    queryKey: ['reserved', path],
    queryFn: () => api<{ accounts: ReservedAccount[] }>(path),
  });
  const form = useForm<ReservedIn>({
    resolver: zodResolver(reservedAccountRequestSchema),
    defaultValues: { idType: 'BVN', idNumber: '', email: undefined },
  });
  const open = useMutation({
    mutationFn: (v: ReservedIn) => api<ReservedAccount>(path, { method: 'POST', body: v }),
    onSuccess: async () => {
      form.reset();
      toast('Your account is ready. Transfers to it fund your wallet.', 'success');
      await qc.invalidateQueries({ queryKey: ['reserved', path] });
    },
    onError: (err) => {
      if (!applyFieldErrors(err, form.setError, ['idNumber', 'email'])) setError(errorMessage(err));
    },
  });
  const e = form.formState.errors;
  const account = q.data?.accounts[0];

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Building2 className="size-5 text-primary" aria-hidden="true" /> Fund by bank transfer
        </CardTitle>
        <CardDescription>
          A dedicated account number. Money sent to it is added to the wallet automatically once the
          bank confirms it.
        </CardDescription>
      </CardHeader>
      {q.isLoading ? (
        <Skeleton className="h-24" />
      ) : q.isError ? (
        <Alert tone="danger">{errorMessage(q.error)}</Alert>
      ) : account ? (
        <ul className="grid gap-3 sm:grid-cols-2">
          {account.accounts.map((a) => (
            <li key={a.accountNumber} className="rounded-control border border-border p-4">
              <p className="text-sm text-muted-foreground">{a.bankName}</p>
              <p className="mt-1 flex items-center justify-between gap-2 text-xl font-bold tabular-nums tracking-wide">
                {a.accountNumber}
                <CopyButton value={a.accountNumber} label="Account number" />
              </p>
              <p className="mt-1 text-sm">{a.accountName}</p>
            </li>
          ))}
        </ul>
      ) : (
        <form
          method="post"
          noValidate
          className="grid gap-4"
          onSubmit={form.handleSubmit((v) => {
            setError(null);
            open.mutate(v);
          })}
        >
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <p className="text-sm text-muted-foreground">
            The bank needs a BVN or NIN to open the account. We pass it to our payment partner once
            and do not keep it.
          </p>
          <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
            <Field label="ID type">
              {(p) => (
                <Select {...p} {...form.register('idType')}>
                  <option value="BVN">BVN</option>
                  <option value="NIN">NIN</option>
                </Select>
              )}
            </Field>
            <Field label="Number" hint="11 digits" error={e.idNumber?.message}>
              {(p) => (
                <Input
                  {...p}
                  inputMode="numeric"
                  autoComplete="off"
                  maxLength={11}
                  {...form.register('idNumber')}
                />
              )}
            </Field>
          </div>
          {needsEmail ? (
            <Field label="Email for transfer notifications" error={e.email?.message}>
              {(p) => (
                <Input {...p} type="email" autoComplete="email" {...form.register('email')} />
              )}
            </Field>
          ) : null}
          <Button type="submit" loading={open.isPending} className="justify-self-start">
            Get account number
          </Button>
        </form>
      )}
    </Card>
  );
}
