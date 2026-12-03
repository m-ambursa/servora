'use client';

import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, Clock, XCircle } from 'lucide-react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Suspense } from 'react';
import { Card, EmptyState, Spinner, buttonVariants } from '@servora/ui';
import { ApiError, api, errorMessage } from '@/lib/api';
import { naira } from '@/lib/format';
import type { PaymentStatus } from '@/lib/types';

/**
 * Where the gateway sends the customer after checkout. The redirect itself proves nothing:
 * we ask our API, which verifies the payment with the gateway server-side.
 */
function Callback() {
  const params = useSearchParams();
  const reference =
    params.get('reference') ?? params.get('trxref') ?? params.get('paymentReference');
  const q = useQuery({
    queryKey: ['payment', reference],
    queryFn: () => api<PaymentStatus>(`/payments/${encodeURIComponent(reference!)}/verify`),
    enabled: Boolean(reference),
    retry: (n, err) => err instanceof ApiError && err.status >= 500 && n < 3,
    refetchInterval: (query) =>
      query.state.data && ['PENDING', 'INITIALIZED'].includes(query.state.data.status)
        ? 4000
        : false,
  });

  if (!reference)
    return (
      <EmptyState
        title="Missing payment reference"
        description="Open the order from your transactions to check its status."
        action={
          <Link href="/orders" className={buttonVariants()}>
            Transactions
          </Link>
        }
      />
    );
  if (q.isLoading)
    return (
      <div className="flex flex-col items-center gap-3 py-10 text-center">
        <Spinner className="size-8 text-primary" label="" />
        <p className="font-medium" role="status">
          Confirming your payment…
        </p>
      </div>
    );
  if (q.isError)
    return (
      <EmptyState
        icon={<Clock />}
        title="We're still confirming your payment"
        description={`${errorMessage(q.error)} You won't be charged twice.`}
        action={
          <Link href="/orders" className={buttonVariants()}>
            Transactions
          </Link>
        }
      />
    );

  const p = q.data!;
  const target = p.order
    ? `/orders/${p.order.id}`
    : p.organizationId
      ? `/business/${p.organizationId}`
      : '/wallet';
  if (p.status === 'SUCCESS')
    return (
      <EmptyState
        icon={<CheckCircle2 className="text-primary" />}
        title="Payment confirmed"
        description={`${naira(p.paidKobo ?? p.expectedKobo)} received.${p.order ? ' We’re processing your order now.' : ' Your wallet has been funded.'}`}
        action={
          <Link href={target} className={buttonVariants()}>
            {p.order ? 'View order' : p.organizationId ? 'View business wallet' : 'View wallet'}
          </Link>
        }
      />
    );
  if (p.status === 'PENDING' || p.status === 'INITIALIZED' || p.status === 'REQUIRES_REVIEW')
    return (
      <EmptyState
        icon={<Clock />}
        title="Payment pending"
        description="Your bank hasn't confirmed this payment yet. This page will update; you can also check back later."
        action={
          <Link href={target} className={buttonVariants({ variant: 'secondary' })}>
            Continue
          </Link>
        }
      />
    );
  return (
    <EmptyState
      icon={<XCircle className="text-danger" />}
      title="Payment not completed"
      description="No money was taken for this attempt. You can try again."
      action={
        <Link href={target} className={buttonVariants()}>
          Try again
        </Link>
      }
    />
  );
}

export default function PaymentCallbackPage() {
  return (
    <Card className="mx-auto max-w-lg">
      <Suspense>
        <Callback />
      </Suspense>
    </Card>
  );
}
