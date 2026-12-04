'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, Circle, Pencil } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import { SERVICE_REQUEST_TYPE_INFO, type ServiceRequestType } from '@servora/shared';
import {
  Alert,
  Button,
  Card,
  CardHeader,
  CardTitle,
  EmptyState,
  Field,
  Skeleton,
  Textarea,
  buttonVariants,
  useToast,
} from '@servora/ui';
import { StatusBadge } from '@/components/order-bits';
import {
  DocumentList,
  IntermediaryNotice,
  RequestStatusBadge,
  Timeline,
  UploadBox,
} from '@/components/request-bits';
import { ApiError, api, errorMessage } from '@/lib/api';
import { dateTime, naira } from '@/lib/format';
import { slugForType, useRequestCatalogue } from '@/lib/requests';
import type { RequestDetail } from '@/lib/types';

const TERMINAL = new Set(['COMPLETED', 'REJECTED', 'CANCELLED']);

/** Paid, but the payment has not yet moved the request out of draft (a few seconds). */
function paidAwaitingSubmission(r: RequestDetail): boolean {
  return (
    r.status === 'DRAFT' &&
    Boolean(r.order) &&
    !['PENDING_PAYMENT', 'CANCELLED', 'FAILED'].includes(r.order!.status)
  );
}

function Checklist({ r }: { r: RequestDetail }) {
  return (
    <ul className="grid gap-2 text-sm">
      {r.requirements.map((req) => {
        const have = r.documents.filter(
          (d) => d.category === req.category && d.state !== 'REJECTED',
        ).length;
        const done = have >= Math.max(req.min, 1);
        return (
          <li key={req.category + req.label} className="flex items-start gap-2">
            {done ? (
              <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
            ) : (
              <Circle className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span>
              <span className="font-medium">{req.label}</span>
              {req.min === 0 ? ' (optional)' : ''}
              <span className="sr-only">{done ? ' – uploaded' : ' – still needed'}</span>
              <span className="block text-muted-foreground">{req.hint}</span>
            </span>
          </li>
        );
      })}
    </ul>
  );
}

function missingDocuments(r: RequestDetail): string[] {
  return r.requirements
    .filter(
      (req) =>
        req.min > 0 &&
        r.documents.filter((d) => d.category === req.category && d.state !== 'REJECTED').length <
          req.min,
    )
    .map((req) => req.label);
}

function SubmitPanel({ r }: { r: RequestDetail }) {
  const router = useRouter();
  const catalogue = useRequestCatalogue();
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const info = SERVICE_REQUEST_TYPE_INFO[r.type as ServiceRequestType];
  const submit = useMutation({
    mutationFn: () =>
      api<RequestDetail & { payOrderId: string }>(`/service-requests/${r.id}/submit`, {
        method: 'POST',
        body: {
          acceptDisclaimer: true,
          disclaimerVersion: catalogue.data?.disclaimerVersion ?? '',
        },
      }),
    onSuccess: (res) => router.push(`/orders/${res.payOrderId}`),
    onError: (err) => setError(errorMessage(err)),
  });
  const missing = missingDocuments(r);
  const scanning = r.documents.some((d) => d.state === 'UPLOADING' || d.state === 'SCANNING');
  if (r.order?.status === 'PENDING_PAYMENT')
    return (
      <Card className="border-primary">
        <CardHeader>
          <CardTitle>Payment</CardTitle>
        </CardHeader>
        <p className="text-sm">
          Your request is ready. Pay {naira(r.order.totalKobo)} to send it to our partner.
        </p>
        <Link href={`/orders/${r.order.id}`} className={`${buttonVariants()} mt-4`}>
          Pay now
        </Link>
      </Card>
    );
  return (
    <Card className="border-primary">
      <CardHeader>
        <CardTitle>Submit and pay</CardTitle>
      </CardHeader>
      <form
        method="post"
        className="grid gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          if (!accepted) {
            setError('Please confirm you have read the notice.');
            return;
          }
          submit.mutate();
        }}
      >
        {error ? <Alert tone="danger">{error}</Alert> : null}
        {missing.length > 0 ? (
          <Alert tone="warning">Upload these first: {missing.join(', ')}.</Alert>
        ) : null}
        {scanning ? (
          <p className="text-sm text-muted-foreground" role="status">
            We&apos;re checking your files. This takes a few seconds.
          </p>
        ) : null}
        <IntermediaryNotice text={info.disclaimer} />
        <label className="flex items-start gap-3 text-sm">
          <input
            type="checkbox"
            className="mt-0.5 size-4 accent-primary"
            checked={accepted}
            onChange={(e) => setAccepted(e.target.checked)}
          />
          <span>
            I have read this notice. I understand Servora is an intermediary and that{' '}
            {info.authority} makes the final decision.
          </span>
        </label>
        {r.price ? (
          <dl className="grid grid-cols-2 gap-1 text-sm">
            <dt className="text-muted-foreground">Service</dt>
            <dd className="text-right">{naira(r.price.subtotalKobo)}</dd>
            {r.price.feeKobo !== '0' ? (
              <>
                <dt className="text-muted-foreground">Fee</dt>
                <dd className="text-right">{naira(r.price.feeKobo)}</dd>
              </>
            ) : null}
            <dt className="font-semibold">Total</dt>
            <dd className="text-right font-semibold">{naira(r.price.totalKobo)}</dd>
          </dl>
        ) : null}
        <Button
          type="submit"
          block
          loading={submit.isPending}
          disabled={missing.length > 0 || scanning}
        >
          Continue to payment
        </Button>
      </form>
    </Card>
  );
}

