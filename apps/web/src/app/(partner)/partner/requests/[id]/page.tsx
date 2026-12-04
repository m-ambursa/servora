'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Eye, EyeOff } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useState } from 'react';
import {
  Alert,
  Button,
  Card,
  CardHeader,
  CardTitle,
  EmptyState,
  Field,
  Input,
  Select,
  Skeleton,
  Textarea,
  buttonVariants,
} from '@servora/ui';
import { DocumentList, RequestStatusBadge, Timeline, UploadBox } from '@/components/request-bits';
import { ApiError, api, errorMessage } from '@/lib/api';
import { dateTime } from '@/lib/format';
import { CATEGORY_TEXT } from '@/lib/requests';
import type { PartnerRequestView, ServiceRequestStatus } from '@/lib/types';

/** "proprietor.address.line" → [["Proprietor address line", value]] */
function flatten(value: unknown, path: string[] = []): Array<[string, string]> {
  if (value === null || value === undefined || value === '') return [];
  if (Array.isArray(value)) return value.flatMap((v, i) => flatten(v, [...path, String(i + 1)]));
  if (typeof value === 'object')
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
      flatten(v, [...path, k]),
    );
  const label = path.map((p) => p.replace(/([A-Z])/g, ' $1').toLowerCase()).join(' · ');
  return [
    [
      label,
      typeof value === 'boolean'
        ? value
          ? 'Yes'
          : 'No'
        : typeof value === 'string'
          ? value
          : JSON.stringify(value),
    ],
  ];
}

