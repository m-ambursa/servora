'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { useForm } from 'react-hook-form';
import type { z } from 'zod';
import { passwordResetConfirmSchema, passwordResetRequestSchema } from '@servora/shared';
import { Alert, Button, Card, Field, Input, useToast } from '@servora/ui';
import { api, errorMessage } from '@/lib/api';
import { phoneDisplay } from '@/lib/format';

export default function ForgotPasswordPage() {
  const router = useRouter();
  const toast = useToast();
  const [phone, setPhone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const request = useForm<
    z.input<typeof passwordResetRequestSchema>,
    unknown,
    z.output<typeof passwordResetRequestSchema>
  >({
    resolver: zodResolver(passwordResetRequestSchema),
    defaultValues: { phone: '' },
  });
  const reset = useForm<
    z.input<typeof passwordResetConfirmSchema>,
    unknown,
    z.output<typeof passwordResetConfirmSchema>
  >({
    resolver: zodResolver(passwordResetConfirmSchema),
    defaultValues: { phone: '', code: '', newPassword: '' },
  });

  const onRequest = request.handleSubmit(async (v) => {
    setError(null);
    try {
      await api('/auth/password/forgot', { method: 'POST', body: v });
      setPhone(v.phone);
      reset.setValue('phone', v.phone);
    } catch (err) {
      setError(errorMessage(err));
    }
  });
  const onReset = reset.handleSubmit(async (v) => {
    setError(null);
    try {
      await api('/auth/password/reset', { method: 'POST', body: v });
      toast('Password changed. Please sign in.', 'success');
      router.replace('/login');
    } catch (err) {
      setError(errorMessage(err));
    }
  });

  return (
    <Card>
      <h1 className="text-2xl font-bold tracking-tight">Reset your password</h1>
      {phone ? (
        <form method="post" onSubmit={onReset} className="mt-6 grid gap-4" noValidate>
          <p className="text-sm text-muted-foreground">
            If {phoneDisplay(phone)} has an account, we sent it a 6-digit code.
          </p>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <Field label="Code" error={reset.formState.errors.code?.message}>
            {(p) => (
              <Input
                {...p}
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={6}
                {...reset.register('code')}
              />
            )}
          </Field>
          <Field
            label="New password"
            hint="At least 8 characters."
            error={reset.formState.errors.newPassword?.message}
          >
            {(p) => (
              <Input
                {...p}
                type="password"
                autoComplete="new-password"
                {...reset.register('newPassword')}
              />
            )}
          </Field>
          <Button type="submit" block loading={reset.formState.isSubmitting}>
            Set new password
          </Button>
        </form>
      ) : (
        <form method="post" onSubmit={onRequest} className="mt-6 grid gap-4" noValidate>
          <p className="text-sm text-muted-foreground">
            Enter your phone number and we&apos;ll text you a code. Accounts created on WhatsApp set
            their first password here too.
          </p>
          {error ? <Alert tone="danger">{error}</Alert> : null}
          <Field label="Phone number" error={request.formState.errors.phone?.message}>
            {(p) => (
              <Input
                {...p}
                type="tel"
                inputMode="tel"
                autoComplete="tel-national"
                {...request.register('phone')}
              />
            )}
          </Field>
          <Button type="submit" block loading={request.formState.isSubmitting}>
            Send code
          </Button>
        </form>
      )}
      <p className="mt-6 text-center text-sm">
        <Link href="/login" className="font-medium text-primary hover:underline">
          Back to sign in
        </Link>
      </p>
    </Card>
  );
}