function RespondPanel({ r, onDone }: { r: RequestDetail; onDone: () => void }) {
  const [message, setMessage] = useState('');
  const respond = useMutation({
    mutationFn: () =>
      api(`/service-requests/${r.id}/respond`, { method: 'POST', body: { message } }),
    onSuccess: () => {
      setMessage('');
      onDone();
    },
  });
  return (
    <Card className="border-warning">
      <CardHeader>
        <CardTitle>We need more information</CardTitle>
      </CardHeader>
      <p className="mb-4 text-sm">
        See the latest update below. Upload any document we asked for, then send us a reply.
      </p>
      <form
        method="post"
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          respond.mutate();
        }}
      >
        {respond.isError ? <Alert tone="danger">{errorMessage(respond.error)}</Alert> : null}
        <Field label="Your reply" hint="Do not type your NIN or passwords here.">
          {(p) => (
            <Textarea
              {...p}
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              maxLength={4000}
            />
          )}
        </Field>
        <Button
          type="submit"
          loading={respond.isPending}
          disabled={message.trim().length < 2}
          className="justify-self-start"
        >
          Send reply
        </Button>
      </form>
    </Card>
  );
}

function CancelPanel({ r, onDone }: { r: RequestDetail; onDone: () => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const cancel = useMutation({
    mutationFn: () => api(`/service-requests/${r.id}/cancel`, { method: 'POST', body: { reason } }),
    onSuccess: onDone,
  });
  const paid = Boolean(
    r.order && r.order.status !== 'PENDING_PAYMENT' && r.order.status !== 'CANCELLED',
  );
  if (!open)
    return (
      <Button
        variant="ghost"
        className="justify-self-start text-danger"
        onClick={() => setOpen(true)}
      >
        Cancel this request
      </Button>
    );
  return (
    <Card>
      <form
        method="post"
        className="grid gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          cancel.mutate();
        }}
      >
        {cancel.isError ? <Alert tone="danger">{errorMessage(cancel.error)}</Alert> : null}
        <p className="text-sm">
          {paid
            ? 'Your payment will be refunded, less any official fees already paid on your behalf.'
            : 'Nothing has been paid, so nothing will be charged.'}
        </p>
        <Field label="Why are you cancelling?">
          {(p) => (
            <Textarea
              {...p}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={1000}
            />
          )}
        </Field>
        <div className="flex flex-wrap gap-3">
          <Button
            type="submit"
            variant="danger"
            loading={cancel.isPending}
            disabled={reason.trim().length < 5}
          >
            Cancel request
          </Button>
          <Button type="button" variant="secondary" onClick={() => setOpen(false)}>
            Keep it
          </Button>
        </div>
      </form>
    </Card>
  );
}

