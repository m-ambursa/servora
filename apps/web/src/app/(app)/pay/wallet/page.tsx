'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useRef, useState } from 'react';
import {
  Alert,
  Button,
  Card,
  CardHeader,
  CardTitle,
  EmptyState,
  Field,
  Input,
  Skeleton,
  buttonVariants,
  useToast,
} from '@servora/ui';
import { api, errorMessage, newIdempotencyKey } from '@/lib/api';
import { naira } from '@/lib/format';

interface LinkInfo {
  orderId: string;
  orderNumber: string;
  status: string;
  service: string;
  product: string | null;
  beneficiary: Record<string, string>;
  totalKobo: string;
  expiresAt: string;
}

/** Confirms a wallet payment started on WhatsApp. The PIN is only ever typed here. */
function Confirm() {
  const token = useSearchParams().get('t') ?? '';
  const router = useRouter();
  const toast = useToast();
  const [pin, setPin] = useState('');
  const key = useRef(newIdempotencyKey());
  const info = useQuery({
    queryKey: ['wallet-link', token],
    queryFn: () => api<LinkInfo>('/wallet-links/describe', { method: 'POST', body: { token } }),
    enabled: token.length > 20,
    retry: false,
  });
  const confirm = useMutation({
    mutationFn: () =>
      api('/wallet-links/confirm', {
        method: 'POST',
        body: { token, pin },
        idempotencyKey: key.current,
      }),
    onSuccess: () => {
      toast('Payment received. Delivering now…', 'success');
      router.replace(`/orders/${info.data!.orderId}`);
    },
    onError: () => {
      key.current = newIdempotencyKey();
      setPin('');
    },
  });

  if (token.length <= 20 || info.isError)
    return (
      <EmptyState
        title="This payment link can't be used"
        description={info.isError ? errorMessage(info.error) : 'The link is incomplete.'}
        action={
          <Link href="/orders" className={buttonVariants({ variant: 'secondary' })}>
            Your transactions
          </Link>
        }
      />
    );
  if (info.isLoading) return <Skeleton className="h-48" />;
  const o = info.data!;
  if (o.status !== 'PENDING_PAYMENT')
    return (
      <EmptyState
        title="This order is no longer awaiting payment"
        action={
          <Link href={`/orders/${o.orderId}`} className={buttonVariants()}>
            View order
          </Link>
        }
      />
    );
  const b = o.beneficiary;
  return (
    <>
      <CardHeader>
        <CardTitle>Confirm wallet payment</CardTitle>
        <p className="text-sm text-muted-foreground">Started on WhatsApp · {o.orderNumber}</p>
      </CardHeader>
      <dl className="grid gap-2 rounded-control bg-surface-muted p-4 text-sm">
        <div className="flex justify-between gap-4">
          <dt className="text-muted-foreground">Item</dt>
          <dd className="text-right font-medium">{o.product ?? o.service}</dd>
        </div>
        {(b.phone ?? b.meterNumber ?? b.smartcardNumber) ? (
          <div className="flex justify-between gap-4">
            <dt className="text-muted-foreground">For</dt>
            <dd className="font-medium">{b.phone ?? b.meterNumber ?? b.smartcardNumber}</dd>
          </div>
        ) : null}
        <div className="flex justify-between gap-4 border-t border-border pt-2 text-base">
          <dt className="font-semibold">Total</dt>
          <dd className="font-bold">{naira(o.totalKobo)}</dd>
        </div>
      </dl>
      <form
        method="post"
        className="mt-5 grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          confirm.mutate();
        }}
      >
        {confirm.isError ? <Alert tone="danger">{errorMessage(confirm.error)}</Alert> : null}
        <Field label="Wallet PIN">
          {(p) => (
            <Input
              {...p}
              type="password"
              inputMode="numeric"
              autoComplete="off"
              maxLength={4}
              value={pin}
              onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
              className="tracking-[0.5em]"
            />
          )}
        </Field>
        <Button
          type="submit"
          size="lg"
          block
          loading={confirm.isPending}
          disabled={pin.length !== 4}
        >
          Pay {naira(o.totalKobo)}
        </Button>
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <ShieldCheck className="size-4 shrink-0 text-primary" aria-hidden="true" />
          Never send your PIN on WhatsApp. This link works once and only for your account.
        </p>
      </form>
    </>
  );
}

export default function WalletLinkPage() {
  return (
    <Card className="mx-auto max-w-md">
      <Suspense>
        <Confirm />
      </Suspense>
    </Card>
  );
}
