'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CreditCard, Download, Eye, Wallet } from 'lucide-react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useRef, useState } from 'react';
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
import { StatusBadge, beneficiaryOf } from '@/components/order-bits';
import { ApiError, api, errorMessage, newIdempotencyKey } from '@/lib/api';
import { STATUS_TEXT, TERMINAL, dateTime, naira } from '@/lib/format';
import { useOrganizations } from '@/lib/commercial';
import type { OrderDetail, PaymentInit, WalletSummary } from '@/lib/types';

/** Members who may buy can pay from an active business wallet with their own PIN. */
function BusinessPay({ order, hasPin }: { order: OrderDetail; hasPin: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  const orgs = useOrganizations();
  const usable = (orgs.data ?? []).filter((o) => o.status === 'ACTIVE' && o.role !== 'VIEWER');
  const [orgId, setOrgId] = useState('');
  const [pin, setPin] = useState('');
  const key = useRef(newIdempotencyKey());
  const chosen = usable.find((o) => o.id === orgId) ?? usable[0];
  const pay = useMutation({
    mutationFn: () =>
      api(`/organizations/${chosen!.id}/orders/${order.id}/pay`, {
        method: 'POST',
        body: { pin },
        idempotencyKey: key.current,
      }),
    onSuccess: async () => {
      toast(`Paid from ${chosen!.name}. Delivering now…`, 'success');
      await qc.invalidateQueries({ queryKey: ['order', order.id] });
    },
    onError: () => {
      key.current = newIdempotencyKey();
    },
  });
  if (!chosen) return null;
  return (
    <form
      method="post"
      className="grid gap-3 rounded-control border border-border p-4"
      onSubmit={(e) => {
        e.preventDefault();
        pay.mutate();
      }}
    >
      <p className="font-medium">Pay from a business account</p>
      {usable.length > 1 ? (
        <Field label="Business">
          {(p) => (
            <select
              {...p}
              className="h-11 rounded-control border border-border bg-surface px-3"
              value={chosen.id}
              onChange={(e) => setOrgId(e.target.value)}
            >
              {usable.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      ) : null}
      {!hasPin ? (
        <p className="text-sm text-muted-foreground">
          <Link
            href="/wallet"
            className="font-medium text-primary underline-offset-2 hover:underline"
          >
            Set your transaction PIN
          </Link>{' '}
          to pay from {chosen.name}.
        </p>
      ) : (
        <>
          <Field label="Your PIN" error={pay.isError ? errorMessage(pay.error) : undefined}>
            {(p) => (
              <Input
                {...p}
                type="password"
                inputMode="numeric"
                autoComplete="off"
                maxLength={4}
                value={pin}
                onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                className="max-w-40 tracking-[0.5em]"
              />
            )}
          </Field>
          <Button
            type="submit"
            variant="soft"
            loading={pay.isPending}
            disabled={pin.length !== 4}
            className="justify-self-start"
          >
            Pay from {chosen.name}
          </Button>
        </>
      )}
    </form>
  );
}

function PayPanel({ order }: { order: OrderDetail }) {
  const qc = useQueryClient();
  const toast = useToast();
  const wallet = useQuery({ queryKey: ['wallet'], queryFn: () => api<WalletSummary>('/wallet') });
  const [pin, setPin] = useState('');
  const keys = useRef({ card: newIdempotencyKey(), wallet: newIdempotencyKey() });
  const card = useMutation({
    mutationFn: () =>
      api<PaymentInit>(`/orders/${order.id}/pay`, {
        method: 'POST',
        body: {},
        idempotencyKey: keys.current.card,
      }),
    onSuccess: (p) => {
      if (p.checkoutUrl) window.location.assign(p.checkoutUrl);
    },
  });
  const payWallet = useMutation({
    mutationFn: () =>
      api(`/orders/${order.id}/pay-with-wallet`, {
        method: 'POST',
        body: { pin },
        idempotencyKey: keys.current.wallet,
      }),
    onSuccess: async () => {
      toast(
        order.serviceRequestId ? 'Payment received.' : 'Payment received. Delivering now…',
        'success',
      );
      await qc.invalidateQueries({ queryKey: ['order', order.id] });
      await qc.invalidateQueries({ queryKey: ['wallet'] });
    },
    onError: () => {
      // A wrong PIN is not a duplicate: allow a fresh attempt.
      keys.current.wallet = newIdempotencyKey();
    },
  });
  const cancel = useMutation({
    mutationFn: () => api(`/orders/${order.id}/cancel`, { method: 'POST' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['order', order.id] }),
  });
  const w = wallet.data;
  const canWallet = Boolean(w?.enabled && w.status === 'ACTIVE');
  const enough = w ? BigInt(w.balanceKobo) >= BigInt(order.totalKobo) : false;

  return (
    <Card>
      <CardHeader>
        <CardTitle>Pay {naira(order.totalKobo)}</CardTitle>
        {order.expiresAt ? (
          <p className="text-sm text-muted-foreground">Pay before {dateTime(order.expiresAt)}.</p>
        ) : null}
      </CardHeader>
      <div className="grid gap-4">
        <Button size="lg" block onClick={() => card.mutate()} loading={card.isPending}>
          <CreditCard className="size-5" aria-hidden="true" /> Pay with card, transfer or USSD
        </Button>
        {card.isError ? <Alert tone="danger">{errorMessage(card.error)}</Alert> : null}
        {canWallet ? (
          <form
            method="post"
            className="grid gap-3 rounded-control border border-border p-4"
            onSubmit={(e) => {
              e.preventDefault();
              payWallet.mutate();
            }}
          >
            <p className="flex items-center gap-2 font-medium">
              <Wallet className="size-5 text-primary" aria-hidden="true" /> Wallet balance:{' '}
              {naira(w!.balanceKobo)}
            </p>
            {!w!.hasPin ? (
              <p className="text-sm text-muted-foreground">
                <Link
                  href="/wallet"
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  Set a wallet PIN
                </Link>{' '}
                to pay from your wallet.
              </p>
            ) : !enough ? (
              <p className="text-sm text-muted-foreground">
                Not enough balance.{' '}
                <Link
                  href="/wallet"
                  className="font-medium text-primary underline-offset-2 hover:underline"
                >
                  Fund your wallet
                </Link>
                .
              </p>
            ) : (
              <>
                <Field
                  label="Wallet PIN"
                  error={payWallet.isError ? errorMessage(payWallet.error) : undefined}
                >
                  {(p) => (
                    <Input
                      {...p}
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={4}
                      value={pin}
                      onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
                      className="max-w-40 tracking-[0.5em]"
                    />
                  )}
                </Field>
                <Button
                  type="submit"
                  variant="soft"
                  loading={payWallet.isPending}
                  disabled={pin.length !== 4}
                  className="justify-self-start"
                >
                  Pay from wallet
                </Button>
              </>
            )}
          </form>
        ) : null}
        <BusinessPay order={order} hasPin={Boolean(w?.hasPin)} />
        <Button
          variant="ghost"
          onClick={() => cancel.mutate()}
          loading={cancel.isPending}
          className="justify-self-start text-danger"
        >
          Cancel order
        </Button>
      </div>
    </Card>
  );
}

function TokenPanel({ orderId }: { orderId: string }) {
  const [show, setShow] = useState(false);
  const token = useQuery({
    queryKey: ['order-token', orderId],
    queryFn: () => api<{ token: string; units: string | null }>(`/orders/${orderId}/token`),
    enabled: show,
    staleTime: Infinity,
  });
  return (
    <Card className="border-primary">
      <CardHeader>
        <CardTitle>Electricity token</CardTitle>
      </CardHeader>
      {!show ? (
        <Button variant="soft" onClick={() => setShow(true)}>
          <Eye className="size-4" aria-hidden="true" /> Show token
        </Button>
      ) : token.isLoading ? (
        <Skeleton className="h-10" />
      ) : token.data ? (
        <div>
          <p className="font-mono text-2xl font-bold tracking-wider break-all">
            {token.data.token}
          </p>
          {token.data.units ? (
            <p className="mt-1 text-sm text-muted-foreground">{token.data.units}</p>
          ) : null}
          <Button
            size="sm"
            variant="secondary"
            className="mt-3"
            onClick={() => void navigator.clipboard?.writeText(token.data.token)}
          >
            Copy token
          </Button>
        </div>
      ) : (
        <Alert tone="danger">{errorMessage(token.error)}</Alert>
      )}
    </Card>
  );
}

export default function OrderPage() {
  const { id } = useParams<{ id: string }>();
  const q = useQuery({
    queryKey: ['order', id],
    queryFn: () => api<OrderDetail>(`/orders/${id}`),
    // Poll while the order is in flight.
    refetchInterval: (query) => {
      const s = query.state.data?.status;
      if (query.state.data?.serviceRequestId) return false;
      return s && !TERMINAL.has(s) && s !== 'PENDING_PAYMENT' ? 3000 : false;
    },
  });

  if (q.isLoading)
    return (
      <div className="grid gap-4" aria-busy="true">
        <span className="sr-only" role="status">
          Loading order…
        </span>
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-48" />
      </div>
    );
  if (q.isError || !q.data)
    return (
      <Card>
        <EmptyState
          title={
            q.error instanceof ApiError && q.error.status === 404
              ? 'Order not found'
              : "Couldn't load this order"
          }
          description={errorMessage(q.error)}
          action={
            <Link href="/orders" className={buttonVariants({ variant: 'secondary' })}>
              All transactions
            </Link>
          }
        />
      </Card>
    );

  const o = q.data;
  const to = beneficiaryOf(o);
  const paid = !['PENDING_PAYMENT', 'CANCELLED'].includes(o.status);
  return (
    <div className="mx-auto grid max-w-3xl gap-6">
      <Link
        href="/orders"
        className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden="true" /> Transactions
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{o.service}</h1>
          <p className="text-muted-foreground">{o.orderNumber}</p>
        </div>
        <div aria-live="polite">
          <StatusBadge status={o.status} />
        </div>
      </div>

      {o.serviceRequestId ? (
        <Alert tone="info" title="Business service">
          {o.status === 'PENDING_PAYMENT'
            ? 'Pay below to send your request to our partner. '
            : 'Track progress, documents and updates on the request page. '}
          <Link href={`/requests/${o.serviceRequestId}`} className="font-semibold underline">
            View request
          </Link>
        </Alert>
      ) : o.status === 'PROCESSING' || o.status === 'PAID' ? (
        <Alert tone="info">
          We&apos;re delivering your order. This page updates automatically.
        </Alert>
      ) : null}
      {o.status === 'REQUIRES_REVIEW' ? (
        <Alert tone="warning">
          We&apos;re confirming the result with the provider. You won&apos;t be charged twice;
          we&apos;ll notify you.
        </Alert>
      ) : null}
      {o.status === 'FAILED' || o.status === 'REFUND_PENDING' || o.status === 'REFUNDED' ? (
        <Alert tone="danger" title="This order was not delivered">
          {o.status === 'REFUNDED' ? 'Your money has been refunded.' : 'A refund is on its way.'}
          {o.failureReason ? ` (${o.failureReason})` : ''}
        </Alert>
      ) : null}

      {o.status === 'PENDING_PAYMENT' ? <PayPanel order={o} /> : null}
      {o.hasToken && o.status === 'SUCCESS' ? <TokenPanel orderId={o.id} /> : null}

      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          {[
            ['Recipient', to],
            ['Status', STATUS_TEXT[o.status]],
            ['Amount', naira(o.subtotalKobo)],
            ...(o.feeKobo !== '0' ? [['Service fee', naira(o.feeKobo)]] : []),
            ['Total', naira(o.totalKobo)],
            ['Placed', dateTime(o.createdAt)],
            ['Paid', dateTime(o.paidAt)],
            ['Completed', dateTime(o.completedAt)],
            ['Channel', o.channel === 'WHATSAPP' ? 'WhatsApp' : 'Web'],
          ].map(([k, v]) => (
            <div key={k}>
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="font-medium">{v ?? '—'}</dd>
            </div>
          ))}
        </dl>
        <div className="mt-6 flex flex-wrap gap-3">
          {paid ? (
            <a
              href={`/api/v1/orders/${o.id}/receipt.pdf`}
              className={buttonVariants({ variant: 'secondary' })}
              download
            >
              <Download className="size-4" aria-hidden="true" /> Download receipt (PDF)
            </a>
          ) : null}
          <Link href={`/support?order=${o.id}`} className={buttonVariants({ variant: 'ghost' })}>
            Get help with this order
          </Link>
        </div>
      </Card>

      {o.history.length > 0 ? (
        <Card>
          <CardHeader>
            <CardTitle>Timeline</CardTitle>
          </CardHeader>
          <ol className="grid gap-3 border-l-2 border-border pl-4 text-sm">
            {o.history.map((h, i) => (
              <li key={i}>
                <p className="font-medium">
                  {STATUS_TEXT[h.to as keyof typeof STATUS_TEXT] ?? h.to}
                </p>
                <p className="text-muted-foreground">{dateTime(h.at)}</p>
              </li>
            ))}
          </ol>
        </Card>
      ) : null}
    </div>
  );
}