export default function RequestPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({
    queryKey: ['request', id],
    queryFn: () => api<RequestDetail>(`/service-requests/${id}`),
    // Poll while files are being checked, and slowly while work is in progress.
    refetchInterval: (query) => {
      const r = query.state.data;
      if (!r) return false;
      if (r.documents.some((d) => d.state === 'SCANNING' || d.state === 'UPLOADING')) return 2000;
      if (paidAwaitingSubmission(r)) return 3000;
      return TERMINAL.has(r.status) || r.status === 'DRAFT' ? false : 30_000;
    },
  });
  const refresh = () => void qc.invalidateQueries({ queryKey: ['request', id] });
  const remove = useMutation({
    mutationFn: (docId: string) =>
      api(`/service-requests/${id}/documents/${docId}`, { method: 'DELETE' }),
    onSuccess: refresh,
    onError: (err) => toast(errorMessage(err), 'danger'),
  });

  if (q.isLoading)
    return (
      <div className="grid gap-4" aria-busy="true">
        <span className="sr-only" role="status">
          Loading request…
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
              ? 'Request not found'
              : "Couldn't load this request"
          }
          description={errorMessage(q.error)}
          action={
            <Link href="/requests" className={buttonVariants({ variant: 'secondary' })}>
              All requests
            </Link>
          }
        />
      </Card>
    );

  const r = q.data;
  const canUpload = r.status === 'DRAFT' || r.status === 'AWAITING_CUSTOMER_INFO';
  const outputs = r.documents.filter((d) =>
    ['CERTIFICATE', 'AFFIDAVIT_FINAL', 'RECEIPT'].includes(d.category),
  );
  const mine = r.documents.filter((d) => !outputs.includes(d));
  return (
    <div className="mx-auto grid max-w-3xl gap-6">
      <Link
        href="/requests"
        className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden="true" /> Business services
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{r.title}</h1>
          <p className="text-muted-foreground">{r.requestNumber}</p>
        </div>
        <div aria-live="polite" data-testid="request-status">
          <RequestStatusBadge status={r.status} />
        </div>
      </div>

      {r.status === 'COMPLETED' ? (
        <Alert tone="success" title="Completed">
          {r.officialReference ? `Official reference: ${r.officialReference}. ` : ''}
          Your documents are below.
        </Alert>
      ) : null}
      {r.status === 'REJECTED' || r.status === 'CANCELLED' ? (
        <Alert
          tone={r.status === 'REJECTED' ? 'danger' : 'info'}
          title={r.status === 'REJECTED' ? 'Not completed' : 'Cancelled'}
        >
          {r.closureReason ?? ''}{' '}
          {r.order && r.order.status !== 'CANCELLED'
            ? 'Any refund due is shown on the payment.'
            : ''}
        </Alert>
      ) : null}

      {r.status === 'AWAITING_CUSTOMER_INFO' ? <RespondPanel r={r} onDone={refresh} /> : null}

      {outputs.length > 0 ? (
        <Card className="border-primary">
          <CardHeader>
            <CardTitle>Your documents</CardTitle>
          </CardHeader>
          <DocumentList
            documents={outputs}
            downloadPath={(d) => `/service-requests/${r.id}/documents/${d.id}/download`}
          />
        </Card>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Documents you provide</CardTitle>
        </CardHeader>
        <div className="grid gap-4">
          <Checklist r={r} />
          <DocumentList
            documents={mine}
            downloadPath={(d) => `/service-requests/${r.id}/documents/${d.id}/download`}
            onRemove={r.status === 'DRAFT' ? (d) => remove.mutate(d.id) : undefined}
          />
          {canUpload ? (
            <UploadBox
              base={`/service-requests/${r.id}`}
              categories={r.requirements.map((req) => ({
                category: req.category,
                label: req.label,
                hint: req.hint,
              }))}
              onUploaded={refresh}
            />
          ) : null}
        </div>
      </Card>

      {paidAwaitingSubmission(r) ? (
        <Alert tone="info" title="Payment received">
          We&apos;re sending your request to our team. This page updates automatically.
        </Alert>
      ) : r.status === 'DRAFT' ? (
        <SubmitPanel r={r} />
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Details</CardTitle>
        </CardHeader>
        <dl className="grid gap-3 text-sm sm:grid-cols-2">
          {[
            ['Option', r.product?.name],
            ['Started', dateTime(r.createdAt)],
            ['Submitted', dateTime(r.submittedAt)],
            ['Completed', dateTime(r.completedAt)],
            ...Object.entries(r.sensitive).map(([k, v]) => [
              k === 'proprietorNin' || k === 'nin'
                ? 'NIN'
                : k.replace(/([A-Z])/g, ' $1').toLowerCase(),
              Array.isArray(v) ? v.join(', ') : String(v),
            ]),
          ].map(([k, v]) => (
            <div key={k}>
              <dt className="text-muted-foreground first-letter:uppercase">{k}</dt>
              <dd className="font-medium break-words">{v ?? '—'}</dd>
            </div>
          ))}
        </dl>
        {r.order ? (
          <p className="mt-4 flex flex-wrap items-center gap-2 text-sm">
            Payment:{' '}
            <Link
              href={`/orders/${r.order.id}`}
              className="font-medium text-primary hover:underline"
            >
              {r.order.orderNumber}
            </Link>
            <StatusBadge status={r.order.status} />
          </p>
        ) : null}
        <div className="mt-6 flex flex-wrap gap-3">
          {r.canEdit && r.status === 'DRAFT' ? (
            <Link
              href={`/requests/new/${slugForType(r.type)}?edit=${r.id}`}
              className={buttonVariants({ variant: 'secondary' })}
            >
              <Pencil className="size-4" aria-hidden="true" /> Edit details
            </Link>
          ) : null}
          <Link
            href={`/support?request=${r.requestNumber}`}
            className={buttonVariants({ variant: 'ghost' })}
          >
            Get help with this request
          </Link>
        </div>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Timeline</CardTitle>
        </CardHeader>
        <Timeline entries={r.timeline} />
      </Card>

      {r.canCancel ? <CancelPanel r={r} onDone={refresh} /> : null}
    </div>
  );
}
