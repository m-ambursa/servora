'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useState } from 'react';
import { useForm } from 'react-hook-form';
import { loginSchema } from '@servora/shared';
import { Alert, Button, Card, Field, Input } from '@servora/ui';
import { ApiError, api, errorMessage, setCsrfToken } from '@/lib/api';
import { safeNext } from '@/lib/auth';
import type { z } from 'zod';

type Values = z.input<typeof loginSchema>;

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const qc = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const form = useForm<Values, unknown, z.output<typeof loginSchema>>({
    resolver: zodResolver(loginSchema),
    defaultValues: { identifier: '', password: '' },
  });

  const onSubmit = form.handleSubmit(async (values) => {
    setError(null);
    try {
      const res = await api<{ csrfToken?: string; mfaRequired?: boolean }>('/auth/login', {
        method: 'POST',
        body: values,
      });
      if (res.mfaRequired) {
        setError('Staff accounts sign in on the admin portal.');
        return;
      }
      setCsrfToken(res.csrfToken);
      // Drop any cached "signed out" answer so the next page waits for the real session.
      await qc.resetQueries({ queryKey: ['me'] });
      router.replace(safeNext(params.get('next')));
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 401
          ? 'The phone number or password is incorrect.'
          : errorMessage(err),
      );
    }
  });

  return (
    <Card>
      <h1 className="text-2xl font-bold tracking-tight">Sign in</h1>
      <p className="mt-1 text-sm text-muted-foreground">
        Welcome back. Use your phone number or email.
      </p>
      <form onSubmit={onSubmit} className="mt-6 grid gap-4" noValidate>
        {error ? <Alert tone="danger">{error}</Alert> : null}
        <Field label="Phone number or email" error={form.formState.errors.identifier?.message}>
          {(p) => (
            <Input
              {...p}
              autoComplete="username"
              inputMode="email"
              {...form.register('identifier')}
            />
          )}
        </Field>
        <Field label="Password" error={form.formState.errors.password?.message}>
          {(p) => (
            <Input
              {...p}
              type="password"
              autoComplete="current-password"
              {...form.register('password')}
            />
          )}
        </Field>
        <div className="-mt-1 text-right text-sm">
          <Link href="/forgot-password" className="font-medium text-primary hover:underline">
            Forgot password?
          </Link>
        </div>
        <Button type="submit" block loading={form.formState.isSubmitting}>
          Sign in
        </Button>
      </form>
      <p className="mt-6 text-center text-sm text-muted-foreground">
        New to Servora?{' '}
        <Link href="/register" className="font-medium text-primary hover:underline">
          Create an account
        </Link>
      </p>
    </Card>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
