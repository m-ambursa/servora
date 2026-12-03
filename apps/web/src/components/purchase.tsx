'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { Alert, Button, Card, EmptyState, Skeleton, buttonVariants, cn } from '@servora/ui';
import { errorMessage } from '@/lib/api';
import { useQuote } from '@/lib/catalogue';
import { naira } from '@/lib/format';

export interface ChoiceOption {
  value: string;
  label: string;
  description?: string;
}

/** Accessible radio-card group (native radios, full keyboard support). */
export function ChoiceGroup({
  legend,
  name,
  options,
  value,
  onChange,
  error,
  columns = 'grid-cols-2 sm:grid-cols-4',
}: {
  legend: string;
  name: string;
  options: ChoiceOption[];
  value: string | undefined;
  onChange: (value: string) => void;
  error?: string | undefined;
  columns?: string;
}) {
  return (
    <fieldset className="grid gap-2" aria-describedby={error ? `${name}-error` : undefined}>
      <legend className="mb-1 text-sm font-medium">{legend}</legend>
      <div className={cn('grid gap-2', columns)}>
        {options.map((o) => {
          const checked = value === o.value;
          return (
            <label
              key={o.value}
              className={cn(
                'relative flex cursor-pointer flex-col rounded-control border border-border bg-surface px-3 py-3 text-sm transition-colors hover:border-primary has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring',
                checked && 'border-primary bg-primary-soft text-primary-soft-foreground',
              )}
            >
              <input
                type="radio"
                name={name}
                value={o.value}
                checked={checked}
                onChange={() => onChange(o.value)}
                className="sr-only"
              />
              <span className="font-semibold">{o.label}</span>
              {o.description ? (
                <span
                  className={cn('mt-0.5 text-xs', checked ? 'opacity-90' : 'text-muted-foreground')}
                >
                  {o.description}
                </span>
              ) : null}
            </label>
          );
        })}
      </div>
      {error ? (
        <p id={`${name}-error`} className="text-sm font-medium text-danger">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

/** Price summary from the server quote, plus the submit button. */
export function OrderSummary({
  productId,
  amountKobo,
  lines,
  submitting,
  submitError,
  disabled,
}: {
  productId: string | undefined;
  amountKobo: string | null | undefined;
  lines: Array<[string, ReactNode]>;
  submitting: boolean;
  submitError: unknown;
  disabled?: boolean;
}) {
  const quote = useQuote(productId, amountKobo);
  return (
    <Card className="lg:sticky lg:top-24">
      <h2 className="font-semibold">Summary</h2>
      <dl className="mt-4 grid gap-2 text-sm">
        {lines.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-4">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="text-right font-medium">{v ?? '—'}</dd>
          </div>
        ))}
        {quote.data && quote.data.feeKobo !== '0' ? (
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">Service fee</dt>
            <dd className="font-medium">{naira(quote.data.feeKobo)}</dd>
          </div>
        ) : null}
        <div className="mt-2 flex justify-between gap-4 border-t border-border pt-3 text-base">
          <dt className="font-semibold">Total</dt>
          <dd className="font-bold" aria-live="polite">
            {quote.isFetching && !quote.data ? (
              <Skeleton className="h-5 w-20" />
            ) : quote.data ? (
              naira(quote.data.totalKobo)
            ) : (
              '—'
            )}
          </dd>
        </div>
      </dl>
      {quote.isError ? (
        <Alert tone="warning" className="mt-4">
          {errorMessage(quote.error)}
        </Alert>
      ) : null}
      {submitError ? (
        <Alert tone="danger" className="mt-4">
          {errorMessage(submitError)}
        </Alert>
      ) : null}
      <Button
        type="submit"
        block
        size="lg"
        className="mt-5"
        loading={submitting}
        disabled={disabled || !quote.data}
      >
        Continue to payment
      </Button>
      <p className="mt-3 text-center text-xs text-muted-foreground">
        You&apos;ll choose card, transfer or wallet next. By continuing you agree to our{' '}
        <Link href="/terms" className="underline underline-offset-2">
          terms
        </Link>
        .
      </p>
    </Card>
  );
}

export function CatalogueState({
  isLoading,
  isError,
  unavailable,
  empty,
  retry,
  what,
  children,
}: {
  isLoading: boolean;
  isError: boolean;
  unavailable: boolean;
  empty: boolean;
  retry: () => void;
  what: string;
  children: ReactNode;
}) {
  if (isLoading)
    return (
      <div className="grid gap-4" aria-busy="true">
        <span className="sr-only" role="status">
          Loading {what}…
        </span>
        <Skeleton className="h-24" />
        <Skeleton className="h-40" />
      </div>
    );
  if (isError)
    return (
      <Card>
        <EmptyState
          title={`We couldn't load ${what}`}
          description="Check your connection and try again."
          action={
            <Button variant="secondary" onClick={retry}>
              Try again
            </Button>
          }
        />
      </Card>
    );
  if (unavailable || empty)
    return (
      <Card>
        <EmptyState
          title={`${what[0]!.toUpperCase()}${what.slice(1)} is unavailable right now`}
          description="Please check back shortly, or contact support if you need help."
          action={
            <Link href="/dashboard" className={buttonVariants({ variant: 'secondary' })}>
              Back to dashboard
            </Link>
          }
        />
      </Card>
    );
  return <>{children}</>;
}
