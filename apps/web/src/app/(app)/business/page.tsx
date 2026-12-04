'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import { Building2, ChevronRight } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { createOrganizationSchema } from '@servora/shared';
import {
  Alert,
  Badge,
  Button,
  Card,
  CardDescription,
  CardHeader,
  CardTitle,
  Field,
  Input,
  Skeleton,
} from '@servora/ui';
import { PageHeader } from '@/components/app-shell';
import { api, applyFieldErrors, errorMessage } from '@/lib/api';
import {
  ORG_STATUS_TEXT,
  type OrganizationDetail,
  ROLE_TEXT,
  useOrganizations,
} from '@/lib/commercial';

type In = z.input<typeof createOrganizationSchema>;

function CreateForm({ onCancel }: { onCancel?: () => void }) {
  const router = useRouter();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<In>({
    resolver: zodResolver(createOrganizationSchema),
    defaultValues: { name: '' },
  });
  const e = form.formState.errors;
  const onSubmit = form.handleSubmit(async (v) => {
    setError(null);
    try {
      const org = await api<OrganizationDetail>('/organizations', {
        method: 'POST',
        body: {
          name: v.name,
          ...(v.rcNumber ? { rcNumber: v.rcNumber } : {}),
          ...(v.billingEmail ? { billingEmail: v.billingEmail } : {}),
        },
      });
      await qc.invalidateQueries({ queryKey: ['organizations'] });
      router.push(`/business/${org.id}`);
    } catch (err) {
      if (!applyFieldErrors(err, form.setError, ['name', 'rcNumber', 'billingEmail']))
        setError(errorMessage(err));
    }
  });
  return (
    <Card>
      <CardHeader>
        <CardTitle>Open a business account</CardTitle>
        <CardDescription>
          One wallet for your team&apos;s airtime, data and bills, with spending limits per person
          and monthly statements. We verify the business before the wallet can be used.
        </CardDescription>
      </CardHeader>
      <form method="post" onSubmit={onSubmit} noValidate className="grid gap-4">
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <Field label="Registered business name" error={e.name?.message}>
          {(p) => <Input {...p} autoComplete="organization" {...form.register('name')} />}
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="CAC number (RC or BN)" hint="For verification." error={e.rcNumber?.message}>
            {(p) => (
              <Input
                {...p}
                placeholder="RC 1234567"
                autoCapitalize="characters"
                {...form.register('rcNumber', { setValueAs: (v: string) => v || undefined })}
              />
            )}
          </Field>
          <Field
            label="Billing email"
            hint="Receipts and statements."
            error={e.billingEmail?.message}
          >
            {(p) => (
              <Input
                {...p}
                type="email"
                autoComplete="email"
                {...form.register('billingEmail', { setValueAs: (v: string) => v || undefined })}
              />
            )}
          </Field>
        </div>
        <div className="flex gap-2">
          <Button type="submit" loading={form.formState.isSubmitting}>
            Submit for verification
          </Button>
          {onCancel ? (
            <Button variant="ghost" onClick={onCancel}>
              Cancel
            </Button>
          ) : null}
        </div>
      </form>
    </Card>
  );
}

export default function BusinessPage() {
  const orgs = useOrganizations();
  const [creating, setCreating] = useState(false);
  const list = orgs.data ?? [];
  return (
    <>
      <PageHeader
        title="Business accounts"
        description="Buy for your company from a shared wallet."
        action={
          list.length > 0 && !creating ? (
            <Button variant="secondary" onClick={() => setCreating(true)}>
              Open another
            </Button>
          ) : null
        }
      />
      {orgs.isLoading ? (
        <Skeleton className="h-40" />
      ) : orgs.isError ? (
        <Alert tone="danger">{errorMessage(orgs.error)}</Alert>
      ) : list.length === 0 || creating ? (
        <CreateForm onCancel={list.length ? () => setCreating(false) : undefined} />
      ) : null}
      {list.length > 0 ? (
        <Card className="mt-6 p-0 sm:p-0">
          <ul className="divide-y divide-border">
            {list.map((o) => (
              <li key={o.id}>
                <Link
                  href={`/business/${o.id}`}
                  className="flex items-center justify-between gap-4 px-4 py-4 hover:bg-surface-muted sm:px-5"
                >
                  <span className="flex min-w-0 items-center gap-3">
                    <Building2 className="size-5 shrink-0 text-primary" aria-hidden="true" />
                    <span className="min-w-0">
                      <span className="block truncate font-medium">{o.name}</span>
                      <span className="block text-sm text-muted-foreground">
                        {ROLE_TEXT[o.role]}
                        {o.rcNumber ? ` · ${o.rcNumber}` : ''}
                      </span>
                    </span>
                  </span>
                  <span className="flex items-center gap-2">
                    <Badge
                      tone={
                        o.status === 'ACTIVE'
                          ? 'success'
                          : o.status === 'PENDING_VERIFICATION'
                            ? 'warning'
                            : 'neutral'
                      }
                    >
                      {ORG_STATUS_TEXT[o.status]}
                    </Badge>
                    <ChevronRight className="size-5 text-muted-foreground" aria-hidden="true" />
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
    </>
  );
}
