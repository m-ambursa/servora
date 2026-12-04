'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { z } from 'zod';
import { changePasswordSchema } from '@servora/shared';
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
import { api, applyFieldErrors, errorMessage } from '@/lib/api';
import { useSignOut } from '@/lib/auth';
import { phoneDisplay } from '@/lib/format';
import type { Profile } from '@/lib/types';

const nameSchema = z.object({
  firstName: z.string().trim().min(1, 'Required').max(80),
  lastName: z.string().trim().min(1, 'Required').max(80),
});

function Toggle({
  id,
  label,
  description,
  checked,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  description: string;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-4 py-3">
      <div>
        <label htmlFor={id} className="font-medium">
          {label}
        </label>
        <p id={`${id}-desc`} className="text-sm text-muted-foreground">
          {description}
        </p>
      </div>
      <input
        id={id}
        type="checkbox"
        role="switch"
        aria-describedby={`${id}-desc`}
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
        className="relative mt-1 h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full bg-input transition-colors before:absolute before:left-0.5 before:top-0.5 before:size-5 before:rounded-full before:bg-white before:shadow before:transition-transform checked:bg-primary checked:before:translate-x-5 disabled:opacity-50"
      />
    </div>
  );
}

export default function ProfilePage() {
  const qc = useQueryClient();
  const toast = useToast();
  const signOut = useSignOut();
  const profile = useQuery({ queryKey: ['profile'], queryFn: () => api<Profile>('/customers/me') });
  const update = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api<Profile>('/customers/me', { method: 'PATCH', body }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ['profile'] });
      await qc.invalidateQueries({ queryKey: ['me'] });
    },
  });
  const names = useForm<z.infer<typeof nameSchema>>({
    resolver: zodResolver(nameSchema),
    defaultValues: { firstName: '', lastName: '' },
  });
  const pw = useForm<z.input<typeof changePasswordSchema>>({
    resolver: zodResolver(changePasswordSchema),
    defaultValues: { currentPassword: '', newPassword: '' },
  });
  const [pwError, setPwError] = useState<string | null>(null);

  useEffect(() => {
    if (profile.data)
      names.reset({ firstName: profile.data.firstName, lastName: profile.data.lastName });
  }, [profile.data, names]);

  if (profile.isLoading)
    return (
      <div className="grid gap-4">
        <Skeleton className="h-40" />
        <Skeleton className="h-40" />
      </div>
    );
  if (profile.isError)
    return (
      <Card>
        <EmptyState
          title="Couldn't load your profile"
          description={errorMessage(profile.error)}
          action={
            <Button variant="secondary" onClick={() => void profile.refetch()}>
              Try again
            </Button>
          }
        />
      </Card>
    );
  const p = profile.data!;

  const saveNames = names.handleSubmit(async (v) => {
    try {
      await update.mutateAsync(v);
      toast('Profile saved.', 'success');
    } catch (err) {
      toast(errorMessage(err), 'danger');
    }
  });
  const setPref = async (key: 'notifyWhatsapp' | 'notifySms' | 'notifyEmail', value: boolean) => {
    try {
      await update.mutateAsync({ [key]: value });
      toast('Preferences saved.', 'success');
    } catch (err) {
      toast(errorMessage(err), 'danger');
    }
  };
  const changePassword = pw.handleSubmit(async (v) => {
    setPwError(null);
    try {
      await api('/auth/password/change', { method: 'POST', body: v });
      toast('Password changed. Please sign in again.', 'success');
      await signOut();
    } catch (err) {
      if (!applyFieldErrors(err, pw.setError, ['currentPassword', 'newPassword']))
        setPwError(errorMessage(err));
    }
  });

  return (
    <div className="mx-auto grid max-w-2xl gap-6">
      <PageHeader
        title="Profile"
        description={`${phoneDisplay(p.phone)}${p.email ? ` · ${p.email}` : ''}`}
      />
      <Card>
        <CardHeader>
          <CardTitle>Your name</CardTitle>
        </CardHeader>
        <form method="post" onSubmit={saveNames} noValidate className="grid gap-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="First name" error={names.formState.errors.firstName?.message}>
              {(f) => <Input {...f} autoComplete="given-name" {...names.register('firstName')} />}
            </Field>
            <Field label="Last name" error={names.formState.errors.lastName?.message}>
              {(f) => <Input {...f} autoComplete="family-name" {...names.register('lastName')} />}
            </Field>
          </div>
          <Button
            type="submit"
            loading={names.formState.isSubmitting}
            className="justify-self-start"
          >
            Save
          </Button>
        </form>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Notifications</CardTitle>
          <CardDescription>
            How we tell you about payments, deliveries and refunds. In-app notifications are always
            on.
          </CardDescription>
        </CardHeader>
        <div className="divide-y divide-border">
          <Toggle
            id="pref-wa"
            label="WhatsApp"
            description="Order updates and electricity tokens on WhatsApp."
            checked={p.notifications.whatsapp}
            disabled={update.isPending}
            onChange={(v) => void setPref('notifyWhatsapp', v)}
          />
          <Toggle
            id="pref-sms"
            label="SMS"
            description="Used when WhatsApp is off — tokens, failures and refunds."
            checked={p.notifications.sms}
            disabled={update.isPending}
            onChange={(v) => void setPref('notifySms', v)}
          />
          <Toggle
            id="pref-email"
            label="Email"
            description={
              p.email ? `Receipts to ${p.email}.` : 'Add an email address to receive receipts.'
            }
            checked={p.notifications.email}
            disabled={update.isPending || !p.email}
            onChange={(v) => void setPref('notifyEmail', v)}
          />
        </div>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Change password</CardTitle>
        </CardHeader>
        <form method="post" onSubmit={changePassword} noValidate className="grid gap-4">
          {pwError ? <Alert tone="danger">{pwError}</Alert> : null}
          <Field label="Current password" error={pw.formState.errors.currentPassword?.message}>
            {(f) => (
              <Input
                {...f}
                type="password"
                autoComplete="current-password"
                {...pw.register('currentPassword')}
              />
            )}
          </Field>
          <Field
            label="New password"
            hint="At least 8 characters."
            error={pw.formState.errors.newPassword?.message}
          >
            {(f) => (
              <Input
                {...f}
                type="password"
                autoComplete="new-password"
                {...pw.register('newPassword')}
              />
            )}
          </Field>
          <Button
            type="submit"
            variant="secondary"
            loading={pw.formState.isSubmitting}
            className="justify-self-start"
          >
            Change password
          </Button>
        </form>
      </Card>
    </div>
  );
}