function KeyValues({ rows }: { rows: Array<[string, string]> }) {
  return (
    <dl className="grid gap-3 text-sm sm:grid-cols-2">
      {rows.map(([k, v]) => (
        <div key={k}>
          <dt className="text-muted-foreground first-letter:uppercase">{k}</dt>
          <dd className="font-medium break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}

function OfferPanel({ r, onDone }: { r: PartnerRequestView; onDone: () => void }) {
  const router = useRouter();
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState('');
  const accept = useMutation({
    mutationFn: () => api(`/partner/assignments/${r.assignment.id}/accept`, { method: 'POST' }),
    onSuccess: onDone,
  });
  const decline = useMutation({
    mutationFn: () =>
      api(`/partner/assignments/${r.assignment.id}/decline`, {
        method: 'POST',
        body: { reason },
      }),
    onSuccess: () => router.replace('/partner'),
  });
  const error = accept.error ?? decline.error;
  return (
    <Card className="border-primary">
      <CardHeader>
        <CardTitle>New offer</CardTitle>
      </CardHeader>
      {r.assignment.notes ? <p className="mb-4 text-sm">{r.assignment.notes}</p> : null}
      <p className="mb-4 text-sm text-muted-foreground">
        Customer details and documents unlock when you accept. Accept only if you hold a valid
        licence for this work and can start within the agreed time.
      </p>
      {error ? <Alert tone="danger">{errorMessage(error)}</Alert> : null}
      {declining ? (
        <form
          method="post"
          className="mt-2 grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            decline.mutate();
          }}
        >
          <Field label="Reason for declining">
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
              loading={decline.isPending}
              disabled={reason.trim().length < 5}
            >
              Decline offer
            </Button>
            <Button type="button" variant="secondary" onClick={() => setDeclining(false)}>
              Back
            </Button>
          </div>
        </form>
      ) : (
        <div className="mt-2 flex flex-wrap gap-3">
          <Button loading={accept.isPending} onClick={() => accept.mutate()}>
            Accept
          </Button>
          <Button variant="secondary" onClick={() => setDeclining(true)}>
            Decline
          </Button>
        </div>
      )}
    </Card>
  );
}

function SensitivePanel({ r }: { r: PartnerRequestView }) {
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState<Record<string, unknown> | null>(null);
  const reveal = useMutation({
    mutationFn: () =>
      api<{ sensitive: Record<string, unknown> }>(`/partner/requests/${r.id}/sensitive`, {
        method: 'POST',
        body: { reason },
      }),
    onSuccess: (res) => setShown(res.sensitive),
  });
  const masked = flatten(r.sensitive ?? {});
  if (masked.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Protected details</CardTitle>
      </CardHeader>
      {shown ? (
        <>
          <KeyValues rows={flatten(shown)} />
          <Button variant="secondary" className="mt-4" onClick={() => setShown(null)}>
            <EyeOff className="size-4" aria-hidden="true" /> Hide
          </Button>
        </>
      ) : (
        <>
          <KeyValues rows={masked} />
          <form
            method="post"
            className="mt-4 grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              reveal.mutate();
            }}
          >
            {reveal.isError ? <Alert tone="danger">{errorMessage(reveal.error)}</Alert> : null}
            <Field
              label="Why do you need to see these?"
              hint="Every view is logged with your reason, for the customer's protection."
            >
              {(p) => (
                <Input
                  {...p}
                  value={reason}
                  onChange={(e) => setReason(e.target.value)}
                  maxLength={1000}
                  placeholder="e.g. Entering NIN on the CAC portal"
                />
              )}
            </Field>
            <Button
              type="submit"
              variant="secondary"
              className="justify-self-start"
              loading={reveal.isPending}
              disabled={reason.trim().length < 5}
            >
              <Eye className="size-4" aria-hidden="true" /> Show details
            </Button>
          </form>
        </>
      )}
    </Card>
  );
}

const NEXT: Partial<Record<ServiceRequestStatus, Array<{ to: string; label: string }>>> = {
  IN_PROGRESS: [
    { to: 'SUBMITTED_TO_AUTHORITY', label: 'Submitted to the authority' },
    { to: 'AWAITING_CUSTOMER_INFO', label: 'Need information from the customer' },
    { to: 'COMPLETED', label: 'Completed' },
  ],
  SUBMITTED_TO_AUTHORITY: [
    { to: 'AWAITING_CUSTOMER_INFO', label: 'Need information from the customer' },
    { to: 'COMPLETED', label: 'Completed' },
  ],
};

function WorkPanel({ r, onDone }: { r: PartnerRequestView; onDone: () => void }) {
  const options = NEXT[r.status] ?? [];
  const [to, setTo] = useState(options[0]?.to ?? '');
  const [note, setNote] = useState('');
  const [reference, setReference] = useState(r.officialReference ?? '');
  const [refError, setRefError] = useState<string | null>(null);
  const move = useMutation({
    mutationFn: () =>
      api(`/partner/requests/${r.id}/transition`, {
        method: 'POST',
        body: { to, ...(note.trim() ? { note: note.trim() } : {}) },
      }),
    onSuccess: () => {
      setNote('');
      onDone();
    },
  });
  const saveRef = useMutation({
    mutationFn: () =>
      api(`/partner/requests/${r.id}/reference`, { method: 'POST', body: { reference } }),
    onSuccess: () => {
      setRefError(null);
      onDone();
    },
    onError: (err) => {
      const fe = err instanceof ApiError ? err.fieldErrors[0] : undefined;
      setRefError(fe?.message ?? errorMessage(err));
    },
  });
  if (options.length === 0) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Update progress</CardTitle>
      </CardHeader>
      <div className="grid gap-6">
        <form
          method="post"
          className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end"
          onSubmit={(e) => {
            e.preventDefault();
            saveRef.mutate();
          }}
        >
          <Field
            label="Official reference"
            hint="CAC registration number (RC/BN), NIMC tracking ID or court reference."
            error={refError ?? undefined}
          >
            {(p) => (
              <Input {...p} value={reference} onChange={(e) => setReference(e.target.value)} />
            )}
          </Field>
          <Button
            type="submit"
            variant="secondary"
            loading={saveRef.isPending}
            disabled={reference.trim().length < 3}
          >
            Save reference
          </Button>
        </form>
        <form
          method="post"
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            move.mutate();
          }}
        >
          {move.isError ? <Alert tone="danger">{errorMessage(move.error)}</Alert> : null}
          <Field label="New status">
            {(p) => (
              <Select {...p} value={to} onChange={(e) => setTo(e.target.value)}>
                {options.map((o) => (
                  <option key={o.to} value={o.to}>
                    {o.label}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field
            label={to === 'AWAITING_CUSTOMER_INFO' ? 'What do you need?' : 'Note to the customer'}
            hint={
              to === 'COMPLETED'
                ? 'Upload the certificate or final document first. CAC requests also need the official reference.'
                : 'The customer sees this. Never include NINs or other protected details.'
            }
          >
            {(p) => (
              <Textarea
                {...p}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={2000}
              />
            )}
          </Field>
          <Button
            type="submit"
            className="justify-self-start"
            loading={move.isPending}
            disabled={to === 'AWAITING_CUSTOMER_INFO' && note.trim().length < 2}
          >
            Update status
          </Button>
        </form>
      </div>
    </Card>
  );
}

function NotePanel({ r, onDone }: { r: PartnerRequestView; onDone: () => void }) {
  const [note, setNote] = useState('');
  const [visible, setVisible] = useState(false);
  const add = useMutation({
    mutationFn: () =>
      api(`/partner/requests/${r.id}/notes`, {
        method: 'POST',
        body: { note, visibleToCustomer: visible },
      }),
    onSuccess: () => {
      setNote('');
      onDone();
    },
  });
  return (
    <form
      method="post"
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        add.mutate();
      }}
    >
      {add.isError ? <Alert tone="danger">{errorMessage(add.error)}</Alert> : null}
      <Field label="Add a note">
        {(p) => (
          <Textarea
            {...p}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={2000}
          />
        )}
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          className="size-4 accent-primary"
          checked={visible}
          onChange={(e) => setVisible(e.target.checked)}
        />
        Show this note to the customer
      </label>
      <Button
        type="submit"
        variant="secondary"
        className="justify-self-start"
        loading={add.isPending}
        disabled={note.trim().length < 2}
      >
        Add note
      </Button>
    </form>
  );
}

export default function PartnerRequestPage() {
  const { id } = useParams<{ id: string }>();
  const qc = useQueryClient();
  const q = useQuery({
    queryKey: ['partner-request', id],
    queryFn: () => api<PartnerRequestView>(`/partner/requests/${id}`),
    refetchInterval: (query) =>
      query.state.data?.documents?.some((d) => d.state === 'SCANNING' || d.state === 'UPLOADING')
        ? 2000
        : false,
  });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['partner-request', id] });
    void qc.invalidateQueries({ queryKey: ['partner-assignments'] });
  };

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
          title="Request not available"
          description={errorMessage(q.error)}
          action={
            <Link href="/partner" className={buttonVariants({ variant: 'secondary' })}>
              Assignments
            </Link>
          }
        />
      </Card>
    );

  const r = q.data;
  const active = !r.offerOnly && r.assignment.status === 'ACCEPTED';
  return (
    <div className="mx-auto grid max-w-3xl gap-6">
      <Link
        href="/partner"
        className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden="true" /> Assignments
      </Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{r.title}</h1>
          <p className="text-muted-foreground">
            {r.requestNumber} · submitted {dateTime(r.submittedAt)}
          </p>
        </div>
        <RequestStatusBadge status={r.status} />
      </div>

      {r.offerOnly ? <OfferPanel r={r} onDone={refresh} /> : null}
      {r.assignment.status === 'COMPLETED' ? (
        <Alert tone="success" title="Work completed">
          {r.officialReference ? `Official reference ${r.officialReference}. ` : ''}
          Completed {dateTime(r.completedAt)}. Customer details and documents are no longer
          available to you.
        </Alert>
      ) : null}

      {active ? (
        <>
          <WorkPanel r={r} onDone={refresh} />
          <Card>
            <CardHeader>
              <CardTitle>Application details</CardTitle>
            </CardHeader>
            {r.customer?.name ? (
              <p className="mb-4 text-sm">
                Customer: <span className="font-medium">{r.customer.name}</span>. Contact the
                customer through Servora (use a note or “Need information”), not directly.
              </p>
            ) : null}
            <KeyValues rows={flatten(r.details ?? {})} />
          </Card>
          <SensitivePanel r={r} />
          <Card>
            <CardHeader>
              <CardTitle>Documents</CardTitle>
            </CardHeader>
            <div className="grid gap-4">
              <DocumentList
                documents={r.documents ?? []}
                downloadPath={(d) => `/partner/requests/${r.id}/documents/${d.id}/download`}
              />
              <UploadBox
                base={`/partner/requests/${r.id}`}
                categories={['CERTIFICATE', 'AFFIDAVIT_FINAL', 'RECEIPT', 'OTHER'].map((c) => ({
                  category: c,
                  label: CATEGORY_TEXT[c] ?? c,
                  hint:
                    c === 'OTHER'
                      ? 'Working documents. The customer can see everything you upload here.'
                      : 'The final document for the customer.',
                }))}
                onUploaded={refresh}
              />
            </div>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Timeline</CardTitle>
            </CardHeader>
            <div className="grid gap-6">
              <Timeline entries={r.timeline ?? []} />
              <NotePanel r={r} onDone={refresh} />
            </div>
          </Card>
        </>
      ) : null}
    </div>
  );
}
