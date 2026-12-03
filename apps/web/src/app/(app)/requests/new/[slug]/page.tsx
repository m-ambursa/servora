'use client';

import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useRef, useState } from 'react';
import { useForm } from 'react-hook-form';
import { SERVICE_REQUEST_TYPE_INFO, serviceRequestTypeForSlug } from '@servora/shared';
import { Alert, Button, Card, CardHeader, CardTitle, EmptyState, Skeleton, cn } from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { IntermediaryNotice } from '@/components/request-bits';
import {
  type RequestFormValues,
  RequestFields,
  defaultValues,
  requestResolver,
  toPayload,
} from '@/components/request-form';
import { ApiError, api, errorMessage, newIdempotencyKey } from '@/lib/api';
import { naira } from '@/lib/format';
import { useRequestCatalogue } from '@/lib/requests';
import type { RequestDetail } from '@/lib/types';

function NewRequest() {
  const { slug } = useParams<{ slug: string }>();
  const editId = useSearchParams().get('edit');
  const router = useRouter();
  const type = serviceRequestTypeForSlug(slug);
  const catalogue = useRequestCatalogue();
  const existing = useQuery({
    queryKey: ['request', editId],
    queryFn: () => api<RequestDetail>(`/service-requests/${editId}`),
    enabled: Boolean(editId),
  });
  const [error, setError] = useState<string | null>(null);
  const key = useRef<{ fingerprint: string; key: string } | null>(null);
  const form = useForm<RequestFormValues>({
    resolver: type ? requestResolver(type, { skipSensitive: Boolean(editId) }) : undefined,
    defaultValues: type ? defaultValues(type) : undefined,
    shouldFocusError: true,
  });

  const loaded = existing.data;
  useEffect(() => {
    if (loaded && type)
      form.reset({ productId: loaded.product?.id ?? '', details: loaded.details, sensitive: {} });
  }, [loaded, type, form]);

  if (!type)
    return (
      <Card>
        <EmptyState
          title="Service not found"
          action={
            <Link href="/requests" className="font-medium text-primary">
              All business services
            </Link>
          }
        />
      </Card>
    );
  const info = SERVICE_REQUEST_TYPE_INFO[type];
  const entry = catalogue.data?.types.find((t) => t.type === type);

  if (catalogue.isLoading || (editId && existing.isLoading))
    return (
      <div className="grid gap-4" aria-busy="true">
        <span className="sr-only" role="status">
          Loading form…
        </span>
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-64" />
      </div>
    );
  if (catalogue.isError || !entry)
    return (
      <Alert tone="danger">{errorMessage(catalogue.error ?? new Error('Not available'))}</Alert>
    );
  if (!entry.available)
    return (
      <Card>
        <EmptyState
          title={`${info.title} is not available yet`}
          description="Our support team can tell you when it opens."
          action={
            <Link href="/support" className="font-medium text-primary">
              Talk to support
            </Link>
          }
        />
      </Card>
    );
  if (editId && loaded && !loaded.canEdit)
    return <Alert tone="warning">This request can no longer be edited.</Alert>;

  const productId = form.watch('productId');
  const onSubmit = form.handleSubmit(async (values) => {
    setError(null);
    const payload = toPayload(type, values);
    try {
      if (editId) {
        await api(`/service-requests/${editId}`, {
          method: 'PATCH',
          body: { productId: payload.productId, details: payload.details },
        });
        router.push(`/requests/${editId}`);
        return;
      }
      // Same key for identical retries (double taps, network errors); new key when edited.
      const fingerprint = JSON.stringify(payload);
      if (key.current?.fingerprint !== fingerprint)
        key.current = { fingerprint, key: newIdempotencyKey() };
      const created = await api<RequestDetail>('/service-requests', {
        method: 'POST',
        body: { type, ...payload },
        idempotencyKey: key.current.key,
      });
      router.push(`/requests/${created.id}`);
    } catch (err) {
      setError(
        err instanceof ApiError && err.fieldErrors.length > 0
          ? `Please check: ${err.fieldErrors.map((f) => f.message).join('; ')}`
          : errorMessage(err),
      );
    }
  });

  return (
    <div className="mx-auto grid max-w-3xl gap-6">
      <Link
        href={editId ? `/requests/${editId}` : '/requests'}
        className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" aria-hidden="true" />{' '}
        {editId ? 'Back to request' : 'Business services'}
      </Link>
      <PageHeader
        title={editId ? `Edit: ${info.title}` : info.title}
        description={`${info.summary} Typical time: ${info.typicalDuration}.`}
      />
      <IntermediaryNotice text={info.disclaimer} />
      <form onSubmit={onSubmit} noValidate className="grid gap-6">
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <fieldset className="grid gap-3">
          <legend className="mb-2 font-semibold">Choose an option</legend>
          {entry.options.map((o) => (
            <label
              key={o.productId}
              className={cn(
                'flex cursor-pointer items-center justify-between gap-3 rounded-card border border-border bg-surface p-4 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-ring',
                productId === o.productId && 'border-primary bg-primary-soft/40',
              )}
            >
              <span className="flex items-center gap-3">
                <input
                  type="radio"
                  value={o.productId}
                  className="size-4 accent-primary"
                  {...form.register('productId', {
                    onChange: () => {
                      if (o.affidavitType)
                        form.setValue('details.affidavitType' as never, o.affidavitType as never);
                    },
                  })}
                />
                <span className="font-medium">{o.name}</span>
              </span>
              <span className="font-semibold">{naira(o.totalKobo)}</span>
            </label>
          ))}
          {form.formState.errors.productId ? (
            <p role="alert" className="text-sm font-medium text-danger">
              {form.formState.errors.productId.message}
            </p>
          ) : null}
          <p className="text-sm text-muted-foreground">
            Prices include the official fees and our service fee. You pay after the next step.
          </p>
        </fieldset>
        <RequestFields type={type} form={form} skipSensitive={Boolean(editId)} />
        <Card>
          <CardHeader>
            <CardTitle>What happens next</CardTitle>
          </CardHeader>
          <ol className="grid list-decimal gap-1 pl-5 text-sm">
            <li>
              {editId ? 'Save your changes.' : 'Save these details.'} Nothing is sent to{' '}
              {info.authority} yet.
            </li>
            <li>
              Upload the documents we ask for: {info.documents.map((d) => d.label).join(', ')}.
            </li>
            <li>Read the notice, then pay. A licensed partner then starts work.</li>
          </ol>
        </Card>
        <Button type="submit" block loading={form.formState.isSubmitting}>
          {editId ? 'Save changes' : 'Save and continue'}
        </Button>
      </form>
    </div>
  );
}

export default function NewRequestPage() {
  return (
    <Suspense>
      <NewRequest />
    </Suspense>
  );
}
